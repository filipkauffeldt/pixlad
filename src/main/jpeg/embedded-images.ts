// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
const MIN_BASE64_CHARACTERS = 256;
const WINDOW_CHARACTERS = 2752;
const ALIGNMENTS = [0, 1, 2, 3];
const SEPARATOR = '(?:\\s|&#x?[0-9a-f]+;)';
const CHUNK = '[A-Za-z0-9+/_-]{16,}={0,2}';
const RUN = new RegExp(`${CHUNK}(?:${SEPARATOR}+${CHUNK})*`, 'gi');
const SEPARATORS = new RegExp(SEPARATOR, 'gi');

const IMAGE_SIGNATURE = new RegExp(
  [
    '\\xff\\xd8\\xff[\\xc0-\\xc4\\xdb\\xdd\\xe0-\\xef\\xfe]',
    '\\x89PNG\\r\\n\\x1a\\n',
    'GIF8[79]a',
    'II\\*\\0',
    'MM\\0\\*',
    'RIFF[\\s\\S]{4}WEBP',
    'ftyp',
  ].join('|'),
);

function containsImageSignature(latin1: string): boolean {
  return IMAGE_SIGNATURE.test(latin1);
}

/**
 * A base64 run of 256 characters or more whose first 2 KB decode to an image or container file at
 * any offset, in one piece or wrapped into lines, in either alphabet. The run is decoded from each
 * of the four alignments because it may start in the middle of a base64 group. Long values that
 * are not images, such as hex digests or the compressed parameters darktable writes, do not match.
 */
export function hasBase64Image(text: string): boolean {
  for (const [run] of text.matchAll(RUN)) {
    const payload = run.replace(SEPARATORS, '');
    if (payload.length < MIN_BASE64_CHARACTERS) continue;
    for (const alignment of ALIGNMENTS) {
      const window = payload.slice(alignment, alignment + WINDOW_CHARACTERS);
      if (containsImageSignature(Buffer.from(window, 'base64').toString('latin1'))) return true;
    }
  }
  return false;
}

/** A comment segment that holds an image as raw bytes or as base64 text. */
export function commentCarriesImage(payload: Uint8Array): boolean {
  const text = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString(
    'latin1',
  );
  return text.includes('\xff\xd8\xff') || text.includes('\x89PNG') || hasBase64Image(text);
}
