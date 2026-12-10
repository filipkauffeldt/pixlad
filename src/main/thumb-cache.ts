export class ThumbCache {
  private readonly entries = new Map<string, Buffer>();

  constructor(private readonly max: number) {}

  async load(id: string, render: () => Promise<Buffer>): Promise<Buffer> {
    const cached = this.entries.get(id);
    if (cached) return cached;
    const png = await render();
    this.entries.set(id, png);
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
    return png;
  }

  invalidate(id: string): void {
    this.entries.delete(id);
  }
}
