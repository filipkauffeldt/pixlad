// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
import { commentCarriesImage, hasBase64Image } from './embedded-images';
import { isIptcPreview, parseIptc } from './iptc';
import type { Segment } from './parse';
import {
  canBeAttribute,
  escapeRegExp,
  extendedXmpPointers,
  googleImageProperties,
  joinExtendedXmp,
} from './xmp-names';

/**
 * Metadata for the exported file: everything from the source that is not (or does not hold) a
 * thumbnail or preview, copied byte for byte; the rest is removed or blanked.
 *
 * Kept: JFIF without thumbnail, EXIF (IFD1 thumbnail and preview tags removed, embedded JPEG
 * streams zeroed), XMP (thumbnail and embedded-image properties removed), ICC profile chunks
 * (untouched), Photoshop resources (thumbnail resources and IPTC preview datasets removed, EXIF in
 * them scrubbed as EXIF), Adobe marker, comments.
 * Extended XMP is kept as it is unless it holds an image; then it is dropped with its pointer.
 * Dropped: MPF and every other APPn segment, and anything after EOI, because none of
 * that can be shown to be free of a preview of the unretouched picture.
 */
export interface ScrubResult {
  segments: Segment[];
  /** What was removed, for the per-photo status line. */
  removed: string[];
}

const latin1 = (b: Uint8Array, from = 0, to = b.length): string =>
  Buffer.from(b.buffer, b.byteOffset + from, to - from).toString('latin1');
const startsWith = (b: Uint8Array, text: string): boolean => latin1(b, 0, text.length) === text;

export function scrubSegments(segments: readonly Segment[]): ScrubResult {
  const kept: Segment[] = [];
  const removed: string[] = [];
  // Extended XMP is one document split over several segments, checked by a digest; keep it whole
  // or drop it whole.
  const extended = segments.filter((s) => s.marker === 0xe1 && startsWith(s.payload, XMP_EXT));
  const dropExtended =
    extended.length > 0 &&
    scrubXmp(latin1(joinExtendedXmp(extended.map((s) => s.payload)))).removed.length > 0;

  for (const segment of segments) {
    const { marker, payload } = segment;
    if (marker === 0xfe) {
      if (commentCarriesImage(payload)) removed.push('comment with an embedded image');
      else kept.push(segment);
    } else if (marker === 0xdb) {
      kept.push(segment);
    } else if (marker === 0xe0) {
      if (startsWith(payload, 'JFIF\0') && payload.length >= 14) {
        const clean = payload.slice(0, 14);
        clean[12] = 0;
        clean[13] = 0;
        if (payload.length > 14 || payload[12] || payload[13]) removed.push('JFIF thumbnail');
        kept.push({ marker, payload: clean });
      } else removed.push('APP0 other than JFIF');
    } else if (marker === 0xe1) {
      if (startsWith(payload, 'Exif\0\0')) {
        const result = scrubExif(payload);
        removed.push(...result.removed);
        kept.push({ marker, payload: result.payload });
      } else if (startsWith(payload, XMP_STD)) {
        const head = XMP_STD.length + 1;
        const text = latin1(payload, head);
        const scrubbed = scrubXmp(text);
        removed.push(...scrubbed.removed);
        const clean = dropExtended
          ? extendedXmpPointers(scrubbed.text).reduce(removeProperty, scrubbed.text)
          : scrubbed.text;
        kept.push({
          marker,
          payload: Buffer.concat([
            Buffer.from(payload.subarray(0, head)),
            Buffer.from(clean, 'latin1'),
          ]),
        });
      } else if (startsWith(payload, XMP_EXT)) {
        if (!dropExtended) kept.push(segment);
        else if (extended[0] === segment) removed.push('extended XMP with an embedded image');
      } else removed.push('unknown APP1');
    } else if (marker === 0xe2) {
      if (startsWith(payload, 'ICC_PROFILE\0')) kept.push(segment);
      else removed.push(startsWith(payload, 'MPF\0') ? 'MPF (multi-picture)' : 'unknown APP2');
    } else if (marker === 0xed) {
      const scrubbed = scrubIrb(payload);
      if (scrubbed) {
        if (scrubbed.removed.length > 0) removed.push(...scrubbed.removed);
        if (scrubbed.payload) kept.push({ marker, payload: scrubbed.payload });
      } else removed.push('unreadable Photoshop resources');
    } else if (marker === 0xee) {
      if (startsWith(payload, 'Adobe') && payload.length === 12) kept.push(segment);
      else removed.push('unknown APP14');
    } else if (marker >= 0xe0 && marker <= 0xef) {
      removed.push(`APP${marker - 0xe0}`);
    }
  }
  return { segments: kept, removed: [...new Set(removed)] };
}

const XMP_STD = 'http://ns.adobe.com/xap/1.0/';
const XMP_EXT = 'http://ns.adobe.com/xmp/extension/';

function removeProperty(text: string, name: string): string {
  const escaped = escapeRegExp(name);
  const withoutElements = text.replace(
    new RegExp(`<${escaped}(?:\\s[^>]*?)?(?:/>|>[\\s\\S]*?</${escaped}\\s*>)`, 'gi'),
    '',
  );
  return canBeAttribute(name)
    ? withoutElements.replace(new RegExp(`\\s${escaped}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'gi'), '')
    : withoutElements;
}

const ATTRIBUTE = /\s[\w:.-]+\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const TEXT_ELEMENT = /<([\w:.-]+)(?:\s[^<>]*)?>([^<]*)<\/\1\s*>/g;

/** Remove every attribute and element whose value is a base64 image, whatever it is named. */
function removeBase64Images(text: string): string {
  if (!hasBase64Image(text)) return text;
  return text
    .replace(ATTRIBUTE, (whole, double?: string, single?: string) =>
      hasBase64Image(double ?? single ?? '') ? '' : whole,
    )
    .replace(TEXT_ELEMENT, (whole, _name: string, content: string) =>
      hasBase64Image(content) ? '' : whole,
    );
}

/**
 * Remove the XMP thumbnail properties and the namespace that declares them, the properties that
 * embed the original picture or its depth map, and any property that holds a base64 image.
 */
export function scrubXmp(text: string): { text: string; removed: string[] } {
  const removed: string[] = [];
  const result = text
    .replace(/<(\w+):Thumbnails\b[^>]*>[\s\S]*?<\/\1:Thumbnails>/gi, '')
    .replace(/<(xmpGImg|xapGImg|xmpTNG|xmpTng):(\w+)\b[^>]*>[\s\S]*?<\/\1:\2>/g, '')
    .replace(/\s(xmpGImg|xapGImg|xmpTNG|xmpTng):\w+="[^"]*"/g, '')
    .replace(/\sxmlns:(xmpGImg|xapGImg|xmpTNG|xmpTng)="[^"]*"/g, '');
  if (result !== text) removed.push('XMP thumbnail');
  const withImages = googleImageProperties(result).reduce(removeProperty, result);
  const withoutImages = removeBase64Images(withImages);
  if (withoutImages !== result) removed.push('XMP embedded image');
  return { text: withoutImages, removed };
}

/** Photoshop image resources: drop the thumbnails, scrub embedded XMP, EXIF and IPTC previews. */
function scrubIrb(
  payload: Uint8Array,
): { payload: Uint8Array | undefined; removed: string[] } | undefined {
  const header = 'Photoshop 3.0\0';
  if (!startsWith(payload, header)) return undefined;
  const out: Buffer[] = [Buffer.from(header, 'latin1')];
  const removed: string[] = [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let at = header.length;
  while (at < payload.length) {
    if (at + 12 > payload.length || latin1(payload, at, at + 4) !== '8BIM') return undefined;
    const id = view.getUint16(at + 4);
    const nameLength = payload[at + 6]!;
    const nameField = (1 + nameLength) % 2 === 0 ? 1 + nameLength : 2 + nameLength;
    const sizeAt = at + 6 + nameField;
    if (sizeAt + 4 > payload.length) return undefined;
    const size = view.getUint32(sizeAt);
    const dataAt = sizeAt + 4;
    const end = dataAt + size + (size % 2);
    if (dataAt + size > payload.length) return undefined;
    const data = payload.subarray(dataAt, dataAt + size);
    const name = payload.subarray(at + 6, sizeAt);
    const iptc = id === 0x0404 ? parseIptc(data) : undefined;
    if (id === 0x0409 || id === 0x040c) {
      removed.push('Photoshop thumbnail');
    } else if (id === 0x0424) {
      const scrubbed = scrubXmp(latin1(data));
      removed.push(...scrubbed.removed);
      out.push(resource(id, name, Buffer.from(scrubbed.text, 'latin1')));
    } else if (id === 0x0422 || id === 0x0423) {
      const exif = scrubExif(Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), data]));
      removed.push(...exif.removed);
      out.push(resource(id, name, Buffer.from(exif.payload.subarray(6))));
    } else if (iptc?.some(isIptcPreview)) {
      removed.push('IPTC preview');
      const text = iptc.filter((d) => !isIptcPreview(d));
      out.push(resource(id, name, Buffer.concat(text.map((d) => d.bytes))));
    } else {
      out.push(Buffer.from(payload.subarray(at, Math.min(end, payload.length))));
    }
    at = end;
  }
  return { payload: out.length > 1 ? Buffer.concat(out) : undefined, removed };
}

function resource(id: number, nameField: Uint8Array, data: Buffer): Buffer {
  const head = Buffer.alloc(6);
  head.write('8BIM', 0, 'latin1');
  head.writeUInt16BE(id, 4);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([head, Buffer.from(nameField), size, data, Buffer.alloc(data.length % 2)]);
}

// ------------------------------------------------------------------------------------- EXIF

const IMAGE_DATA_TAGS = new Set([0x111, 0x117, 0x144, 0x145]);
const DOOMED_TAGS = new Set([0x201, 0x202, 0x2e, 0xc51b, ...IMAGE_DATA_TAGS]);

const TYPE_SIZE: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  13: 4,
};

const IFD_POINTER_TAGS = new Set([0x8769, 0x8825, 0xa005, 0x14a]);

/**
 * Take the thumbnail and preview out of an EXIF block: IFD1 is unlinked and blanked together with
 * its image data, preview tags are deleted from every IFD, and any JPEG stream still inside the
 * block (maker notes) is zeroed in place so nothing else changes offsets.
 *
 * Whatever cannot be zeroed with certainty stays visible to `inspectJpegPreviews`: strip and tile
 * tags whose chunks cannot be located, and an IFD1 that cannot be walked to the end, keep their
 * tags and their link so the export is refused.
 */
export function scrubExif(payload: Uint8Array): { payload: Uint8Array; removed: string[] } {
  const out = Uint8Array.from(payload);
  const removed: string[] = [];
  const tiff = out.subarray(6);
  const original = Uint8Array.from(tiff);
  const little = tiff[0] === 0x49;
  const view = new DataView(original.buffer, original.byteOffset, original.byteLength);
  const u16 = (at: number): number =>
    at >= 0 && at + 2 <= tiff.length ? view.getUint16(at, little) : 0;
  const u32 = (at: number): number =>
    at >= 0 && at + 4 <= tiff.length ? view.getUint32(at, little) : 0;
  if (tiff.length < 8 || (tiff[0] !== 0x49 && tiff[0] !== 0x4d) || u16(2) !== 42) {
    return { payload: out, removed };
  }
  const zero = (from: number, length: number): void => {
    if (from >= 0 && length > 0 && from + length <= tiff.length) tiff.fill(0, from, from + length);
  };
  const visited = new Set<number>();
  const tables = new Map<number, Buffer>();
  const spans = new Map<number, number>();
  let unwalkable = 0;
  const pointerArrays: Array<[at: number, size: number]> = [[0, 8]];

  const pointerTargets = (entry: number): number[] => {
    const type = u16(entry + 2);
    const count = u32(entry + 4);
    const unit = type === 3 ? 2 : type === 4 || type === 13 ? 4 : 0;
    const size = unit * count;
    const base = size <= 4 ? entry + 8 : u32(entry + 8);
    if (unit === 0 || count === 0 || count > 64 || base + size > tiff.length) return [];
    if (size > 4) pointerArrays.push([base, size]);
    return Array.from({ length: count }, (_, i) =>
      unit === 2 ? u16(base + i * 2) : u32(base + i * 4),
    );
  };

  const valueAt = (entry: number): number => {
    const type = u16(entry + 2);
    return type === 3 ? u16(entry + 8) : u32(entry + 8);
  };

  const valuesAt = (entry: number): number[] | undefined => {
    const type = u16(entry + 2);
    const unit = type === 3 ? 2 : type === 4 ? 4 : 0;
    const count = u32(entry + 4);
    const size = unit * count;
    const base = size <= 4 ? entry + 8 : u32(entry + 8);
    if (unit === 0 || base < 0 || base + size > tiff.length) return undefined;
    return Array.from({ length: count }, (_, i) =>
      unit === 2 ? u16(base + i * 2) : u32(base + i * 4),
    );
  };

  const stuck = new Set<number>();
  const zeroImageChunks = (
    entries: Array<{ tag: number; at: number }>,
    offsetsTag: number,
    countsTag: number,
  ): void => {
    const offsets = entries.filter((e) => e.tag === offsetsTag);
    const counts = entries.filter((e) => e.tag === countsTag);
    if (offsets.length === 0 && counts.length === 0) return;
    const from = offsets.length === 1 ? valuesAt(offsets[0]!.at) : undefined;
    const lengths = counts.length === 1 ? valuesAt(counts[0]!.at) : undefined;
    const provable =
      from &&
      lengths &&
      lengths.length >= from.length &&
      !from.some((start, i) => lengths[i] === 0 && start >= 8 && start < tiff.length);
    if (provable) {
      from.forEach((start, i) => zero(start, Math.min(lengths[i]!, tiff.length - start)));
    } else {
      for (const e of [...offsets, ...counts]) stuck.add(e.at);
    }
  };

  const walkIfd = (offset: number, isThumbnail: boolean): boolean => {
    if (offset < 8 || visited.has(offset)) return false;
    const count = u16(offset);
    const span = Math.min(2 + count * 12 + 4, tiff.length - offset);
    if (visited.size > 64 || count > 512 || offset + 2 + count * 12 + 4 > tiff.length) {
      unwalkable++;
      if (span > 0) {
        tables.set(offset, Buffer.from(original.subarray(offset, offset + span)));
        spans.set(offset, span);
      }
      return false;
    }
    visited.add(offset);
    const entries: Array<{ tag: number; at: number }> = [];
    for (let i = 0; i < count; i++)
      entries.push({ tag: u16(offset + 2 + i * 12), at: offset + 2 + i * 12 });
    const thumbOffset = entries.find((e) => e.tag === 0x201);
    const thumbLength = entries.find((e) => e.tag === 0x202);
    if (thumbOffset && thumbLength) zero(valueAt(thumbOffset.at), valueAt(thumbLength.at));
    zeroImageChunks(entries, 0x111, 0x117);
    zeroImageChunks(entries, 0x144, 0x145);
    const next = u32(offset + 2 + count * 12);
    for (const e of entries) {
      if (IFD_POINTER_TAGS.has(e.tag)) for (const at of pointerTargets(e.at)) walkIfd(at, false);
    }
    for (const e of entries) {
      if (e.tag === 0x201 || e.tag === 0x202) removed.push('EXIF thumbnail');
      if (IMAGE_DATA_TAGS.has(e.tag) && !stuck.has(e.at)) removed.push('EXIF preview');
      if ((e.tag === 0x2e || e.tag === 0xc51b) && TYPE_SIZE[u16(e.at + 2)] !== undefined) {
        const size = TYPE_SIZE[u16(e.at + 2)]! * u32(e.at + 4);
        if (size > 4) zero(u32(e.at + 8), size);
        removed.push('EXIF preview');
      }
    }
    const kept = entries.filter((e) => !DOOMED_TAGS.has(e.tag) || stuck.has(e.at));
    const table = Buffer.alloc(2 + kept.length * 12 + 4);
    const put = little ? table.writeUInt16LE.bind(table) : table.writeUInt16BE.bind(table);
    const put32 = little ? table.writeUInt32LE.bind(table) : table.writeUInt32BE.bind(table);
    put(kept.length, 0);
    kept.forEach((e, i) => table.set(original.subarray(e.at, e.at + 12), 2 + i * 12));
    let complete = true;
    let linked = next;
    if (next !== 0) {
      const stuckBefore = stuck.size;
      const unwalkableBefore = unwalkable;
      const walked = walkIfd(next, true);
      if (isThumbnail || offset === u32(4)) {
        if (walked && stuck.size === stuckBefore && unwalkable === unwalkableBefore) {
          tiff.fill(0, next, next + 2 + u16(next) * 12 + 4);
          tables.delete(next);
          linked = 0;
          removed.push('EXIF thumbnail');
        } else {
          complete = false;
        }
      }
    }
    put32(linked, 2 + kept.length * 12);
    tables.set(offset, table);
    spans.set(offset, 2 + count * 12 + 4);
    return complete;
  };
  walkIfd(u32(4), false);
  for (const [offset, table] of tables) {
    tiff.fill(0, offset, offset + spans.get(offset)!);
    tiff.set(table, offset);
  }

  // Anything that still looks like a JPEG stream in the block is a preview: zero it.
  for (let at = 0; at + 3 < tiff.length; at++) {
    if (tiff[at] === 0xff && tiff[at + 1] === 0xd8 && tiff[at + 2] === 0xff) {
      const end = jpegStreamEnd(tiff, at);
      zero(at, end - at);
      removed.push('JPEG preview inside EXIF');
      at = end;
    }
  }
  const intact =
    [...tables].every(([offset, table]) =>
      table.equals(tiff.subarray(offset, offset + table.length)),
    ) &&
    pointerArrays.every(([at, size]) =>
      Buffer.from(original.subarray(at, at + size)).equals(tiff.subarray(at, at + size)),
    );
  if (!intact) return { payload: Uint8Array.from(payload), removed: [] };
  return { payload: out, removed: [...new Set(removed)] };
}

/** End (exclusive) of the JPEG stream that starts at `start`; falls back to the next EOI. */
function jpegStreamEnd(data: Uint8Array, start: number): number {
  let pos = start + 2;
  while (pos + 3 < data.length) {
    if (data[pos] !== 0xff) break;
    const marker = data[pos + 1]!;
    if (marker === 0xd9) return pos + 2;
    if (marker === 0xda) {
      for (let i = pos + 4; i + 1 < data.length; i++) {
        if (data[i] === 0xff && data[i + 1] === 0xd9) return i + 2;
      }
      break;
    }
    pos += 2 + ((data[pos + 2]! << 8) | data[pos + 3]!);
  }
  for (let i = start + 2; i + 1 < data.length; i++) {
    if (data[i] === 0xff && data[i + 1] === 0xd9) return i + 2;
  }
  return Math.min(data.length, start + 4);
}
