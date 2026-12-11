// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
export class ThumbCache {
  private readonly entries = new Map<string, Buffer>();
  private readonly renders = new Map<string, object>();

  constructor(private readonly max: number) {}

  async load(id: string, render: () => Promise<Buffer>): Promise<Buffer> {
    const cached = this.entries.get(id);
    if (cached) return cached;
    const current = {};
    this.renders.set(id, current);
    try {
      const png = await render();
      if (this.renders.get(id) === current) this.store(id, png);
      return png;
    } finally {
      if (this.renders.get(id) === current) this.renders.delete(id);
    }
  }

  invalidate(id: string): void {
    this.entries.delete(id);
    this.renders.delete(id);
  }

  private store(id: string, png: Buffer): void {
    this.entries.set(id, png);
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }
}
