import { describe, expect, it, vi } from 'vitest';
import { ThumbCache } from '../src/main/thumb-cache';

const png = (name: string): Buffer => Buffer.from(name);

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
});
