// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
const GOOGLE_IMAGE_NAMESPACE = 'http://ns.google.com/photos/1.0/image/';
const GOOGLE_DEPTH_NAMESPACE = 'http://ns.google.com/photos/1.0/depthmap/';
const XMP_NOTE_NAMESPACE = 'http://ns.adobe.com/xmp/note/';

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

const withTrailingSlash = (uri: string): string => (uri.endsWith('/') ? uri : `${uri}/`);

/**
 * The conventional prefix plus every prefix the document binds to the namespace. The default
 * namespace is the empty prefix.
 */
function prefixesBoundTo(text: string, namespace: string, conventional: string): string[] {
  const prefixes = new Set([conventional]);
  for (const binding of text.matchAll(
    /xmlns(?::([^\s=:<>"'/]+))?\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
  )) {
    const uri = binding[2] ?? binding[3] ?? '';
    if (withTrailingSlash(uri.trim()) === namespace) prefixes.add(binding[1] ?? '');
  }
  return [...prefixes];
}

const qualified = (prefixes: string[], ...local: string[]): string[] =>
  prefixes.flatMap((prefix) => local.map((name) => (prefix ? `${prefix}:${name}` : name)));

/** The default namespace does not apply to attributes, so an unprefixed name is an element. */
export const canBeAttribute = (name: string): boolean => name.includes(':');

/** Properties in which Google Camera stores the original picture and its depth map. */
export function googleImageProperties(text: string): string[] {
  return [
    ...qualified(prefixesBoundTo(text, GOOGLE_IMAGE_NAMESPACE, 'GImage'), 'Data'),
    ...qualified(prefixesBoundTo(text, GOOGLE_DEPTH_NAMESPACE, 'GDepth'), 'Data', 'Confidence'),
  ];
}

/** The property in standard XMP that points at extended XMP. */
export function extendedXmpPointers(text: string): string[] {
  return qualified(prefixesBoundTo(text, XMP_NOTE_NAMESPACE, 'xmpNote'), 'HasExtendedXMP');
}

export const XMP_EXTENDED_HEADER = 'http://ns.adobe.com/xmp/extension/\0';
const CHUNK_DATA = XMP_EXTENDED_HEADER.length + 32 + 4 + 4;

/** Extended XMP put back together from its segments, in the order of their offsets. */
export function joinExtendedXmp(payloads: readonly Uint8Array[]): Buffer {
  const chunks = payloads
    .filter((p) => p.length >= CHUNK_DATA)
    .map((p) => ({
      offset: Buffer.from(p.buffer, p.byteOffset, p.byteLength).readUInt32BE(CHUNK_DATA - 4),
      data: p.subarray(CHUNK_DATA),
    }))
    .sort((a, b) => a.offset - b.offset);
  return Buffer.concat(chunks.map((c) => c.data));
}
