// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
const MIN_BASE64_CHARACTERS = 256;
const SIGNATURE_CHARACTERS = 16;
const SEPARATOR = '(?:\\s|&#x?[0-9a-f]+;)';
const CHUNK = '[A-Za-z0-9+/_-]{16,}={0,2}';
const RUN = new RegExp(`${CHUNK}(?:${SEPARATOR}+${CHUNK})*`, 'gi');
const SEPARATORS = new RegExp(SEPARATOR, 'gi');

const PREFIXES = ['\xff\xd8\xff', '\x89PNG', 'GIF8', 'II*\0', 'MM\0*'];

function startsWithImageSignature(head: string): boolean {
  return (
    PREFIXES.some((prefix) => head.startsWith(prefix)) ||
    (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') ||
    head.slice(4, 8) === 'ftyp'
  );
}

/**
 * A base64 run of 256 characters or more that decodes to an image or container file, in one piece
 * or wrapped into lines, in either alphabet. Long values that are not images, such as hex digests
 * or the compressed parameters darktable writes, do not match.
 */
export function hasBase64Image(text: string): boolean {
  for (const [run] of text.matchAll(RUN)) {
    const payload = run.replace(SEPARATORS, '');
    if (payload.length < MIN_BASE64_CHARACTERS) continue;
    const head = Buffer.from(payload.slice(0, SIGNATURE_CHARACTERS), 'base64').toString('latin1');
    if (startsWithImageSignature(head)) return true;
  }
  return false;
}

/** A comment segment that holds a JPEG or PNG as raw bytes, or any image as base64 text. */
export function commentCarriesImage(payload: Uint8Array): boolean {
  const text = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString(
    'latin1',
  );
  return text.includes(PREFIXES[0]!) || text.includes(PREFIXES[1]!) || hasBase64Image(text);
}
