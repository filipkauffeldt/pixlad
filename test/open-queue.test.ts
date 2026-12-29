import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenQueue } from '../src/main/open-queue';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('files waiting to be opened', () => {
  it('holds files until the page is ready', () => {
    const queue = new OpenQueue();
    const delivered: string[][] = [];
    queue.add(['a.jpg']);
    vi.runAllTimers();
    queue.connect((paths) => delivered.push(paths));
    expect(delivered).toEqual([['a.jpg']]);
  });

  it('delivers files that arrive one by one together, in order', () => {
    const queue = new OpenQueue();
    const delivered: string[][] = [];
    queue.connect((paths) => delivered.push(paths));
    queue.add(['a.jpg']);
    queue.add(['b.jpg']);
    queue.add(['c.jpg']);
    vi.runAllTimers();
    expect(delivered).toEqual([['a.jpg', 'b.jpg', 'c.jpg']]);
  });

  it('delivers each file once', () => {
    const queue = new OpenQueue();
    const delivered: string[][] = [];
    queue.connect((paths) => delivered.push(paths));
    queue.add(['a.jpg']);
    vi.runAllTimers();
    queue.add(['b.jpg']);
    vi.runAllTimers();
    expect(delivered).toEqual([['a.jpg'], ['b.jpg']]);
  });

  it('delivers nothing for a launch without files', () => {
    const queue = new OpenQueue();
    const deliver = vi.fn();
    queue.connect(deliver);
    queue.add([]);
    vi.runAllTimers();
    expect(deliver).not.toHaveBeenCalled();
  });
});
