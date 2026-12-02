// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
import type { PixelBox } from '../../shared/mosaic';
import type { Component, Decoded } from './decode';
import { orientedToStored, storedToOriented } from './parse';

// Orthonormal 8-point DCT basis: COS[x * 8 + u] = c(u)/2 * cos((2x+1) u pi / 16).
export const COS = new Float64Array(64);
for (let x = 0; x < 8; x++) {
  for (let u = 0; u < 8; u++) {
    COS[x * 8 + u] =
      (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
}

const tmp = new Float64Array(64);

/** Dequantize and inverse-transform one block into `plane` (level shifted, clamped, rounded). */
export function idctBlock(
  coeffs: Int16Array,
  offset: number,
  quant: Uint16Array,
  plane: Uint8Array,
  planeStride: number,
  px: number,
  py: number,
): void {
  let acOnlyZero = true;
  for (let i = 1; i < 64; i++) {
    if (coeffs[offset + i] !== 0) {
      acOnlyZero = false;
      break;
    }
  }
  if (acOnlyZero) {
    const v = Math.min(255, Math.max(0, Math.round((coeffs[offset]! * quant[0]!) / 8 + 128)));
    for (let y = 0; y < 8; y++)
      plane.fill(v, (py + y) * planeStride + px, (py + y) * planeStride + px + 8);
    return;
  }
  // Columns: tmp[y][u] = sum_v F[v][u] * COS[y][v]
  for (let u = 0; u < 8; u++) {
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) {
        const c = coeffs[offset + v * 8 + u]!;
        if (c !== 0) sum += c * quant[v * 8 + u]! * COS[y * 8 + v]!;
      }
      tmp[y * 8 + u] = sum;
    }
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) sum += tmp[y * 8 + u]! * COS[x * 8 + u]!;
      plane[(py + y) * planeStride + px + x] = Math.min(255, Math.max(0, Math.round(sum + 128)));
    }
  }
}

export interface Plane {
  data: Uint8Array;
  /** Width in samples (stride), a whole number of blocks. */
  width: number;
  height: number;
}

/**
 * The stored image in cells of `8 * hmax` by `8 * vmax` pixels, so each block of every component
 * lies in one cell, and which cells to decode.
 */
export interface Cells {
  across: number;
  down: number;
  wanted: Uint8Array;
}

/** The cells holding the pixels of `boxes`, which are in the upright image. */
export function cellsFor(decoded: Decoded, boxes: readonly PixelBox[]): Cells {
  const { width, height, hmax, vmax } = decoded.header.frame;
  const across = Math.max(...decoded.components.map((c) => Math.ceil(c.stride / c.h)));
  const down = Math.max(...decoded.components.map((c) => Math.ceil(c.rows / c.v)));
  const wanted = new Uint8Array(across * down);
  const orientation = decoded.header.orientation;
  for (const box of boxes) {
    if (box.x1 <= box.x0 || box.y1 <= box.y0) continue;
    const [ax, ay] = orientedToStored(orientation, box.x0, box.y0, width, height);
    const [bx, by] = orientedToStored(orientation, box.x1 - 1, box.y1 - 1, width, height);
    const c0 = Math.floor(Math.min(ax, bx) / (8 * hmax));
    const c1 = Math.floor(Math.max(ax, bx) / (8 * hmax));
    const r0 = Math.floor(Math.min(ay, by) / (8 * vmax));
    const r1 = Math.floor(Math.max(ay, by) / (8 * vmax));
    for (let r = r0; r <= r1; r++) wanted.fill(1, r * across + c0, r * across + c1 + 1);
  }
  return { across, down, wanted };
}

/** Decode every component to its own sample plane, padded to whole MCUs; with `cells`, only those. */
export function decodePlanes(decoded: Decoded, cells?: Cells): Plane[] {
  return decoded.components.map((comp) => planeOf(decoded, comp, cells));
}

function planeOf(decoded: Decoded, comp: Component, cells: Cells | undefined): Plane {
  const quant = decoded.header.quant.get(comp.tq);
  if (!quant) throw new Error('JPEG has no quantization table for a component');
  const width = comp.stride * 8;
  const height = comp.rows * 8;
  const data = new Uint8Array(width * height);
  for (let row = 0; row < comp.rows; row++) {
    const cellRow = cells && Math.floor(row / comp.v) * cells.across;
    for (let col = 0; col < comp.stride; col++) {
      if (cells && !cells.wanted[cellRow! + Math.floor(col / comp.h)]) continue;
      idctBlock(comp.coeffs, (row * comp.stride + col) * 64, quant, data, width, col * 8, row * 8);
    }
  }
  return { data, width, height };
}

/**
 * Upright RGBA of the decoded image: chroma replicated (nearest), JFIF YCbCr to RGB, EXIF
 * orientation applied. No colour management: values are exactly what the file stores.
 */
export function planesToRgba(decoded: Decoded, planes: Plane[], cells?: Cells): Uint8Array {
  const { width, height, hmax, vmax } = decoded.header.frame;
  const swap = decoded.header.orientation >= 5;
  const out = new Uint8Array(width * height * 4);
  if (!cells) {
    toRgba(decoded, planes, out, swap ? height : width, 0, 0, width, height);
    return out;
  }
  const cellWidth = 8 * hmax;
  const cellHeight = 8 * vmax;
  for (let r = 0; r < cells.down; r++) {
    for (let c = 0; c < cells.across; c++) {
      if (!cells.wanted[r * cells.across + c]) continue;
      const x0 = c * cellWidth;
      const y0 = r * cellHeight;
      if (x0 >= width || y0 >= height) continue;
      const x1 = Math.min(width, x0 + cellWidth);
      const y1 = Math.min(height, y0 + cellHeight);
      toRgba(decoded, planes, out, swap ? height : width, x0, y0, x1, y1);
    }
  }
  return out;
}

function toRgba(
  decoded: Decoded,
  planes: Plane[],
  out: Uint8Array,
  outWidth: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): void {
  const { frame, orientation } = decoded.header;
  const { width, height, hmax, vmax } = frame;
  const y = planes[0]!;
  const cb = planes[1];
  const cr = planes[2];
  const hx = frame.components.map((c) => hmax / c.h);
  const vy = frame.components.map((c) => vmax / c.v);
  for (let row = y0; row < y1; row++) {
    for (let col = x0; col < x1; col++) {
      const lum = y.data[row * y.width + col]!;
      let r = lum;
      let g = lum;
      let b = lum;
      if (cb && cr) {
        const cbv = cb.data[Math.floor(row / vy[1]!) * cb.width + Math.floor(col / hx[1]!)]! - 128;
        const crv = cr.data[Math.floor(row / vy[2]!) * cr.width + Math.floor(col / hx[2]!)]! - 128;
        r = lum + 1.402 * crv;
        g = lum - 0.344136 * cbv - 0.714136 * crv;
        b = lum + 1.772 * cbv;
      }
      const [ox, oy] = storedToOriented(orientation, col, row, width, height);
      const at = (oy * outWidth + ox) * 4;
      out[at] = clamp8(r);
      out[at + 1] = clamp8(g);
      out[at + 2] = clamp8(b);
      out[at + 3] = 255;
    }
  }
}

export const clamp8 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/**
 * An eighth-size RGB image from DC values only (each pixel is the mean of an 8x8 block), upright.
 */
export function dcThumbnail(decoded: Decoded): { rgba: Uint8Array; width: number; height: number } {
  const { frame, orientation } = decoded.header;
  const comps = decoded.components;
  const bw = Math.ceil(frame.width / 8);
  const bh = Math.ceil(frame.height / 8);
  const swap = orientation >= 5;
  const outW = swap ? bh : bw;
  const outH = swap ? bw : bh;
  const out = new Uint8Array(outW * outH * 4);
  const q = comps.map((c) => decoded.header.quant.get(c.tq)?.[0] ?? 1);
  const sample = (ci: number, col: number, row: number): number => {
    const c = comps[ci]!;
    const sc = Math.min(c.stride - 1, Math.floor((col * c.h) / frame.hmax));
    const sr = Math.min(c.rows - 1, Math.floor((row * c.v) / frame.vmax));
    return (c.dc![sr * c.stride + sc]! * q[ci]!) / 8 + 128;
  };
  for (let row = 0; row < bh; row++) {
    for (let col = 0; col < bw; col++) {
      const lum = sample(0, col, row);
      let r = lum;
      let g = lum;
      let b = lum;
      if (comps.length === 3) {
        const cbv = sample(1, col, row) - 128;
        const crv = sample(2, col, row) - 128;
        r = lum + 1.402 * crv;
        g = lum - 0.344136 * cbv - 0.714136 * crv;
        b = lum + 1.772 * cbv;
      }
      const [ox, oy] = storedToOriented(orientation, col, row, bw, bh);
      const at = (oy * outW + ox) * 4;
      out[at] = clamp8(r);
      out[at + 1] = clamp8(g);
      out[at + 2] = clamp8(b);
      out[at + 3] = 255;
    }
  }
  return { rgba: out, width: outW, height: outH };
}
