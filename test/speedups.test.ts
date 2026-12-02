import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { exportEdit } from '../src/main/export-photo';
import { experiments } from '../src/main/faces/experiments';
import { dehaze } from '../src/main/faces/people';
import { runYuNet } from '../src/main/faces/yunet';
import type { MosaicOp } from '../src/shared/types';
import { encodeJpeg, exifSegment, syntheticPhoto, withSegments } from './helpers/fixtures';

const model = join(
  resolve(import.meta.dirname, '..'),
  'resources/models/face_detection_yunet_2026may.onnx',
);

/** A gradient with noise on it, so the dehaze tiles each get their own mean and spread. */
function picture(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  let seed = 12345;
  for (let i = 0; i < width * height; i++) {
    const x = i % width;
    const y = Math.floor(i / width);
    for (let k = 0; k < 3; k++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      rgba[i * 4 + k] = (x * (k + 1) + y * 2 + (seed >>> 24) / 4) & 255;
    }
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

afterEach(() => {
  experiments.dehaze = false;
  experiments.buffers = false;
  experiments.region = false;
  experiments.encoder = false;
});

describe('dehaze speedup', () => {
  it.each([
    [1, 1],
    [95, 40],
    [200, 333],
    [700, 450],
  ])('gives the same bytes at %ix%i', (width, height) => {
    const img = { rgba: picture(width, height), width, height };
    const before = dehaze(img).rgba;
    experiments.dehaze = true;
    expect(Buffer.compare(dehaze(img).rgba, before)).toBe(0);
  });
});

describe.skipIf(!existsSync(model))('YuNet buffer speedup', () => {
  it("gives the same output when a smaller tile reuses a bigger tile's array", async () => {
    const width = 1400;
    const height = 900;
    const rgba = picture(width, height);
    const tiles = [
      [0, 0, 640, 640],
      [700, 200, 620, 630],
      [300, 100, 300, 500],
      [100, 250, 640, 640],
      [760, 260, 607, 641],
    ] as const;
    const run = async () => {
      const all = [];
      for (const [x, y, w, h] of tiles) {
        all.push(await runYuNet(model, rgba, width, height, x, y, w, h, 0));
      }
      return all;
    };
    const before = await run();
    experiments.buffers = true;
    expect(await run()).toEqual(before);
    expect(await run()).toEqual(before);
  });
});

describe('export speedups', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pixlad-speedups-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const op: MosaicOp = {
    blockSizeRel: 12 / 517,
    areas: [
      { shape: { type: 'rect', x: 0.05, y: 0.1, w: 0.12, h: 0.2 } },
      { shape: { type: 'rect', x: 0.6, y: 0.55, w: 0.3, h: 0.4 } },
      { shape: { type: 'rect', x: 0.65, y: 0.6, w: 0.05, h: 0.05 }, mode: 'subtract' },
      { shape: { type: 'rect', x: 0.3, y: 0.3, w: 0.2, h: 0.2 }, enabled: false },
      {
        shape: {
          type: 'polygon',
          points: [
            { x: 0.4, y: 0.05 },
            { x: 0.55, y: 0.12 },
            { x: 0.47, y: 0.33 },
          ],
        },
      },
      { shape: { type: 'rect', x: 0.93, y: 0.9, w: 0.07, h: 0.1 } },
    ],
  };

  async function exported(jpeg: Buffer, name: string): Promise<Buffer> {
    const source = join(dir, `${name}.jpg`);
    await writeFile(source, jpeg);
    const { path } = await exportEdit({ sourcePath: source, op });
    const bytes = await readFile(path);
    await rm(path);
    return bytes;
  }

  for (const subsampling of ['4:2:0', '4:4:4'] as const) {
    for (const orientation of [1, 3, 6, 8]) {
      it(`gives the same file with ${subsampling} at orientation ${orientation}`, async () => {
        const plain = await encodeJpeg(syntheticPhoto(517, 389), { subsampling });
        const jpeg = withSegments(plain, [exifSegment({ orientation })]);
        const name = `${subsampling.replaceAll(':', '')}-${orientation}`;
        const before = await exported(jpeg, `${name}-before`);
        experiments.region = true;
        experiments.encoder = true;
        expect(Buffer.compare(await exported(jpeg, `${name}-after`), before)).toBe(0);
      });
    }
  }

  it('gives the same file from a progressive grey JPEG', async () => {
    const photo = syntheticPhoto(301, 207);
    const grey = await encodeJpeg(photo, { progressive: true });
    const sharp = (await import('sharp')).default;
    const jpeg = withSegments(
      await sharp(grey).greyscale().jpeg({ progressive: true }).toBuffer(),
      [],
    );
    const before = await exported(jpeg, 'grey-before');
    experiments.region = true;
    experiments.encoder = true;
    expect(Buffer.compare(await exported(jpeg, 'grey-after'), before)).toBe(0);
  });
});
