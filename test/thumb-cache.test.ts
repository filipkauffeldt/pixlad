import { describe, expect, it, vi } from 'vitest';
import { ThumbCache } from '../src/main/thumb-cache';

const png = (name: string): Buffer => Buffer.from(name);

function deferred() {
  let resolve!: (value: Buffer) => void;
  const promise = new Promise<Buffer>((done) => (resolve = done));
  return { promise, resolve };
}

describe('the thumbnail cache', () => {
  it('renders a photo once and serves it from memory after that', async () => {
    const cache = new ThumbCache(10);
    const render = vi.fn(async () => png('first'));
    await cache.load('a', render);
    expect(await cache.load('a', render)).toEqual(png('first'));
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('renders again after the photo is invalidated', async () => {
    const cache = new ThumbCache(10);
    await cache.load('a', async () => png('old'));
    cache.invalidate('a');
    expect(await cache.load('a', async () => png('new'))).toEqual(png('new'));
  });

  it('drops the oldest entry once it is over its limit', async () => {
    const cache = new ThumbCache(2);
    for (const id of ['a', 'b', 'c']) await cache.load(id, async () => png(id));
    const render = vi.fn(async () => png('again'));
    await cache.load('a', render);
    await cache.load('c', render);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('does not keep a render that started before the photo was invalidated', async () => {
    const cache = new ThumbCache(10);
    const slow = deferred();
    const stale = cache.load('a', () => slow.promise);
    cache.invalidate('a');
    slow.resolve(png('old file'));
    await stale;
    expect(await cache.load('a', async () => png('new file'))).toEqual(png('new file'));
  });

  it('does not keep a render for a photo that was removed meanwhile', async () => {
    const cache = new ThumbCache(10);
    const slow = deferred();
    const render = cache.load('gone', () => slow.promise);
    cache.invalidate('gone');
    slow.resolve(png('late'));
    await render;
    const again = vi.fn(async () => png('fresh'));
    await cache.load('gone', again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it('keeps a render that was not invalidated', async () => {
    const cache = new ThumbCache(10);
    const slow = deferred();
    const render = cache.load('a', () => slow.promise);
    cache.invalidate('b');
    slow.resolve(png('kept'));
    await render;
    expect(await cache.load('a', async () => png('other'))).toEqual(png('kept'));
  });

  it('does not serve a render that ended while a newer one runs', async () => {
    const cache = new ThumbCache(10);
    const older = deferred();
    const newer = deferred();
    const stale = cache.load('a', () => older.promise);
    cache.invalidate('a');
    const fresh = cache.load('a', () => newer.promise);
    older.resolve(png('old file'));
    await stale;
    const meanwhile = vi.fn(async () => png('new file'));
    expect(await cache.load('a', meanwhile)).toEqual(png('new file'));
    expect(meanwhile).toHaveBeenCalledOnce();
    newer.resolve(png('new file'));
    await fresh;
  });

  it('renders again after a render failed', async () => {
    const cache = new ThumbCache(10);
    await expect(
      cache.load('a', async () => {
        throw new Error('worker failed');
      }),
    ).rejects.toThrow('worker failed');
    const render = vi.fn(async () => png('ok'));
    expect(await cache.load('a', render)).toEqual(png('ok'));
    expect(await cache.load('a', render)).toEqual(png('ok'));
    expect(render).toHaveBeenCalledTimes(1);
  });
});
