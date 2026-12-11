import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { ExifTool } from 'exiftool-vendored';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportEdit, ExportFailure } from '../src/main/export-photo';
import { hasBase64Image } from '../src/main/jpeg/embedded-images';
import { iccProfile, parseHeader } from '../src/main/jpeg/parse';
import { scrubExif, scrubSegments, scrubXmp } from '../src/main/jpeg/metadata';
import { inspectJpegPreviews } from '../src/main/jpeg/previews';
import { rasterizeRectPixels } from '../src/shared/mask';
import type { MosaicOp } from '../src/shared/types';
import {
  GOOGLE_DEPTH_NS,
  GOOGLE_IMAGE_NS,
  adobeRgbProfile,
  customXmpSegment,
  decodeRaw,
  encodeJpeg,
  exifFromIfds,
  exifSegment,
  exifWithRawPreview,
  googleStandardXmp,
  splitExtendedXmp,
  iccSegments,
  iptcDataset,
  iptcSegment,
  irbResource,
  jfifSegment,
  mpfSegment,
  photoshopSegment,
  rawPreviewChunk,
  segment,
  syntheticPhoto,
  withSegments,
  xmpSegment,
  type RawIfdEntry,
  type RawPreviewExifOptions,
  type RawSegment,
  type Rgb,
} from './helpers/fixtures';

const W = 480;
const H = 320;
const BLOCK = 32;
const RECT = { type: 'rect' as const, x: 0.35, y: 0.2, w: 0.3, h: 0.5 };
const op: MosaicOp = { blockSizeRel: BLOCK / W, areas: [{ shape: RECT }] };

let dir: string;
let exiftool: ExifTool;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pixlad-export-'));
  exiftool = new ExifTool({ maxProcs: 1 });
});
afterAll(async () => {
  await exiftool.end();
  await rm(dir, { recursive: true, force: true });
});

let counter = 0;
async function write(jpeg: Buffer, name = `photo-${++counter}.jpg`): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, jpeg);
  return path;
}

function jpegWithApp1(payload: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe1, Buffer.from(payload)),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** Pixels (in the decoded, stored frame) inside the mosaic mask, and a ring around it. */
function masks(
  width: number,
  height: number,
): { inside: Uint8Array; near: (x: number, y: number) => boolean } {
  const inside = rasterizeRectPixels(
    { x: RECT.x * width, y: RECT.y * height, w: RECT.w * width, h: RECT.h * height },
    width,
    height,
  );
  const x0 = Math.floor(RECT.x * width) - 17;
  const x1 = Math.ceil((RECT.x + RECT.w) * width) + 17;
  const y0 = Math.floor(RECT.y * height) - 17;
  const y1 = Math.ceil((RECT.y + RECT.h) * height) + 17;
  return { inside, near: (x, y) => x >= x0 && x < x1 && y >= y0 && y < y1 };
}

function compare(
  a: Rgb,
  b: Rgb,
  region: (x: number, y: number) => boolean,
): { max: number; n: number } {
  let max = 0;
  let n = 0;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      if (!region(x, y)) continue;
      n++;
      for (let c = 0; c < 3; c++) {
        max = Math.max(
          max,
          Math.abs(a.data[(y * a.width + x) * 3 + c]! - b.data[(y * a.width + x) * 3 + c]!),
        );
      }
    }
  }
  return { max, n };
}

const spread = (image: Rgb, x0: number, y0: number, size: number): number => {
  // largest channel range inside one block: 0 for a flat mosaic block
  let lo = 255;
  let hi = 0;
  for (let y = y0; y < y0 + size; y++) {
    for (let x = x0; x < x0 + size; x++) {
      const v = image.data[(y * image.width + x) * 3 + 1]!;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  }
  return hi - lo;
};

for (const [label, profile] of [
  ['sRGB (no profile)', undefined],
  ['Adobe RGB (tagged)', adobeRgbProfile()],
] as const) {
  for (const subsampling of ['4:2:0', '4:4:4'] as const) {
    describe(`${label}, ${subsampling}`, () => {
      it('leaves pixels outside the mosaic identical and flattens the mosaic blocks', async () => {
        const base = await encodeJpeg(syntheticPhoto(W, H), { quality: 92, subsampling });
        const jpeg = withSegments(base, profile ? iccSegments(profile) : []);
        const path = await write(jpeg);
        const result = await exportEdit({ sourcePath: path, op });
        const written = await readFile(result.path);

        const before = await decodeRaw(jpeg);
        const after = await decodeRaw(written);
        const { inside, near } = masks(W, H);
        // Tolerance outside the mosaic is 0: those blocks keep their coefficients.
        expect(compare(before, after, (x, y) => !near(x, y)).max).toBe(0);
        // Pixels beside the mosaic in rewritten blocks stay close (re-quantized with the same tables).
        expect(
          compare(before, after, (x, y) => near(x, y) && !inside[y * W + x]).max,
        ).toBeLessThanOrEqual(40);

        // The mosaic: each 32 px block that lies fully inside the rectangle is flat, and the fine
        // stripes of the "face" are not recoverable from it.
        const bx = Math.ceil((RECT.x * W) / BLOCK) * BLOCK;
        const by = Math.ceil((RECT.y * H) / BLOCK) * BLOCK;
        expect(spread(before, bx, by, BLOCK)).toBeGreaterThan(60);
        expect(spread(after, bx, by, BLOCK)).toBeLessThanOrEqual(6);
        // The mosaic block equals the mean of the source block (decoded values as stored).
        let sum = 0;
        for (let y = by; y < by + BLOCK; y++)
          for (let x = bx; x < bx + BLOCK; x++) sum += before.data[(y * W + x) * 3 + 1]!;
        const mean = sum / (BLOCK * BLOCK);
        expect(Math.abs(after.data[((by + 5) * W + bx + 5) * 3 + 1]! - mean)).toBeLessThanOrEqual(
          4,
        );
      });
    });
  }
}

describe('the ICC profile and metadata', () => {
  const profile = adobeRgbProfile();
  const thumbnail = (): Promise<Buffer> => encodeJpeg(syntheticPhoto(40, 30), { quality: 50 });

  async function richSource(options: {
    orientation?: number;
    withPreviews: boolean;
  }): Promise<Buffer> {
    const thumb = await thumbnail();
    const segments: RawSegment[] = [
      jfifSegment(options.withPreviews),
      exifSegment({
        ...(options.orientation === undefined ? {} : { orientation: options.orientation }),
        dateTimeOriginal: '2023:05:17 09:08:07',
        ...(options.withPreviews ? { thumbnail: thumb, makerNotePreview: thumb } : {}),
      }),
      xmpSegment(options.withPreviews ? { thumbnail: thumb } : {}),
      ...iccSegments(profile),
      iptcSegment(options.withPreviews ? { photoshopThumbnail: thumb } : {}),
      ...(options.withPreviews ? [mpfSegment()] : []),
    ];
    const base = await encodeJpeg(syntheticPhoto(W, H), { quality: 90 });
    // MPF files carry a second full image after the first one's EOI.
    return withSegments(base, segments, options.withPreviews ? await thumbnail() : undefined);
  }

  it('keeps the ICC profile byte for byte', async () => {
    const jpeg = await richSource({ withPreviews: false });
    const result = await exportEdit({ sourcePath: await write(jpeg), op });
    const out = parseHeader(await readFile(result.path));
    expect(Buffer.compare(iccProfile(out.segments)!, profile)).toBe(0);
  });

  it('keeps EXIF, IPTC and XMP and the capture time', async () => {
    const jpeg = await richSource({ orientation: 1, withPreviews: false });
    const source = await write(jpeg);
    const result = await exportEdit({ sourcePath: source, op });
    const a = await exiftool.read(source);
    const b = await exiftool.read(result.path);
    for (const key of [
      'Make',
      'DateTimeOriginal',
      'ObjectName',
      'Keywords',
      'Caption-Abstract',
      'Title',
      'CreateDate',
      'ProfileDescription',
    ] as const) {
      expect(String((b as Record<string, unknown>)[key])).toBe(
        String((a as Record<string, unknown>)[key]),
      );
      expect((b as Record<string, unknown>)[key]).toBeDefined();
    }
    expect(String(b.DateTimeOriginal)).toContain('2023');
  });

  it('removes every thumbnail and preview, also from a source that has them', async () => {
    const jpeg = await richSource({ withPreviews: true });
    const source = await write(jpeg);
    // The fixture really contains them: the checker finds them, and ExifTool lists a thumbnail.
    expect(inspectJpegPreviews(jpeg).length).toBeGreaterThan(0);
    const sourceTags = await exiftool.read(source);
    expect(
      sourceTags.ThumbnailImage ?? sourceTags.ThumbnailOffset ?? sourceTags.PhotoshopThumbnail,
    ).toBeDefined();

    const result = await exportEdit({ sourcePath: source, op });
    const written = await readFile(result.path);
    expect(inspectJpegPreviews(written)).toEqual([]);
    const tags = (await exiftool.read(result.path)) as Record<string, unknown>;
    for (const key of [
      'ThumbnailImage',
      'ThumbnailOffset',
      'ThumbnailLength',
      'PreviewImage',
      'PhotoshopThumbnail',
      'MPImage2',
      'JFIFThumbnail',
      'Thumbnails',
    ]) {
      expect(tags[key], key).toBeUndefined();
    }
    // No second JPEG start marker anywhere, and nothing after the final EOI.
    expect(written.indexOf(Buffer.from([0xff, 0xd8, 0xff]), 2)).toBe(-1);
    expect(written.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    expect(result.removed.length).toBeGreaterThan(0);
    // The metadata that is not a preview survived.
    expect(String(tags.ObjectName)).toBe('Fixture object name');
  });

  for (const orientation of [6, 8]) {
    it(`keeps orientation ${orientation} and puts the mosaic on the upright picture`, async () => {
      const photo = syntheticPhoto(W, H); // stored landscape; shown rotated
      const base = await encodeJpeg(photo, { quality: 92 });
      const jpeg = withSegments(base, [exifSegment({ orientation }), ...iccSegments(profile)]);
      const source = await write(jpeg);
      // Upright size is H x W. Cover the upright top-left quarter.
      const upright = { type: 'rect' as const, x: 0, y: 0, w: 0.5, h: 0.5 };
      const result = await exportEdit({
        sourcePath: source,
        op: { blockSizeRel: BLOCK / W, areas: [{ shape: upright }] },
      });
      const tags = await exiftool.read(result.path);
      expect(tags.Orientation).toBe(orientation);

      const before = await decodeRaw(jpeg);
      const after = await decodeRaw(await readFile(result.path));
      // Where the upright top-left quarter lies in the stored frame:
      //  6 (rotate 90 CW): the bottom-left quarter;  8 (rotate 270 CW): the top-right quarter.
      const inQuarter = (x: number, y: number): boolean =>
        orientation === 6 ? x < W / 2 && y >= H / 2 : x >= W / 2 && y < H / 2;
      // Further than a block from that quarter pixels are identical, inside it they changed.
      const far = (x: number, y: number): boolean => {
        const dx = orientation === 6 ? Math.max(0, x - W / 2) : Math.max(0, W / 2 - x);
        const dy = orientation === 6 ? Math.max(0, H / 2 - y) : Math.max(0, y - H / 2);
        return dx > 17 || dy > 17;
      };
      expect(compare(before, after, far).max).toBe(0);
      expect(compare(before, after, inQuarter).max).toBeGreaterThan(10);
    });
  }
});

const rawPreviewPlacements: Array<
  { name: string } & Pick<RawPreviewExifOptions, 'where' | 'tiles'>
> = [
  { name: 'IFD0 strips', where: 'ifd0' },
  { name: 'IFD0 tiles', where: 'ifd0', tiles: true },
  { name: 'SubIFD strips', where: 'subifd' },
  { name: 'IFD1 strips', where: 'ifd1' },
  { name: 'IFD1 tiles', where: 'ifd1', tiles: true },
];

const containsChunk = (data: Uint8Array, index: number): boolean =>
  Buffer.from(data).includes(rawPreviewChunk(index));

describe('uncompressed image data in EXIF', () => {
  for (const placement of rawPreviewPlacements) {
    for (const chunks of [1, 2, 3]) {
      for (const type of [3, 4] as const) {
        for (const bigEndian of [false, true]) {
          const label = `${placement.name}, ${chunks} chunk(s), ${type === 3 ? 'SHORT' : 'LONG'}, ${bigEndian ? 'big' : 'little'}-endian`;
          it(`is zeroed and unlisted: ${label}`, () => {
            const { payload } = exifWithRawPreview({ ...placement, chunks, type, bigEndian });
            for (let i = 0; i < chunks; i++) expect(containsChunk(payload, i)).toBe(true);

            const scrubbed = scrubExif(payload);

            for (let i = 0; i < chunks; i++) expect(containsChunk(scrubbed.payload, i)).toBe(false);
            expect(scrubbed.removed).toContain('EXIF preview');
            expect(inspectJpegPreviews(jpegWithApp1(scrubbed.payload))).toEqual([]);
          });
        }
      }
    }
  }

  it('never throws on a truncated block', () => {
    const { payload } = exifWithRawPreview({ where: 'ifd1', chunks: 3, type: 3 });
    for (let length = 0; length <= payload.length; length++) {
      expect(() => scrubExif(payload.subarray(0, length))).not.toThrow();
    }
  });

  it('is not written by an export of a source whose thumbnail is several uncompressed strips', async () => {
    const base = await encodeJpeg(syntheticPhoto(W, H), { quality: 90 });
    const jpeg = withSegments(base, [exifWithRawPreview({ where: 'ifd1', chunks: 3, type: 4 })]);
    const source = await write(jpeg);

    const result = await exportEdit({ sourcePath: source, op });

    const written = await readFile(result.path);
    for (let i = 0; i < 3; i++) expect(containsChunk(written, i)).toBe(false);
    expect(inspectJpegPreviews(written)).toEqual([]);
  });
});

const CHUNK_LENGTH = rawPreviewChunk(0).length;
const OFFSETS_ARRAY = 2 * CHUNK_LENGTH;
const COUNTS_ARRAY = OFFSETS_ARRAY + 8;

const longs = (...values: number[]): Buffer => {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => out.writeUInt32LE(v, i * 4));
  return out;
};

const imageData = (dataAt: number): Buffer =>
  Buffer.concat([
    rawPreviewChunk(0),
    rawPreviewChunk(1),
    longs(dataAt, dataAt + CHUNK_LENGTH),
    longs(CHUNK_LENGTH, CHUNK_LENGTH),
  ]);

const offsetsEntry = (tag: number, over: Partial<RawIfdEntry> = {}): RawIfdEntry => ({
  tag,
  type: 4,
  count: 2,
  value: OFFSETS_ARRAY,
  inData: true,
  ...over,
});

const countsEntry = (tag: number, over: Partial<RawIfdEntry> = {}): RawIfdEntry => ({
  tag,
  type: 4,
  count: 2,
  value: COUNTS_ARRAY,
  inData: true,
  ...over,
});

const firstChunk = { count: 1, value: 0 };
const secondChunk = { count: 1, value: CHUNK_LENGTH };
const inlineLength = { count: 1, value: CHUNK_LENGTH, inData: false };

function expectNoUnflaggedChunk(payload: Uint8Array, chunks = 2): void {
  const indexes = Array.from({ length: chunks }, (_, i) => i);
  for (const i of indexes) expect(containsChunk(payload, i)).toBe(true);

  const scrubbed = scrubExif(payload).payload;

  const leaked = indexes.some((i) => containsChunk(scrubbed, i));
  const flagged = inspectJpegPreviews(jpegWithApp1(scrubbed)).length > 0;
  expect(!leaked || flagged, 'chunk bytes remain and the preview check reports nothing').toBe(true);
}

describe('image data the scrubber cannot account for', () => {
  const ifd0 = (...entries: RawIfdEntry[]): Uint8Array =>
    exifFromIfds([entries], imageData).payload;

  it('is flagged when strip offsets have no byte counts', () => {
    expectNoUnflaggedChunk(ifd0(offsetsEntry(0x111)));
  });

  it('is flagged when tile offsets have no byte counts', () => {
    expectNoUnflaggedChunk(ifd0(offsetsEntry(0x144)));
  });

  it('is flagged when the byte counts are fewer than the offsets', () => {
    expectNoUnflaggedChunk(ifd0(offsetsEntry(0x111), countsEntry(0x117, inlineLength)));
  });

  for (const [name, type] of [
    ['an undefined type', 0],
    ['SLONG', 9],
  ] as const) {
    it(`is flagged when the strip offsets are ${name}`, () => {
      expectNoUnflaggedChunk(ifd0(offsetsEntry(0x111, { type }), countsEntry(0x117)));
    });
  }

  it('is flagged when the byte counts are SLONG', () => {
    expectNoUnflaggedChunk(ifd0(offsetsEntry(0x111), countsEntry(0x117, { type: 9 })));
  });

  it('is flagged when a second strip offsets entry points at another chunk', () => {
    expectNoUnflaggedChunk(
      ifd0(
        offsetsEntry(0x111, { ...firstChunk }),
        countsEntry(0x117, inlineLength),
        offsetsEntry(0x111, { ...secondChunk }),
      ),
    );
  });

  it('is flagged when a strip byte count is zero but its offset is inside the block', () => {
    expectNoUnflaggedChunk(
      ifd0(
        offsetsEntry(0x111, { ...firstChunk }),
        countsEntry(0x117, { count: 1, value: 0, inData: false }),
      ),
    );
  });

  it('is flagged when a tile byte count is zero but its offset is inside the block', () => {
    expectNoUnflaggedChunk(
      ifd0(
        offsetsEntry(0x144, { ...firstChunk }),
        countsEntry(0x145, { count: 1, value: 0, inData: false }),
      ),
    );
  });

  it('is removed when a strip byte count is zero and its offset is outside the block', () => {
    const payload = ifd0(
      offsetsEntry(0x111, { count: 1, value: 0x10000, inData: false }),
      countsEntry(0x117, { count: 1, value: 0, inData: false }),
    );

    const scrubbed = scrubExif(payload);

    expect(scrubbed.removed).toContain('EXIF preview');
    expect(inspectJpegPreviews(jpegWithApp1(scrubbed.payload))).toEqual([]);
  });

  it('is zeroed when strips and tiles share an IFD', () => {
    expectNoUnflaggedChunk(
      ifd0(
        offsetsEntry(0x111, { ...firstChunk }),
        countsEntry(0x117, inlineLength),
        offsetsEntry(0x144, { ...secondChunk }),
        countsEntry(0x145, inlineLength),
      ),
    );
  });

  it('is flagged when the tiles in an IFD with valid strips have no byte counts', () => {
    expectNoUnflaggedChunk(
      ifd0(
        offsetsEntry(0x111, { ...firstChunk }),
        countsEntry(0x117, inlineLength),
        offsetsEntry(0x144, { ...secondChunk }),
      ),
    );
  });
});

describe('an IFD1 the scrubber cannot walk', () => {
  const orientation: RawIfdEntry = { tag: 0x112, type: 3, count: 1, value: 1 };
  const strips = [offsetsEntry(0x111), countsEntry(0x117)];
  const IFD1_COUNT_AT = 6 + 8 + (2 + 12 + 4);

  const withIfd1Count = (count: number, padding = 0): Uint8Array => {
    const { payload } = exifFromIfds([[orientation], strips], imageData);
    const patched = Buffer.concat([payload, Buffer.alloc(padding)]);
    patched.writeUInt16LE(count, IFD1_COUNT_AT);
    return patched;
  };

  it('is flagged when its entry count is above the limit', () => {
    expectNoUnflaggedChunk(withIfd1Count(513, 2 + 513 * 12 + 4));
  });

  it('is flagged when its table runs past the end of the block', () => {
    expectNoUnflaggedChunk(withIfd1Count(400));
  });

  it('is flagged when the IFD chain is longer than the scrubber follows', () => {
    const filler = Array.from({ length: 66 }, () => [orientation]);
    expectNoUnflaggedChunk(exifFromIfds([...filler, strips], imageData).payload);
  });

  it('is flagged when its strip offsets have no byte counts', () => {
    expectNoUnflaggedChunk(exifFromIfds([[orientation], [offsetsEntry(0x111)]], imageData).payload);
  });

  it('is still unlinked when it can be walked', () => {
    const { payload } = exifFromIfds([[orientation], strips], imageData);

    const scrubbed = scrubExif(payload);

    expect(scrubbed.removed).toContain('EXIF thumbnail');
    expect(inspectJpegPreviews(jpegWithApp1(scrubbed.payload))).toEqual([]);
  });
});

function seededFraction(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Rewrites fields of the strip or tile entries in place, leaving the chunk bytes and every
 * reference to them alone. A mutation that moved or hid a reference would orphan a chunk, which
 * nothing can detect, so only the fields the scrubber has to fail closed on are touched: the byte
 * counts entry (tag, type, count, array), the offsets entry's tag and type, and IFD1's entry
 * count. Lengths only take values that cover at least a whole chunk or are zero, so a chunk is
 * either zeroed whole or left with a tag for the preview check to find. Longer lengths run on
 * into whatever follows the chunk, IFD tables included.
 */
function mutateImageDataFields(source: Buffer, random: () => number): Buffer {
  const out = Buffer.from(source);
  const header = 6;
  const little = out[header] === 0x49;
  const r16 = (at: number): number =>
    little ? out.readUInt16LE(header + at) : out.readUInt16BE(header + at);
  const r32 = (at: number): number =>
    little ? out.readUInt32LE(header + at) : out.readUInt32BE(header + at);
  const w16 = (at: number, v: number): void =>
    void (little ? out.writeUInt16LE(v, header + at) : out.writeUInt16BE(v, header + at));
  const w32 = (at: number, v: number): void =>
    void (little ? out.writeUInt32LE(v, header + at) : out.writeUInt32BE(v, header + at));
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;

  const entries: Array<{ tag: number; at: number }> = [];
  let ifd1At: number | undefined;
  const queue = [r32(4)];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    const count = r16(at);
    for (let i = 0; i < count; i++) {
      const entry = at + 2 + i * 12;
      entries.push({ tag: r16(entry), at: entry });
      if (r16(entry) === 0x14a) queue.push(r32(entry + 8));
    }
    const next = r32(at + 2 + count * 12);
    if (next !== 0) {
      ifd1At = next;
      queue.push(next);
    }
  }
  const offsets = entries.find((e) => e.tag === 0x111 || e.tag === 0x144)!.at;
  const counts = entries.find((e) => e.tag === 0x117 || e.tag === 0x145)!.at;
  const countsType = r16(counts + 2);
  const countsCount = r32(counts + 4);
  const width = countsType === 3 ? 2 : 4;
  const countsArray = width * countsCount > 4 ? r32(counts + 8) : undefined;

  const mutations: Array<() => void> = [
    () => w16(counts, pick([0x111, 0x117, 0x144, 0x145, 0x112, 0x9999])),
    () => w16(counts + 2, pick([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])),
    () =>
      w32(
        counts + 4,
        pick([
          0,
          countsCount,
          0xffffffff,
          ...(countsArray === undefined ? [] : [countsCount + 1, countsCount + 2]),
        ]),
      ),
    () => w16(offsets, pick([0x111, 0x144])),
    () => w16(offsets + 2, pick([0, 1, 2, 5, 6, 7, 8, 9, 10, 11, 12, 13])),
  ];
  if (countsArray !== undefined) {
    mutations.push(() => {
      const lengths =
        width === 2
          ? [0, CHUNK_LENGTH, CHUNK_LENGTH + 40, CHUNK_LENGTH * 3, 0xffff]
          : [0, CHUNK_LENGTH, CHUNK_LENGTH + 40, CHUNK_LENGTH * 3, 100000, 0xffffffff];
      const at = countsArray + width * Math.floor(random() * countsCount);
      if (width === 2) w16(at, pick(lengths));
      else w32(at, pick(lengths));
    });
  }
  if (countsArray === undefined && countsCount === 1) {
    mutations.push(() =>
      (width === 2 ? w16 : w32)(counts + 8, pick([0, CHUNK_LENGTH + 40, CHUNK_LENGTH * 3])),
    );
  }
  if (ifd1At !== undefined) {
    const original = r16(ifd1At);
    mutations.push(() => w16(ifd1At, original + Math.floor(random() * (600 - original))));
  }

  for (let n = 1 + Math.floor(random() * 3); n > 0; n--) pick(mutations)();
  return out;
}

describe('scrubbing EXIF with damaged strip and tile fields', () => {
  const placements = rawPreviewPlacements.map(({ where, tiles }) => ({ where, tiles }));

  it('leaves no chunk bytes behind unless the preview check reports the block', () => {
    const random = seededFraction(0x5eed);
    const outcomes = { clean: 0, flagged: 0 };
    for (let run = 0; run < 4000; run++) {
      const placement = placements[Math.floor(random() * placements.length)]!;
      const chunks = 1 + Math.floor(random() * 3);
      const { payload } = exifWithRawPreview({
        ...placement,
        chunks,
        type: random() < 0.5 ? 3 : 4,
        bigEndian: random() < 0.5,
      });
      const regions = Array.from({ length: chunks }, (_, i) => {
        const at = payload.indexOf(rawPreviewChunk(i));
        return [at, at + CHUNK_LENGTH] as const;
      });
      const damaged = mutateImageDataFields(payload, random);

      const scrubbed = scrubExif(damaged).payload;

      const flagged = inspectJpegPreviews(jpegWithApp1(scrubbed)).length > 0;
      const leaked = regions.some(([from, to]) => scrubbed.subarray(from, to).some((b) => b !== 0));
      expect(!leaked || flagged, `run ${run}: chunk bytes remain and nothing is reported`).toBe(
        true,
      );
      outcomes[flagged ? 'flagged' : 'clean']++;
    }
    expect(outcomes.clean).toBeGreaterThan(100);
    expect(outcomes.flagged).toBeGreaterThan(100);
  });
});

describe('the preview check and uncompressed image data in EXIF', () => {
  for (const placement of rawPreviewPlacements) {
    for (const type of [3, 4] as const) {
      it(`flags ${placement.name} stored as ${type === 3 ? 'SHORT' : 'LONG'}`, () => {
        const { payload } = exifWithRawPreview({ ...placement, chunks: 2, type });

        const findings = inspectJpegPreviews(jpegWithApp1(payload));

        expect(findings.map((f) => f.kind)).toContain('exif-image-data');
      });
    }
  }
});

describe('Photoshop resources and IPTC', () => {
  const chunk = Buffer.from('UNRETOUCHED-PIXELS-'.repeat(8), 'latin1');
  const text = (dataset: number, value: string): Buffer =>
    iptcDataset(2, dataset, Buffer.from(value, 'utf8'));
  const extendedLength = (record: number, dataset: number, data: Buffer): Buffer => {
    const head = Buffer.from([0x1c, record, dataset, 0x80, 4, 0, 0, 0, 0]);
    head.writeUInt32BE(data.length, 5);
    return Buffer.concat([head, data]);
  };
  const named = (id: number, name: string, data: Buffer): Buffer => {
    const resource = irbResource(id, data);
    const field = Buffer.concat([Buffer.from([name.length]), Buffer.from(name, 'latin1')]);
    const padded = Buffer.concat([field, Buffer.alloc(field.length % 2)]);
    return Buffer.concat([resource.subarray(0, 6), padded, resource.subarray(8)]);
  };

  async function exported(resources: Buffer[]): Promise<{ written: Buffer; removed: string[] }> {
    const base = await encodeJpeg(syntheticPhoto(W, H), { quality: 90 });
    const jpeg = withSegments(base, [photoshopSegment(resources)]);
    const result = await exportEdit({ sourcePath: await write(jpeg), op });
    const written = await readFile(result.path);
    expect(inspectJpegPreviews(written)).toEqual([]);
    return { written, removed: result.removed };
  }
  const photoshopPayload = (jpeg: Buffer): Buffer | undefined => {
    const app13 = parseHeader(jpeg).segments.find((s) => s.marker === 0xed);
    return app13 && Buffer.from(app13.payload);
  };

  const previews: Array<[string, Buffer]> = [
    ['2:202', iptcDataset(2, 202, chunk)],
    ['2:202 with an extended length', extendedLength(2, 202, chunk)],
    [
      '2:200 to 2:202 next to a caption',
      Buffer.concat([
        text(120, 'Caption'),
        iptcDataset(2, 200, Buffer.from([0, 1])),
        iptcDataset(2, 201, Buffer.from([0, 1])),
        iptcDataset(2, 202, chunk),
      ]),
    ],
  ];
  for (const [label, iptc] of previews) {
    it(`removes the IPTC preview ${label} and keeps the rest of the resource`, async () => {
      const { written, removed } = await exported([named(0x0404, 'IPTC', iptc)]);

      expect(written.includes(chunk)).toBe(false);
      expect(removed).toContain('IPTC preview');
      const kept = parseHeader(written).segments.find((s) => s.marker === 0xed)!;
      expect(Buffer.from(kept.payload).includes(Buffer.from('\x04IPTC', 'latin1'))).toBe(true);
      if (label.includes('caption')) expect(written.includes('Caption')).toBe(true);
    });
  }

  it('flags an IPTC preview', async () => {
    const base = await encodeJpeg(syntheticPhoto(W, H), { quality: 90 });
    const jpeg = withSegments(base, [
      photoshopSegment([irbResource(0x0404, iptcDataset(2, 202, chunk))]),
    ]);

    expect(inspectJpegPreviews(jpeg).map((f) => f.kind)).toContain('iptc-preview');
  });

  it('removes the thumbnail from EXIF stored as a Photoshop resource', async () => {
    const thumbnail = await encodeJpeg(syntheticPhoto(40, 30), { quality: 50 });
    const tiff = exifSegment({ thumbnail, orientation: 6 }).payload.subarray(6);

    const { written, removed } = await exported([irbResource(0x0422, tiff)]);

    expect(written.includes(thumbnail.subarray(2, 40))).toBe(false);
    expect(removed).toContain('EXIF thumbnail');
  });

  it('removes uncompressed thumbnail strips from EXIF stored as a Photoshop resource', async () => {
    const { payload } = exifWithRawPreview({ where: 'ifd1', chunks: 1, type: 4 });

    const { written } = await exported([irbResource(0x0422, Buffer.from(payload.subarray(6)))]);

    expect(written.includes(rawPreviewChunk(0))).toBe(false);
  });

  it('keeps every other resource, name and IPTC dataset byte for byte', async () => {
    const resources = [
      irbResource(0x03ed, Buffer.alloc(16, 7)),
      named(
        0x0404,
        'IPTC',
        Buffer.concat([
          text(120, 'Kept caption'),
          extendedLength(2, 120, Buffer.from('Long caption', 'utf8')),
          iptcDataset(2, 99, chunk),
          iptcDataset(8, 10, chunk),
        ]),
      ),
      named(0x0fa0, 'plug-in', chunk),
      irbResource(0x0425, Buffer.alloc(16, 9)),
    ];
    const source = photoshopSegment(resources).payload;

    const { written, removed } = await exported(resources);

    expect(photoshopPayload(written)).toEqual(source);
    expect(removed).toEqual([]);
  });

  it('keeps IPTC it cannot parse as it is', async () => {
    const resources = [irbResource(0x0404, Buffer.concat([text(120, 'Caption'), chunk]))];

    const { written } = await exported(resources);

    expect(photoshopPayload(written)).toEqual(photoshopSegment(resources).payload);
  });

  it('leaves the segment out when only a thumbnail was in it', async () => {
    const header = Buffer.alloc(28);
    header.writeUInt32BE(1, 0);
    const thumbnail = await encodeJpeg(syntheticPhoto(40, 30), { quality: 50 });

    const { written, removed } = await exported([
      irbResource(0x040c, Buffer.concat([header, thumbnail])),
    ]);

    expect(photoshopPayload(written)).toBeUndefined();
    expect(removed).toContain('Photoshop thumbnail');
  });

  it('exports the usual IPTC fixture with its text intact and no finding', async () => {
    const base = await encodeJpeg(syntheticPhoto(W, H), { quality: 90 });
    const jpeg = withSegments(base, [iptcSegment()]);
    expect(inspectJpegPreviews(jpeg)).toEqual([]);

    const result = await exportEdit({ sourcePath: await write(jpeg), op });
    const written = await readFile(result.path);
    expect(inspectJpegPreviews(written)).toEqual([]);
    expect(result.removed).toEqual([]);
    const tags = (await exiftool.read(result.path)) as Record<string, unknown>;
    expect(String(tags.ObjectName)).toBe('Fixture object name');
    expect(String(tags.Keywords)).toBe('fixture-keyword');
    expect(String(tags['Caption-Abstract'])).toBe('Caption written for the mosaic tests');
  });
});

describe('the source file and the target', () => {
  it('never changes the source bytes or modification time, and never overwrites an old edit', async () => {
    const jpeg = await encodeJpeg(syntheticPhoto(W, H));
    const path = await write(jpeg, 'keep.JPG');
    const old = new Date('2020-01-02T03:04:05Z');
    await utimes(path, old, old);
    await writeFile(join(dir, 'keep_edit.JPG'), 'an edit from an earlier session');

    const result = await exportEdit({ sourcePath: path, op });
    expect(result.path).toBe(join(dir, 'keep_edit-2.JPG'));
    expect(await readFile(join(dir, 'keep_edit.JPG'), 'utf8')).toBe(
      'an edit from an earlier session',
    );
    expect(Buffer.compare(await readFile(path), jpeg)).toBe(0);
    expect((await stat(path)).mtime.toISOString()).toBe(old.toISOString());
    // The edit carries the source's modification time.
    expect(Math.abs((await stat(result.path)).mtimeMs - old.getTime())).toBeLessThan(2);

    // A second export in the same session replaces its own file.
    const again = await exportEdit({ sourcePath: path, op, written: result.written });
    expect(again.path).toBe(result.path);
    expect(again.replaced).toBe(true);
    expect((await readdir(dir)).filter((n) => n.startsWith('keep'))).toEqual(
      expect.arrayContaining(['keep.JPG', 'keep_edit.JPG', 'keep_edit-2.JPG']),
    );
    expect((await readdir(dir)).some((n) => n.endsWith('.tmp'))).toBe(false);
  });

  it('overwrites the source when asked: mosaic in place, same time, nothing else written', async () => {
    const { mkdir } = await import('node:fs/promises');
    const folder = join(dir, 'overwrite');
    await mkdir(folder);
    const jpeg = await encodeJpeg(syntheticPhoto(W, H));
    const path = join(folder, 'over.JPG');
    await writeFile(path, jpeg);
    const old = new Date('2020-01-02T03:04:05Z');
    await utimes(path, old, old);

    const result = await exportEdit({ sourcePath: path, op, target: 'overwrite' });

    expect(result.path).toBe(path);
    expect(await readdir(folder)).toEqual(['over.JPG']);
    const written = await readFile(path);
    expect(Buffer.compare(written, jpeg)).not.toBe(0);
    expect(inspectJpegPreviews(written)).toEqual([]);
    expect(Math.abs((await stat(path)).mtimeMs - old.getTime())).toBeLessThan(2);
    // A block well inside the rectangle was detailed and is now flat.
    const before = await decodeRaw(jpeg);
    const after = await decodeRaw(written);
    const x = Math.floor(((RECT.x + RECT.w / 2) * W) / BLOCK) * BLOCK;
    const y = Math.floor(((RECT.y + RECT.h / 2) * H) / BLOCK) * BLOCK;
    expect(spread(before, x + 8, y + 8, 16)).toBeGreaterThan(spread(after, x + 8, y + 8, 16));
  });

  it('refuses to overwrite a read-only source and leaves it alone', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return; // permissions do not apply
    const { chmod, mkdir } = await import('node:fs/promises');
    const folder = join(dir, 'readonly-file');
    await mkdir(folder);
    const jpeg = await encodeJpeg(syntheticPhoto(W, H));
    const path = join(folder, 'locked.jpg');
    await writeFile(path, jpeg);
    await chmod(path, 0o444);
    await expect(exportEdit({ sourcePath: path, op, target: 'overwrite' })).rejects.toThrow(
      'locked.jpg: cannot overwrite a read-only file',
    );
    expect(Buffer.compare(await readFile(path), jpeg)).toBe(0);
    expect(await readdir(folder)).toEqual(['locked.jpg']);
  });

  it('leaves the source as it was when overwriting fails in the folder', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return; // permissions do not apply
    const { chmod, mkdir } = await import('node:fs/promises');
    const folder = join(dir, 'readonly-folder');
    await mkdir(folder);
    const jpeg = await encodeJpeg(syntheticPhoto(W, H));
    const path = join(folder, 'a.jpg');
    await writeFile(path, jpeg);
    await chmod(folder, 0o555);
    try {
      await expect(exportEdit({ sourcePath: path, op, target: 'overwrite' })).rejects.toThrow(
        folder,
      );
      expect(Buffer.compare(await readFile(path), jpeg)).toBe(0);
      expect(await readdir(folder)).toEqual(['a.jpg']);
    } finally {
      await chmod(folder, 0o755);
    }
  });

  it('fails per photo, naming the folder, when the folder cannot be written', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return; // permissions do not apply
    const { chmod, mkdir } = await import('node:fs/promises');
    const folder = join(dir, 'readonly');
    await mkdir(folder);
    const path = join(folder, 'a.jpg');
    await writeFile(path, await encodeJpeg(syntheticPhoto(W, H)));
    await chmod(folder, 0o555);
    try {
      await expect(exportEdit({ sourcePath: path, op })).rejects.toThrow(folder);
      await expect(exportEdit({ sourcePath: path, op })).rejects.toBeInstanceOf(ExportFailure);
      expect(await readdir(folder)).toEqual(['a.jpg']);
    } finally {
      await chmod(folder, 0o755);
    }
  });
});

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

describe('XMP that embeds an image', () => {
  const GDEPTH = `xmlns:GDepth="${GOOGLE_DEPTH_NS}"`;
  let original: Buffer;
  let originalBase64: string;
  let depthBase64: string;
  beforeAll(async () => {
    original = await encodeJpeg(syntheticPhoto(160, 120), { quality: 80 });
    originalBase64 = original.toString('base64');
    depthBase64 = (await encodeJpeg(syntheticPhoto(80, 60), { quality: 60 })).toString('base64');
  });

  async function scrubbed(
    segments: RawSegment[],
  ): Promise<{ source: Buffer; out: Buffer; removed: string[] }> {
    const base = await encodeJpeg(syntheticPhoto(64, 48));
    const source = withSegments(base, segments);
    const result = scrubSegments(parseHeader(source).segments);
    const out = withSegments(
      base,
      result.segments.map((s) => ({ marker: s.marker, payload: Buffer.from(s.payload) })),
    );
    return { source, out, removed: result.removed };
  }

  const holds = (data: Buffer, base64: string): boolean =>
    data.includes(Buffer.from(base64.slice(100, 300), 'latin1'));

  it('drops extended XMP carrying GImage:Data, and the pointer to it', async () => {
    const segments = [
      googleStandardXmp(),
      customXmpSegment({
        extended: true,
        namespaces: `xmlns:GImage="${GOOGLE_IMAGE_NS}"`,
        attributes: `GImage:Data="${originalBase64}"`,
      }),
    ];
    const { source, out, removed } = await scrubbed(segments);
    expect(inspectJpegPreviews(source).map((f) => f.kind)).toContain('xmp-embedded-image');
    expect(holds(out, originalBase64)).toBe(false);
    expect(out.includes(Buffer.from('http://ns.adobe.com/xmp/extension/'))).toBe(false);
    expect(out.includes(Buffer.from('HasExtendedXMP'))).toBe(false);
    expect(out.includes(Buffer.from('GImage:Mime="image/jpeg"'))).toBe(true);
    expect(removed).toContain('extended XMP with an embedded image');
    expect(inspectJpegPreviews(out)).toEqual([]);
  });

  it('keeps extended XMP and the pointer to it as they are when it holds no image', async () => {
    const segments = [
      googleStandardXmp(),
      customXmpSegment({ extended: true, attributes: 'xmp:Rating="3"' }),
    ];
    const { source, out, removed } = await scrubbed(segments);
    const app1 = (jpeg: Buffer): Buffer[] =>
      parseHeader(jpeg)
        .segments.filter((s) => s.marker === 0xe1)
        .map((s) => Buffer.from(s.payload));
    expect(app1(out)).toEqual(app1(source));
    expect(removed).toEqual([]);
  });

  it('drops extended XMP whose image is split over two segments', async () => {
    const extended = customXmpSegment({
      extended: true,
      attributes: `xmp:Anything="${originalBase64}"`,
    });
    const split = extended.payload.indexOf(Buffer.from(originalBase64.slice(0, 20))) + 100;
    const segments = [googleStandardXmp(), ...splitExtendedXmp(extended, split - 75)];
    const { source, out } = await scrubbed(segments);
    expect(inspectJpegPreviews(source).map((f) => f.kind)).toContain('xmp-embedded-image');
    expect(holds(out, originalBase64)).toBe(false);
    expect(out.includes(Buffer.from('HasExtendedXMP'))).toBe(false);
    expect(inspectJpegPreviews(out)).toEqual([]);
  });

  it('leaves no trace of the original in an export of a file with extended XMP', async () => {
    const base = await encodeJpeg(syntheticPhoto(W, H), { quality: 90 });
    const jpeg = withSegments(base, [
      googleStandardXmp(),
      customXmpSegment({
        extended: true,
        namespaces: `xmlns:GImage="${GOOGLE_IMAGE_NS}" ${GDEPTH}`,
        attributes: `GImage:Data="${originalBase64}" GDepth:Data="${depthBase64}"`,
      }),
    ]);
    const result = await exportEdit({ sourcePath: await write(jpeg), op });
    const written = await readFile(result.path);
    expect(holds(written, originalBase64)).toBe(false);
    expect(holds(written, depthBase64)).toBe(false);
    expect(inspectJpegPreviews(written)).toEqual([]);
  });

  const forms = {
    'GImage:Data attribute': {
      base64: () => originalBase64,
      namespaces: `xmlns:GImage="${GOOGLE_IMAGE_NS}"`,
      attributes: () => `GImage:Data="${originalBase64}"`,
      children: '',
    },
    'GImage:Data element': {
      base64: () => originalBase64,
      namespaces: `xmlns:GImage="${GOOGLE_IMAGE_NS}"`,
      attributes: () => '',
      children: () => `<GImage:Data>${originalBase64}</GImage:Data>`,
    },
    'GDepth:Data attribute': {
      base64: () => depthBase64,
      namespaces: GDEPTH,
      attributes: () => `GDepth:Data="${depthBase64}" GDepth:Confidence="${depthBase64}"`,
      children: '',
    },
    'GDepth:Data element': {
      base64: () => depthBase64,
      namespaces: GDEPTH,
      attributes: () => '',
      children: () =>
        `<GDepth:Data>${depthBase64}</GDepth:Data><GDepth:Confidence>${depthBase64}</GDepth:Confidence>`,
    },
  };
  for (const [name, form] of Object.entries(forms)) {
    it(`removes ${name} from standard XMP and keeps the rest`, async () => {
      const segment = customXmpSegment({
        namespaces: `xmlns:xmp="http://ns.adobe.com/xap/1.0/" ${form.namespaces}`,
        attributes: `xmp:Rating="4" ${typeof form.attributes === 'function' ? form.attributes() : ''}`,
        children: `<xmp:Label>Blue</xmp:Label>${typeof form.children === 'function' ? form.children() : ''}`,
      });
      const { source, out, removed } = await scrubbed([segment]);
      expect(inspectJpegPreviews(source).map((f) => f.kind)).toContain('xmp-embedded-image');
      expect(holds(out, form.base64())).toBe(false);
      expect(out.includes(Buffer.from('xmp:Rating="4"'))).toBe(true);
      expect(out.includes(Buffer.from('<xmp:Label>Blue</xmp:Label>'))).toBe(true);
      expect(removed).toContain('XMP embedded image');
      expect(inspectJpegPreviews(out)).toEqual([]);
    });
  }

  const photoshopXmp = (xmp: string): RawSegment => {
    const body = Buffer.from(xmp);
    const head = Buffer.alloc(12);
    head.write('8BIM', 0, 'latin1');
    head.writeUInt16BE(0x0424, 4);
    head.writeUInt32BE(body.length, 8);
    return {
      marker: 0xed,
      payload: Buffer.concat([
        Buffer.from('Photoshop 3.0\0', 'latin1'),
        head,
        body,
        Buffer.alloc(body.length % 2),
      ]),
    };
  };

  it('removes the properties from XMP inside Photoshop resources', async () => {
    const irb = photoshopXmp(
      `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:GImage="${GOOGLE_IMAGE_NS}" GImage:Data="${originalBase64}"/></rdf:RDF></x:xmpmeta>`,
    );
    const { source, out } = await scrubbed([irb]);
    expect(inspectJpegPreviews(source).map((f) => f.kind)).toContain('xmp-embedded-image');
    expect(holds(out, originalBase64)).toBe(false);
    expect(inspectJpegPreviews(out)).toEqual([]);
  });

  it('removes the properties under any prefix bound to the Google namespaces', async () => {
    const segment = customXmpSegment({
      namespaces: `xmlns:pic="${GOOGLE_IMAGE_NS}" xmlns:dm="${GOOGLE_DEPTH_NS}"`,
      attributes: `pic:Data="${originalBase64}"`,
      children: `<dm:Data>${depthBase64}</dm:Data>`,
    });
    const { source, out } = await scrubbed([segment]);
    expect(inspectJpegPreviews(source).map((f) => f.kind)).toContain('xmp-embedded-image');
    expect(holds(out, originalBase64)).toBe(false);
    expect(holds(out, depthBase64)).toBe(false);
    expect(inspectJpegPreviews(out)).toEqual([]);
  });

  it('flags Google image properties that are still there, whatever the prefix', async () => {
    const base = await encodeJpeg(syntheticPhoto(64, 48));
    for (const [namespaces, attributes] of [
      [`xmlns:pic="${GOOGLE_IMAGE_NS}"`, 'pic:Data="QUJD"'],
      [`xmlns:dm="${GOOGLE_DEPTH_NS}"`, 'dm:Confidence="QUJD"'],
      ['', 'GDepth:Data="QUJD"'],
    ] as const) {
      const jpeg = withSegments(base, [customXmpSegment({ namespaces, attributes })]);
      expect(
        inspectJpegPreviews(jpeg).map((f) => f.kind),
        attributes,
      ).toContain('xmp-embedded-image');
    }
  });

  const vendorBlob = (value: string): Parameters<typeof customXmpSegment>[0] => ({
    namespaces: 'xmlns:vendor="http://example.com/vendor/"',
    children: `<vendor:Blob>${value}</vendor:Blob>`,
  });

  const inspected = async (segment: RawSegment): Promise<string[]> =>
    inspectJpegPreviews(withSegments(await encodeJpeg(syntheticPhoto(64, 48)), [segment])).map(
      (f) => f.kind,
    );

  const signed = (signature: Buffer, length = 600): string =>
    Buffer.concat([signature, randomBytes(length)]).toString('base64');

  it('flags a JPEG run under a name it does not know, wrapped in lines or not', async () => {
    const urlSafe = originalBase64.replace(/\+/g, '-').replace(/\//g, '_');
    const wrapped = originalBase64.replace(/.{76}/g, '$&&#xA;');
    for (const value of [
      originalBase64,
      urlSafe,
      wrapped,
      originalBase64.replace(/.{64}/g, '$&\r\n'),
      originalBase64.replace(/.{64}/g, '$&\n    '),
    ]) {
      expect(await inspected(customXmpSegment(vendorBlob(value)))).toContain('xmp-embedded-image');
    }
  });

  it('flags PNG, GIF, WebP, HEIC and TIFF runs under a name it does not know', async () => {
    const riff = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);
    const heic = Buffer.concat([Buffer.alloc(4, 0x1c), Buffer.from('ftypheic')]);
    for (const signature of [
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('GIF89a'),
      riff,
      heic,
      Buffer.from('II*\0'),
      Buffer.from('MM\0*'),
    ]) {
      const value = signed(signature);
      expect(await inspected(customXmpSegment(vendorBlob(value))), value.slice(0, 16)).toContain(
        'xmp-embedded-image',
      );
    }
  });

  it('flags an image data URI, as an attribute and as an element', async () => {
    const uri = `data:image/jpeg;base64,${originalBase64}`;
    const namespaces = 'xmlns:vendor="http://example.com/vendor/"';
    expect(
      await inspected(customXmpSegment({ namespaces, attributes: `vendor:Src="${uri}"` })),
    ).toContain('xmp-embedded-image');
    expect(
      await inspected(
        customXmpSegment({ namespaces, children: `<vendor:Src>${uri}</vendor:Src>` }),
      ),
    ).toContain('xmp-embedded-image');
  });

  it('flags a JPEG behind a prefix of 1 to 16 bytes or an EXIF header, under a name it does not know', async () => {
    const exifHeader = Buffer.from('Exif\0\0II*\0\x08\0\0\0', 'latin1');
    const prefixes = [
      exifHeader,
      ...Array.from({ length: 16 }, (_, i) => Buffer.alloc(i + 1, 0x5a)),
    ];
    for (const prefix of prefixes) {
      const value = Buffer.concat([prefix, original]).toString('base64');
      expect(await inspected(customXmpSegment(vendorBlob(value))), `${prefix.length}`).toContain(
        'xmp-embedded-image',
      );
    }
  });

  it('flags a base64 run that starts out of step with the encoding', async () => {
    for (const lead of ['x', 'xy', 'xyz', 'xyzw', 'jpeg-', 'image_']) {
      expect(await inspected(customXmpSegment(vendorBlob(lead + originalBase64))), lead).toContain(
        'xmp-embedded-image',
      );
    }
  });

  it('flags an 8 by 8 JPEG', async () => {
    const tiny = (await encodeJpeg(syntheticPhoto(8, 8))).toString('base64');
    expect(tiny.length).toBeGreaterThan(256);
    expect(await inspected(customXmpSegment(vendorBlob(tiny)))).toContain('xmp-embedded-image');
  });

  it('flags a run of 256 characters and lets 255 through', async () => {
    expect(await inspected(customXmpSegment(vendorBlob(originalBase64.slice(0, 255))))).toEqual([]);
    expect(await inspected(customXmpSegment(vendorBlob(originalBase64.slice(0, 256))))).toContain(
      'xmp-embedded-image',
    );
  });

  it('flags runs wrapped at any line width', async () => {
    for (const width of [20, 60, 100, 500]) {
      const wrapped = originalBase64.replace(new RegExp(`.{${width}}`, 'g'), '$&\n');
      expect(await inspected(customXmpSegment(vendorBlob(wrapped))), `${width}`).toContain(
        'xmp-embedded-image',
      );
    }
  });

  it('flags no seeded random bytes of 1 to 3 KB, and no deflated darktable parameters', () => {
    const next = seededRandom(0x5eed);
    const bytes = (length: number): Buffer =>
      Buffer.from(Array.from({ length }, () => next() & 0xff));
    let flagged = 0;
    for (let i = 0; i < 2000; i++) {
      if (hasBase64Image(bytes(1024 + (next() % 2048)).toString('base64'))) flagged++;
    }
    expect(flagged).toBe(0);
    for (let i = 0; i < 200; i++) {
      const params = `gz12${deflateSync(bytes(1500)).toString('base64')}`.slice(0, 2000);
      expect(hasBase64Image(params)).toBe(false);
    }
  });

  const exported = async (segment: RawSegment): Promise<Buffer> => {
    const source = withSegments(await encodeJpeg(syntheticPhoto(W, H)), [segment]);
    const result = await exportEdit({ sourcePath: await write(source), op });
    return readFile(result.path);
  };

  const exifPrefixed = (): string =>
    Buffer.concat([Buffer.from('Exif\0\0II*\0\x08\0\0\0', 'latin1'), original]).toString('base64');

  it('exports a photo whose unknown property holds a prefixed JPEG, without the JPEG', async () => {
    const value = exifPrefixed();
    const neighbours = 'vendor:Rating="4"';
    for (const segment of [
      customXmpSegment({
        ...vendorBlob(value),
        attributes: `${neighbours} vendor:Blob="${value}"`,
      }),
      customXmpSegment({
        ...vendorBlob(value),
        attributes: neighbours,
        children: `<vendor:Blob>${value}</vendor:Blob><vendor:Note>kept</vendor:Note>`,
      }),
    ]) {
      const { out, removed } = await scrubbed([segment]);
      expect(removed).toContain('XMP embedded image');
      expect(holds(out, value)).toBe(false);
      expect(out.includes(Buffer.from(neighbours))).toBe(true);
      expect(inspectJpegPreviews(out)).toEqual([]);
      expect(holds(await exported(segment), value)).toBe(false);
    }
  });

  it('removes a base64 image from any attribute or element, wrapped or misaligned', async () => {
    const values = [
      originalBase64.replace(/.{60}/g, '$&\n'),
      originalBase64.replace(/.{76}/g, '$&&#xA;'),
      `jpeg-${originalBase64}`,
      `data:image/jpeg;base64,${originalBase64}`,
    ];
    for (const value of values) {
      for (const segment of [
        customXmpSegment({ ...vendorBlob(''), attributes: `vendor:Src='${value}'` }),
        customXmpSegment(vendorBlob(value)),
      ]) {
        const { out, removed } = await scrubbed([segment]);
        expect(removed).toContain('XMP embedded image');
        expect(holds(out, originalBase64)).toBe(false);
        expect(inspectJpegPreviews(out)).toEqual([]);
      }
    }
  });

  it('removes a base64 image from XMP inside Photoshop resources', async () => {
    const value = exifPrefixed();
    const irb = photoshopXmp(
      `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:vendor="http://example.com/vendor/" vendor:Blob="${value}"/></rdf:RDF></x:xmpmeta>`,
    );
    const { out, removed } = await scrubbed([irb]);
    expect(removed).toContain('XMP embedded image');
    expect(holds(out, value)).toBe(false);
    expect(inspectJpegPreviews(out)).toEqual([]);
  });

  it('scrubs 64 KB of hostile XMP in well under a second', async () => {
    const shapes = [
      ' a="'.repeat(16000),
      "<a>x</a b='".repeat(5000),
      '<a>'.repeat(20000),
      ` a="${'A'.repeat(255)}"`.repeat(250),
      `<a>${'A'.repeat(60000)}`,
      ' '.repeat(65000) + 'a="',
    ];
    for (const shape of shapes) {
      const text = `<x:xmpmeta>${shape.slice(0, 64 * 1024)}`;
      const started = performance.now();
      scrubXmp(text);
      expect(performance.now() - started, shape.slice(0, 12)).toBeLessThan(1000);
    }
  });

  it('lets darktable history parameters and long hex through, byte for byte', async () => {
    const next = seededRandom(0xda7a);
    const noise = (length: number): Buffer =>
      Buffer.from(Array.from({ length }, () => next() & 0xff));
    const params = `gz12${deflateSync(noise(1500)).toString('base64')}`.slice(0, 2000);
    const hex = noise(1000).toString('hex');
    const segment = customXmpSegment({
      namespaces: 'xmlns:darktable="http://darktable.sf.net/"',
      attributes: `darktable:history_end="1" darktable:digest="${hex}"`,
      children: `<darktable:history><rdf:Seq><rdf:li darktable:operation="exposure" darktable:params="${params}" darktable:blendop_params="${params}"/></rdf:Seq></darktable:history>`,
    });
    const { source, out } = await scrubbed([segment]);
    expect(inspectJpegPreviews(source)).toEqual([]);
    expect(out.includes(segment.payload)).toBe(true);
    expect(inspectJpegPreviews(out)).toEqual([]);
  });

  it('removes the properties when a Google namespace is the default namespace', async () => {
    const segment = customXmpSegment({
      namespaces: `xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns="${GOOGLE_IMAGE_NS}"`,
      attributes: 'xmp:Rating="4"',
      children: `<Mime>image/jpeg</Mime><Data>${originalBase64}</Data>`,
    });
    const depth = customXmpSegment({
      namespaces: `xmlns="${GOOGLE_DEPTH_NS}"`,
      children: `<Data>${depthBase64}</Data><Confidence>${depthBase64}</Confidence>`,
    });
    const { source, out } = await scrubbed([segment, depth]);
    expect(inspectJpegPreviews(source).map((f) => f.kind)).toContain('xmp-embedded-image');
    expect(holds(out, originalBase64)).toBe(false);
    expect(holds(out, depthBase64)).toBe(false);
    expect(out.includes(Buffer.from('<Mime>image/jpeg</Mime>'))).toBe(true);
    expect(out.includes(Buffer.from('xmp:Rating="4"'))).toBe(true);
    expect(inspectJpegPreviews(out)).toEqual([]);
  });

  it('does not flag ordinary XMP, long text or base64 that is not an image', async () => {
    const prose = 'A long caption with many ordinary words in it. '.repeat(60);
    const digest = randomBytes(600).toString('base64');
    const shortImage = originalBase64.slice(0, 200);
    expect(
      await inspected(
        customXmpSegment({
          namespaces: 'xmlns:vendor="http://example.com/vendor/"',
          attributes: `vendor:Digest="${digest}" vendor:Thumb="${shortImage}"`,
          children: `<vendor:Caption>${prose}</vendor:Caption><vendor:Padding>${' '.repeat(2048)}</vendor:Padding>`,
        }),
      ),
    ).toEqual([]);
  });

  it('passes ordinary XMP through the scrubber untouched', async () => {
    const segment = customXmpSegment({
      namespaces:
        'xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"',
      attributes: 'xmp:CreateDate="2024-06-01T12:34:56"',
      children:
        '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Title</rdf:li></rdf:Alt></dc:title>',
    });
    const { out, removed } = await scrubbed([segment]);
    expect(out.includes(segment.payload)).toBe(true);
    expect(removed).toEqual([]);
    expect(inspectJpegPreviews(out)).toEqual([]);
  });
});

describe('JPEG comments that carry an image', () => {
  const comment = (payload: Buffer): RawSegment => ({ marker: 0xfe, payload });
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    randomBytes(400),
  ]);
  let original: Buffer;
  let base: Buffer;
  beforeAll(async () => {
    original = await encodeJpeg(syntheticPhoto(160, 120), { quality: 80 });
    base = await encodeJpeg(syntheticPhoto(64, 48));
  });

  const keptComments = (segment: RawSegment): Buffer[] =>
    scrubSegments(parseHeader(withSegments(base, [segment])).segments)
      .segments.filter((s) => s.marker === 0xfe)
      .map((s) => Buffer.from(s.payload));

  const kinds = (segment: RawSegment): string[] =>
    inspectJpegPreviews(withSegments(base, [segment])).map((f) => f.kind);

  it('flags raw image bytes and base64 images in a comment', () => {
    const base64 = original.toString('base64');
    for (const payload of [
      Buffer.concat([Buffer.from('shot on a phone '), original]),
      Buffer.concat([Buffer.from('shot on a phone '), png]),
      Buffer.from(base64),
      Buffer.from(base64.replace(/.{76}/g, '$&\n')),
      Buffer.from(png.toString('base64')),
    ]) {
      expect(kinds(comment(payload))).toContain('comment-embedded-image');
    }
  });

  it('flags raw GIF, WebP, TIFF and HEIC in a comment, and drops them', () => {
    const riff = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);
    const heic = Buffer.concat([Buffer.alloc(4, 0x1c), Buffer.from('ftypheic')]);
    for (const image of [
      Buffer.from('GIF89a'),
      riff,
      Buffer.from('II*\0'),
      Buffer.from('MM\0*'),
      heic,
    ]) {
      const carrier = comment(
        Buffer.concat([Buffer.from('shot on a phone '), image, randomBytes(100)]),
      );
      expect(kinds(carrier), image.toString('latin1')).toContain('comment-embedded-image');
      expect(keptComments(carrier)).toEqual([]);
    }
  });

  it('keeps a UTF-8 comment whose characters only resemble a signature', () => {
    for (const text of ['PNG logo: É', 'ÉPNG', 'Café GIF8 and RIFF and II* and MM']) {
      const utf8 = comment(Buffer.from(text, 'utf8'));
      expect(kinds(utf8), text).toEqual([]);
      expect(keptComments(utf8)).toEqual([utf8.payload]);
    }
  });

  it('keeps an ordinary comment byte for byte', () => {
    const ordinary = comment(Buffer.from('Holiday 2024, edited in pixlad. '.repeat(40)));
    expect(kinds(ordinary)).toEqual([]);
    expect(keptComments(ordinary)).toEqual([ordinary.payload]);
  });

  it('drops a comment that carries an image, so the export is clean', () => {
    const carrier = comment(Buffer.from(original.toString('base64')));
    expect(keptComments(carrier)).toEqual([]);
    const result = scrubSegments(parseHeader(withSegments(base, [carrier])).segments);
    expect(result.removed).toEqual(['comment with an embedded image']);
  });
});

describe('image data under a table that other image data overlaps', () => {
  type Entry = [tag: number, type: number, count: number, value: number];
  const C = CHUNK_LENGTH;

  const block = (
    size: number,
    ifds: Array<{ at: number; entries: Entry[]; next: number; count?: number }>,
    chunkAt: number,
    { little = true, ifd0 = 8, longs = [] as Array<[at: number, value: number]> } = {},
  ): Uint8Array => {
    const tiff = Buffer.alloc(size);
    const w16 = (v: number, at: number): number =>
      little ? tiff.writeUInt16LE(v, at) : tiff.writeUInt16BE(v, at);
    const w32 = (v: number, at: number): number =>
      little ? tiff.writeUInt32LE(v, at) : tiff.writeUInt32BE(v, at);
    tiff.write(little ? 'II' : 'MM', 0, 'latin1');
    w16(42, 2);
    w32(ifd0, 4);
    for (const { at, entries, next, count } of ifds) {
      w16(count ?? entries.length, at);
      entries.forEach(([tag, type, n, value], i) => {
        w16(tag, at + 2 + i * 12);
        w16(type, at + 4 + i * 12);
        w32(n, at + 6 + i * 12);
        w32(value, at + 10 + i * 12);
      });
      if (count === undefined) w32(next, at + 2 + entries.length * 12);
    }
    for (const [at, value] of longs) w32(value, at);
    rawPreviewChunk(0).copy(tiff, chunkAt);
    return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  };

  for (const little of [true, false]) {
    it(`is flagged when a thumbnail covers the IFD0 pointer (${little ? 'II' : 'MM'})`, () => {
      expectNoUnflaggedChunk(
        block(
          400,
          [
            {
              at: 8,
              entries: [
                [0x201, 4, 1, little ? 5 : 4],
                [0x202, 4, 1, 3],
              ],
              next: 0,
            },
            {
              at: 0x108,
              entries: [
                [0x111, 4, 1, 300],
                [0x8769, 4, 1, 8],
              ],
              next: 0,
            },
          ],
          300,
          { little, ifd0: 0x108 },
        ),
        1,
      );
    });
  }

  const exifPointers: Array<[string, Entry, boolean, Array<[number, number]>]> = [
    ['a SHORT', [0x8769, 3, 1, 200 << 16], false, []],
    ['a SHORT with a padding byte', [0x8769, 3, 1, 200 | (1 << 16)], true, []],
    ['two SHORT', [0x8769, 3, 2, 200 | (201 << 16)], true, []],
    [
      'two LONG',
      [0x8769, 4, 2, 400],
      true,
      [
        [400, 200],
        [404, 480],
      ],
    ],
  ];
  for (const [label, pointer, little, longs] of exifPointers) {
    it(`is flagged when a thumbnail covers an IFD named by ${label} Exif pointer`, () => {
      expectNoUnflaggedChunk(
        block(
          500,
          [
            { at: 8, entries: [pointer, [0x201, 4, 1, 200], [0x202, 4, 1, 60]], next: 0 },
            { at: 200, entries: [[0x111, 4, 1, 300]], next: 0 },
          ],
          300,
          { little, longs },
        ),
        1,
      );
    });
  }

  it('is flagged when a thumbnail rewrites a SubIFD pointer array', () => {
    expectNoUnflaggedChunk(
      block(
        500,
        [
          {
            at: 8,
            entries: [
              [0x14a, 4, 2, 400],
              [0x201, 4, 1, 405],
              [0x202, 4, 1, 1],
            ],
            next: 0,
          },
          { at: 456, entries: [[0x111, 4, 1, 300]], next: 0 },
          { at: 480, entries: [], next: 0 },
        ],
        300,
        {
          longs: [
            [400, 480],
            [404, 456],
          ],
        },
      ),
      1,
    );
  });

  it('is flagged when a strip covers the next IFD table', () => {
    expectNoUnflaggedChunk(
      block(
        400,
        [
          {
            at: 8,
            entries: [
              [0x111, 4, 1, 38],
              [0x117, 4, 1, 100],
            ],
            next: 38,
          },
          {
            at: 38,
            entries: [
              [0x111, 4, 1, 300],
              [0x117, 4, 1, C],
            ],
            next: 0,
          },
        ],
        300,
      ),
      1,
    );
  });

  it('is flagged when a later strip covers a table that kept a tag', () => {
    expectNoUnflaggedChunk(
      block(
        300,
        [
          { at: 8, entries: [[0x111, 4, 1, 200]], next: 26 },
          {
            at: 26,
            entries: [
              [0x111, 4, 1, 8],
              [0x117, 4, 1, 40],
            ],
            next: 0,
          },
        ],
        200,
      ),
      1,
    );
  });

  it('is flagged when a strip covers a table that cannot be walked', () => {
    expectNoUnflaggedChunk(
      block(
        500,
        [
          {
            at: 8,
            entries: [
              [0x111, 4, 1, 296],
              [0x117, 4, 1, 16],
              [0x14a, 4, 1, 300],
            ],
            next: 0,
          },
          {
            at: 300,
            entries: [
              [0x111, 4, 1, 420],
              [0x117, 4, 1, C],
            ],
            next: 0,
            count: 400,
          },
        ],
        420,
      ),
      1,
    );
  });

  it('is flagged when a JPEG marker in a kept entry runs over a kept strip tag', () => {
    const payload = Buffer.from(
      block(
        300,
        [
          {
            at: 8,
            entries: [
              [0x9999, 7, 4, 0xffd8ff00],
              [0x111, 4, 1, 200],
            ],
            next: 0,
          },
        ],
        200,
      ),
    );
    payload.writeUInt16BE(0xffd9, 6 + 8 + 2 + 24 + 4);
    expectNoUnflaggedChunk(payload, 1);
  });

  it('is flagged when an IFD1 overlapping IFD0 shares its kept entry', () => {
    expectNoUnflaggedChunk(
      block(
        300,
        [
          {
            at: 8,
            entries: [
              [0x9999, 4, 1, 0x10000],
              [0x111, 4, 1, 200],
            ],
            next: 20,
          },
        ],
        200,
      ),
      1,
    );
  });
});
