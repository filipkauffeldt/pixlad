import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddResult, PhotoInfo } from '../src/shared/ipc';
import type { Shape } from '../src/shared/types';

const photo = (id: string, name = `${id}.jpg`): PhotoInfo => ({
  id,
  path: `/photos/${name}`,
  name,
  width: 800,
  height: 600,
});

const rect: Shape = { type: 'rect', x: 0.2, y: 0.2, w: 0.3, h: 0.3 };

let api: { addPaths: ReturnType<typeof vi.fn>; removePhoto: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.resetModules();
  api = {
    addPaths: vi.fn(async (): Promise<AddResult> => ({ photos: [], refused: [], duplicates: 0 })),
    removePhoto: vi.fn(async () => undefined),
  };
  (globalThis as unknown as { window: unknown }).window = { api };
});

const store = () => import('../src/renderer/store');

describe('face padding', () => {
  it('gives a new photo the padding set last in the session', async () => {
    api.addPaths.mockResolvedValueOnce({ photos: [photo('a')], refused: [], duplicates: 0 });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);
    actions.setFacePadding(0.3);

    api.addPaths.mockResolvedValueOnce({ photos: [photo('b')], refused: [], duplicates: 0 });
    await actions.addPaths(['/photos/b.jpg']);
    expect(getState().photos.map((p) => p.facePadding)).toEqual([0.3, 0.3]);
  });

  it('moves photos with no areas yet, but leaves photos with areas as they are', async () => {
    api.addPaths.mockResolvedValueOnce({
      photos: [photo('a'), photo('b')],
      refused: [],
      duplicates: 0,
    });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg', '/photos/b.jpg']);
    actions.setFacePadding(0.3);

    actions.select('b');
    actions.addShape(rect, 'add');
    actions.select('a');
    actions.setFacePadding(0.4);
    const paddings = Object.fromEntries(getState().photos.map((p) => [p.info.id, p.facePadding]));
    expect(paddings).toEqual({ a: 0.4, b: 0.3 });
  });
});

describe('adding photos already in the session', () => {
  it('says how many were skipped', async () => {
    api.addPaths.mockResolvedValueOnce({ photos: [], refused: [], duplicates: 3 });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg', '/photos/b.jpg', '/photos/c.jpg']);
    expect(getState().notices.map((n) => n.lines)).toEqual([
      ['3 photos were already in the session.'],
    ]);
  });

  it('uses the singular for one', async () => {
    api.addPaths.mockResolvedValueOnce({ photos: [], refused: [], duplicates: 1 });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);
    expect(getState().notices.map((n) => n.lines)).toEqual([
      ['1 photo was already in the session.'],
    ]);
  });
});

describe('removing a photo from the session', () => {
  it('asks first when its areas have not been exported, and Keep leaves it alone', async () => {
    api.addPaths.mockResolvedValueOnce({ photos: [photo('a')], refused: [], duplicates: 0 });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);
    actions.addShape(rect, 'add');

    actions.remove('a');
    expect(getState().removePhotoQuestion).toEqual({ id: 'a', name: 'a.jpg' });
    expect(getState().photos).toHaveLength(1);
    expect(api.removePhoto).not.toHaveBeenCalled();

    actions.answerRemovePhoto(false);
    expect(getState().removePhotoQuestion).toBeUndefined();
    expect(getState().photos).toHaveLength(1);
  });

  it('takes it out of the session when Remove answers the question', async () => {
    api.addPaths.mockResolvedValueOnce({ photos: [photo('a')], refused: [], duplicates: 0 });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);
    actions.addShape(rect, 'add');

    actions.remove('a');
    actions.answerRemovePhoto(true);
    expect(getState().photos).toEqual([]);
    expect(api.removePhoto).toHaveBeenCalledWith('a');
  });

  it('removes a photo with nothing to lose immediately', async () => {
    api.addPaths.mockResolvedValueOnce({ photos: [photo('a')], refused: [], duplicates: 0 });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);

    actions.remove('a');
    expect(getState().removePhotoQuestion).toBeUndefined();
    expect(getState().photos).toEqual([]);
    expect(api.removePhoto).toHaveBeenCalledWith('a');
  });
});

describe('opening photos from outside the window', () => {
  const added = (...ids: string[]): AddResult => ({
    photos: ids.map((id) => photo(id)),
    refused: [],
    duplicates: 0,
    firstId: ids[0],
  });

  it('shows the first of the new photos', async () => {
    api.addPaths.mockResolvedValueOnce(added('a')).mockResolvedValueOnce(added('b', 'c'));
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);
    await actions.addPaths(['/photos/b.jpg', '/photos/c.jpg'], true);
    expect(getState().photos.map((p) => p.info.id)).toEqual(['a', 'b', 'c']);
    expect(getState().currentId).toBe('b');
  });

  it('shows a photo that is already in the session', async () => {
    api.addPaths
      .mockResolvedValueOnce(added('a', 'b'))
      .mockResolvedValueOnce({ photos: [], refused: [], duplicates: 1, firstId: 'b' });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg', '/photos/b.jpg']);
    await actions.addPaths(['/photos/b.jpg'], true);
    expect(getState().currentId).toBe('b');
  });

  it('stays on the current photo while a question about it is open', async () => {
    api.addPaths.mockResolvedValueOnce(added('a')).mockResolvedValueOnce(added('b'));
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);
    actions.addShape(rect, 'add');
    actions.remove('a');
    await actions.addPaths(['/photos/b.jpg'], true);
    expect(getState().photos).toHaveLength(2);
    expect(getState().currentId).toBe('a');
  });

  it('shows the first photo of the first chunk only', async () => {
    api.addPaths.mockResolvedValueOnce(added('a')).mockResolvedValueOnce(added('b'));
    const { actions, getState } = await store();
    await actions.addPaths(
      Array.from({ length: 26 }, (_, i) => `/photos/${i}.jpg`),
      true,
    );
    expect(getState().currentId).toBe('a');
  });

  it('exports the photo the choice was made for when another one opens meanwhile', async () => {
    api.addPaths.mockResolvedValueOnce(added('a')).mockResolvedValueOnce(added('b'));
    const exportPhoto = vi.fn(async () => ({ ok: false, message: 'stopped' }));
    let saved = (): void => undefined;
    const setExportTarget = vi.fn(() => new Promise<void>((done) => (saved = done)));
    Object.assign(api, { exportPhoto, setExportTarget });
    const { actions, getState } = await store();
    await actions.addPaths(['/photos/a.jpg']);
    actions.addShape(rect, 'add');
    const exporting = actions.chooseExportTarget('overwrite');
    await actions.addPaths(['/photos/b.jpg'], true);
    expect(getState().currentId).toBe('b');
    actions.addShape(rect, 'add');
    saved();
    await exporting;
    expect(exportPhoto).toHaveBeenCalledTimes(1);
    expect(exportPhoto).toHaveBeenCalledWith('a', expect.anything());
  });

  it('finishes one batch before the next, so the latest one is shown', async () => {
    let finishFirst = (_: AddResult): void => undefined;
    api.addPaths
      .mockReturnValueOnce(new Promise<AddResult>((done) => (finishFirst = done)))
      .mockResolvedValueOnce(added('b'));
    const { actions, getState } = await store();
    const first = actions.addPaths(['/photos/a.jpg'], true);
    const second = actions.addPaths(['/photos/b.jpg'], true);
    await Promise.resolve();
    expect(api.addPaths).toHaveBeenCalledTimes(1);
    finishFirst(added('a'));
    await first;
    expect(getState().adding).toBe(true);
    await second;
    expect(getState().currentId).toBe('b');
    expect(getState().adding).toBe(false);
  });
});
