import { describe, expect, it } from 'vitest';
import { withoutBurnedAreas, type RetouchArea } from '../src/renderer/retouch';

const area = (id: number, mode: RetouchArea['mode']): RetouchArea => ({
  id,
  kind: 'rect',
  mode,
  enabled: true,
  shape: { type: 'rect', x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
});
const ids = (areas: RetouchArea[]): number[] => areas.map((a) => a.id);

describe('the areas left after Replace original', () => {
  it('drops a burned subtract with no pending add before it', () => {
    const areas = [area(1, 'add'), area(2, 'subtract'), area(3, 'add')];
    expect(ids(withoutBurnedAreas(areas, new Set([1, 2])))).toEqual([3]);
  });

  it('keeps a burned subtract while a pending add comes before it', () => {
    const areas = [area(1, 'add'), area(2, 'subtract')];
    expect(ids(withoutBurnedAreas(areas, new Set([2])))).toEqual([1, 2]);
  });

  it('keeps a pending subtract', () => {
    const areas = [area(1, 'add'), area(2, 'subtract')];
    expect(ids(withoutBurnedAreas(areas, new Set([1])))).toEqual([2]);
  });

  it('drops a burned add after a pending subtract', () => {
    const areas = [area(1, 'subtract'), area(2, 'add')];
    expect(ids(withoutBurnedAreas(areas, new Set([2])))).toEqual([1]);
  });
});
