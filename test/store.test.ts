import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoInfo } from '../src/shared/ipc';
import type { Rect } from '../src/shared/types';
import {
  actions,
  currentPhoto,
  getState,
  isUnexported,
  type PhotoState,
} from '../src/renderer/store';

const api = {
  addPaths: vi.fn(),
  exportPhoto: vi.fn(),
  detect: vi.fn(),
  removePhoto: vi.fn(),
};
(globalThis as { window?: unknown }).window = { api };
// A failed detection is reported as an event on the document.
const events = new EventTarget();
(globalThis as { document?: unknown }).document = events;

let counter = 0;
/** Puts one fresh photo in the session and makes it the current one. */
async function addPhoto(): Promise<PhotoInfo> {
  const info = {
    id: `photo-${++counter}`,
    name: `p${counter}.jpg`,
    width: 1600,
    height: 1200,
  } as PhotoInfo;
  api.addPaths.mockResolvedValueOnce({ photos: [info], refused: [], duplicates: 0 });
  await actions.addPaths([info.name]);
  actions.select(info.id);
  return info;
}

const rect = (x: number): Rect => ({ type: 'rect', x, y: 0.2, w: 0.1, h: 0.1 });
const draw = (x: number): void => actions.addShape(rect(x), 'add');
const photo = (): PhotoState => currentPhoto(getState())!;
const xs = (): number[] => photo().areas.map((a) => (a.shape as Rect).x);

beforeEach(() => {
  api.addPaths.mockReset();
  api.exportPhoto.mockReset();
  api.detect.mockReset();
});

describe('redo', () => {
  it('has nothing to redo until something was undone', async () => {
    await addPhoto();
    draw(0.1);
    expect(photo().redo).toHaveLength(0);
    actions.redo();
    expect(xs()).toEqual([0.1]);
  });

  it('brings back what undo took off, one step at a time', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    actions.undo();
    actions.undo();
    expect(xs()).toEqual([]);
    expect(photo().redo).toHaveLength(2);
    actions.redo();
    expect(xs()).toEqual([0.1]);
    actions.redo();
    expect(xs()).toEqual([0.1, 0.3]);
    expect(photo().redo).toHaveLength(0);
    actions.undo();
    expect(xs()).toEqual([0.1]);
  });

  it('is cleared by a new edit', async () => {
    await addPhoto();
    draw(0.1);
    actions.undo();
    draw(0.5);
    expect(photo().redo).toHaveLength(0);
    actions.redo();
    expect(xs()).toEqual([0.5]);
  });

  it('is cleared by Reset, and Undo then brings the areas back', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    actions.undo();
    expect(photo().redo).toHaveLength(1);
    actions.reset();
    expect(photo().areas).toHaveLength(0);
    expect(photo().redo).toHaveLength(0);
    actions.undo();
    expect(xs()).toEqual([0.1]);
  });

  it('is kept when only the block size or padding changes', async () => {
    await addPhoto();
    draw(0.1);
    actions.undo();
    actions.setBlockPx(photo().blockPx + 1);
    actions.setFacePadding(0.3);
    expect(photo().redo).toHaveLength(1);
  });

  it('keeps each photo its own stack', async () => {
    const first = await addPhoto();
    draw(0.1);
    actions.undo();
    await addPhoto();
    expect(photo().redo).toHaveLength(0);
    actions.select(first.id);
    expect(photo().redo).toHaveLength(1);
  });

  it('stops undo at 50 steps and keeps the same limit going forward', async () => {
    await addPhoto();
    for (let i = 0; i < 60; i++) draw(i / 100);
    expect(photo().undo).toHaveLength(50);
    for (let i = 0; i < 50; i++) actions.undo();
    expect(photo().redo).toHaveLength(50);
    for (let i = 0; i < 50; i++) actions.redo();
    expect(photo().undo).toHaveLength(50);
    expect(xs()).toHaveLength(60);
  });

  it('is cleared when an export replaces the original', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    actions.undo();
    expect(photo().redo).toHaveLength(1);
    api.exportPhoto.mockResolvedValueOnce({ ok: true, overwrote: true, name: 'a.jpg' });
    await actions.exportPhoto(photo().info.id);
    expect(photo().undo).toHaveLength(0);
    expect(photo().redo).toHaveLength(0);
  });

  it('survives an export to a new copy', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    actions.undo();
    api.exportPhoto.mockResolvedValueOnce({ ok: true, overwrote: false, name: 'a_edit.jpg' });
    await actions.exportPhoto(photo().info.id);
    expect(photo().redo).toHaveLength(1);
  });
});

describe('replacing the original', () => {
  const replaced = { ok: true, overwrote: true, name: 'a.jpg' };

  /** Starts an export that stays running until `finish` is called. */
  function exportInFlight(): { done: Promise<boolean>; finish: () => void } {
    let finish = (): void => undefined;
    api.exportPhoto.mockReturnValueOnce(
      new Promise((resolve) => (finish = () => resolve(replaced))),
    );
    return { done: actions.exportPhoto(photo().info.id), finish };
  }

  it('takes the areas it burned in out of the list', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    api.exportPhoto.mockResolvedValueOnce(replaced);
    await actions.exportPhoto(photo().info.id);
    expect(photo().areas).toEqual([]);
    expect(isUnexported(photo())).toBe(false);
  });

  it('keeps an area that was switched off, since the file has none of it', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    actions.toggleArea(0);
    api.exportPhoto.mockResolvedValueOnce(replaced);
    await actions.exportPhoto(photo().info.id);
    expect(xs()).toEqual([0.1]);
    expect(photo().areas[0]!.enabled).toBe(false);
    expect(isUnexported(photo())).toBe(false);
    expect(photo().exportedRev).toBe(photo().rev);
  });

  it('keeps what was drawn while it ran', async () => {
    await addPhoto();
    draw(0.1);
    const running = exportInFlight();
    draw(0.5);
    running.finish();
    await running.done;
    expect(xs()).toEqual([0.5]);
    expect(isUnexported(photo())).toBe(true);
  });

  it('takes out an exported area that was switched off and on again while it ran', async () => {
    await addPhoto();
    draw(0.1);
    const running = exportInFlight();
    actions.toggleArea(0);
    actions.toggleArea(0);
    running.finish();
    await running.done;
    expect(photo().areas).toEqual([]);
    expect(isUnexported(photo())).toBe(false);
  });

  it('takes out an exported area that was switched off while it ran', async () => {
    await addPhoto();
    draw(0.1);
    const running = exportInFlight();
    actions.toggleArea(0);
    running.finish();
    await running.done;
    expect(photo().areas).toEqual([]);
    expect(isUnexported(photo())).toBe(false);
  });

  it('keeps an area that was off at the start and switched on while it ran', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    actions.toggleArea(0);
    const running = exportInFlight();
    actions.toggleArea(0);
    running.finish();
    await running.done;
    expect(xs()).toEqual([0.1]);
    expect(photo().areas[0]!.enabled).toBe(true);
    expect(isUnexported(photo())).toBe(true);
  });

  it('takes out a subtract area with the areas it carved', async () => {
    await addPhoto();
    draw(0.1);
    actions.addShape(rect(0.12), 'subtract');
    api.exportPhoto.mockResolvedValueOnce(replaced);
    await actions.exportPhoto(photo().info.id);
    expect(photo().areas).toEqual([]);
  });

  it('keeps a subtract area that still has a switched-off area to carve', async () => {
    await addPhoto();
    draw(0.1);
    draw(0.3);
    actions.addShape(rect(0.32), 'subtract');
    actions.toggleArea(1);
    api.exportPhoto.mockResolvedValueOnce(replaced);
    await actions.exportPhoto(photo().info.id);
    expect(photo().areas.map((a) => a.mode)).toEqual(['add', 'subtract']);
    expect(xs()).toEqual([0.3, 0.32]);
    expect(isUnexported(photo())).toBe(false);
  });

  it('takes out an exported area whose face shape changed while it ran', async () => {
    await addPhoto();
    api.detect.mockResolvedValueOnce([face(0.2)]);
    await actions.findAllFaces();
    const running = exportInFlight();
    actions.setFaceShape('oval');
    running.finish();
    await running.done;
    expect(photo().areas).toEqual([]);
    expect(isUnexported(photo())).toBe(false);
  });
});

const face = (x: number, score = 0.9) => ({
  box: { type: 'rect', x, y: 0.3, w: 0.1, h: 0.1 },
  score,
});
const faceAreas = (): { mode: string; enabled: boolean }[] =>
  photo().areas.filter((a) => a.kind === 'face');

describe('finding all faces', () => {
  it('runs the detector over the whole photo and adds each face like Faces + Add', async () => {
    await addPhoto();
    api.detect.mockResolvedValueOnce([face(0.1), face(0.5)]);
    await actions.findAllFaces();
    expect(api.detect).toHaveBeenCalledWith(
      photo().info.id,
      { type: 'rect', x: 0, y: 0, w: 1, h: 1 },
      { people: false },
    );
    expect(faceAreas()).toEqual([
      expect.objectContaining({ mode: 'add', enabled: true }),
      expect.objectContaining({ mode: 'add', enabled: true }),
    ]);
    expect(photo().undo).toHaveLength(1); // one step for both faces
  });

  it('adds with mosaic even while the Subtract mode is picked, as a drag would not', async () => {
    await addPhoto();
    actions.setMode('subtract');
    api.detect.mockResolvedValueOnce([face(0.2)]);
    await actions.findAllFaces();
    expect(faceAreas()).toEqual([expect.objectContaining({ mode: 'add' })]);
    actions.setMode('add');
  });

  it('does not add a face that is already there', async () => {
    await addPhoto();
    api.detect.mockResolvedValue([face(0.1)]);
    await actions.findAllFaces();
    await actions.findAllFaces();
    expect(faceAreas()).toHaveLength(1);
  });

  it('is busy while the detector runs, and ignores a second call', async () => {
    await addPhoto();
    let finish!: (faces: unknown[]) => void;
    api.detect.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const first = actions.findAllFaces();
    expect(getState().detecting).toBe(true);
    await actions.findAllFaces();
    expect(api.detect).toHaveBeenCalledTimes(1);
    finish([face(0.1)]);
    await first;
    expect(getState().detecting).toBe(false);
  });

  it('adds the faces to the photo it was started on, even if another is shown by then', async () => {
    const first = await addPhoto();
    let finish!: (faces: unknown[]) => void;
    api.detect.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const running = actions.findAllFaces();
    await addPhoto();
    finish([face(0.1)]);
    await running;
    expect(photo().areas).toHaveLength(0);
    actions.select(first.id);
    expect(faceAreas()).toHaveLength(1);
  });

  it('does nothing without a photo', async () => {
    while (getState().currentId) {
      actions.remove(getState().currentId!);
      actions.answerRemovePhoto(true); // photos with unexported areas ask first
    }
    await actions.findAllFaces();
    expect(api.detect).not.toHaveBeenCalled();
    expect(getState().detecting).toBe(false);
  });

  it('says so where it looked when no face is found, and reports a failure', async () => {
    await addPhoto();
    const failures: string[] = [];
    events.addEventListener('pixlad:detect-failed', (e) =>
      failures.push((e as CustomEvent).detail),
    );
    api.detect.mockResolvedValueOnce([]);
    await actions.findAllFaces();
    expect(getState().noFaces).toEqual({ photoId: photo().info.id, shape: undefined });
    expect(getState().notices).toHaveLength(0);
    api.detect.mockRejectedValueOnce(new Error('model missing'));
    await actions.findAllFaces();
    expect(failures).toEqual(['model missing']);
    expect(getState().detecting).toBe(false);
    expect(faceAreas()).toHaveLength(0);
  });

  it('leaves the stage to label the whole photo instead of outlining all of it', async () => {
    await addPhoto();
    let finish!: (faces: unknown[]) => void;
    api.detect.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const running = actions.findAllFaces();
    expect(getState().detectRegion).toEqual({ photoId: photo().info.id, shape: undefined });
    finish([]);
    await running;
    expect(getState().detectRegion).toBeUndefined();
  });

  it('hands the dragged region, or the lasso outline, to the stage', async () => {
    await addPhoto();
    const region: Rect = { type: 'rect', x: 0, y: 0, w: 0.3, h: 1 };
    let finish!: (faces: unknown[]) => void;
    api.detect.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const dragged = actions.detectFaces(photo().info.id, region);
    expect(getState().detectRegion?.shape).toEqual(region);
    finish([]);
    await dragged;

    const lasso = [
      { x: 0, y: 0 },
      { x: 0.3, y: 0 },
      { x: 0.3, y: 1 },
    ];
    api.detect.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const outlined = actions.detectFaces(photo().info.id, region, lasso);
    expect(getState().detectRegion?.shape).toEqual({ type: 'polygon', points: lasso });
    finish([]);
    await outlined;
  });

  it('keeps only faces inside a lasso when one is given', async () => {
    await addPhoto();
    const lasso = [
      { x: 0, y: 0 },
      { x: 0.3, y: 0 },
      { x: 0.3, y: 1 },
      { x: 0, y: 1 },
    ];
    api.detect.mockResolvedValueOnce([face(0.1), face(0.6)]);
    await actions.detectFaces(photo().info.id, { type: 'rect', x: 0, y: 0, w: 0.3, h: 1 }, lasso);
    expect(faceAreas()).toHaveLength(1);
  });
});

describe('exporting while outlines are traced', () => {
  it('leaves Export alone until the photo has its outlines', async () => {
    const extra = api as typeof api & Record<string, unknown>;
    extra['settings'] = vi.fn().mockResolvedValue({
      exportTarget: 'suffix',
      exportChosen: true,
      checkForUpdates: false,
      afterExport: 'keep',
      theme: 'dark',
    });
    extra['warmFaces'] = vi.fn().mockResolvedValue(undefined);
    let finish: (outlines: undefined[]) => void = () => undefined;
    extra['trace'] = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    await actions.loadSettings();
    await addPhoto();
    actions.setFaceShape('outline');
    api.detect.mockResolvedValueOnce([face(0.1)]);
    await actions.findAllFaces();
    expect(getState().tracing?.photoId).toBe(photo().info.id);

    await actions.exportCurrent();
    expect(api.exportPhoto).not.toHaveBeenCalled();

    finish([undefined]);
    await vi.waitFor(() => expect(getState().tracing).toBeUndefined());
    api.exportPhoto.mockResolvedValueOnce({ ok: true, name: 'p_edit.jpg', replaced: false });
    await actions.exportCurrent();
    expect(api.exportPhoto).toHaveBeenCalledOnce();
    actions.setFaceShape('rectangle');
  });

  it('exports the photo being traced last in Export all, once its outlines are in', async () => {
    const extra = api as typeof api & Record<string, unknown>;
    let finish: (outlines: undefined[]) => void = () => undefined;
    extra['trace'] = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const traced = await addPhoto();
    actions.setFaceShape('outline');
    api.detect.mockResolvedValueOnce([face(0.1)]);
    await actions.findAllFaces();
    actions.setFaceShape('rectangle');
    const other = await addPhoto();
    draw(0.5);
    api.exportPhoto.mockResolvedValue({ ok: true, name: 'x_edit.jpg', replaced: false });

    // Photos from earlier tests are in the session too; only these two matter here.
    const exported = (): unknown[] =>
      api.exportPhoto.mock.calls
        .map(([id]) => id)
        .filter((id) => id === traced.id || id === other.id);
    const running = actions.exportAll();
    await vi.waitFor(() => expect(getState().batch?.waiting).toBe(traced.id));
    expect(exported()).toEqual([other.id]);

    finish([undefined]);
    await running;
    expect(exported()).toEqual([other.id, traced.id]);
    expect(getState().batch).toMatchObject({ finished: true, waiting: undefined });
  });
});

describe('Export all while a single export runs', () => {
  const pending: Record<string, ((outcome: unknown) => void)[]> = {};
  const inFlight: Record<string, number> = {};
  let overlapped = false;
  const saved = { ok: true, name: 'x_edit.jpg', replaced: false };

  beforeEach(async () => {
    const extra = api as typeof api & Record<string, unknown>;
    extra['settings'] = vi.fn().mockResolvedValue({
      exportTarget: 'suffix',
      exportChosen: true,
      checkForUpdates: false,
      afterExport: 'keep',
      theme: 'dark',
    });
    await actions.loadSettings();
    for (const { info } of getState().photos) {
      actions.remove(info.id);
      actions.answerRemovePhoto(true);
    }
    for (const id of Object.keys(pending)) delete pending[id];
    for (const id of Object.keys(inFlight)) delete inFlight[id];
    overlapped = false;
    api.exportPhoto.mockImplementation(
      (id: string) =>
        new Promise((resolve) => {
          overlapped ||= (inFlight[id] ?? 0) > 0;
          inFlight[id] = (inFlight[id] ?? 0) + 1;
          (pending[id] ??= []).push((outcome) => {
            inFlight[id]!--;
            resolve(outcome);
          });
        }),
    );
  });

  afterEach(async () => {
    for (const waiting of Object.values(pending)) waiting.splice(0).forEach((done) => done(saved));
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (getState().removeQuestion) actions.answerRemove(false);
  });

  const settle = (id: string, outcome: unknown = saved): void => {
    pending[id]!.shift()!(outcome);
  };

  it('waits for the running export instead of starting a second one for the photo', async () => {
    const first = await addPhoto();
    draw(0.1);
    const second = await addPhoto();
    draw(0.5);
    actions.select(first.id);

    const single = actions.exportCurrent();
    const all = actions.exportAll();
    await vi.waitFor(() => expect(pending[first.id]).toHaveLength(1));
    expect(pending[second.id]).toBeUndefined();

    settle(first.id);
    await vi.waitFor(() => expect(pending[second.id]).toHaveLength(1));
    settle(second.id);
    await vi.waitFor(() => expect(getState().batch?.finished).toBe(true));
    await Promise.all([single, all]);

    expect(overlapped).toBe(false);
    expect(api.exportPhoto.mock.calls.map(([id]) => id)).toEqual([first.id, second.id]);
    expect(getState().batch).toMatchObject({ finished: true, total: 2, ok: 2, failed: [] });
  });

  it('counts a photo the single export covered as exported', async () => {
    const only = await addPhoto();
    draw(0.1);
    const single = actions.exportCurrent();
    const all = actions.exportAll();
    settle(only.id);
    await vi.waitFor(() => expect(getState().batch?.finished).toBe(true));
    await Promise.all([single, all]);

    expect(api.exportPhoto).toHaveBeenCalledOnce();
    expect(getState().batch).toMatchObject({ finished: true, total: 1, ok: 1, failed: [] });
  });

  it('counts a photo whose single export replaced the original as exported', async () => {
    const only = await addPhoto();
    draw(0.1);
    const single = actions.exportCurrent();
    const all = actions.exportAll();
    settle(only.id, { ok: true, overwrote: true, name: 'x.jpg' });
    await vi.waitFor(() => expect(getState().batch?.finished).toBe(true));
    await Promise.all([single, all]);

    expect(api.exportPhoto).toHaveBeenCalledOnce();
    expect(getState().batch).toMatchObject({ finished: true, total: 1, ok: 1, failed: [] });
  });

  it('exports a photo again when the single export failed', async () => {
    const only = await addPhoto();
    draw(0.1);
    const single = actions.exportCurrent();
    const all = actions.exportAll();
    settle(only.id, { ok: false, message: 'Disk full' });
    await vi.waitFor(() => expect(pending[only.id]).toHaveLength(1));
    settle(only.id);
    await vi.waitFor(() => expect(getState().batch?.finished).toBe(true));
    await Promise.all([single, all]);

    expect(overlapped).toBe(false);
    expect(getState().batch).toMatchObject({ finished: true, total: 1, ok: 1, failed: [] });
  });

  it('exports a photo that was edited while its single export ran', async () => {
    const only = await addPhoto();
    draw(0.1);
    const single = actions.exportCurrent();
    const all = actions.exportAll();
    draw(0.5);
    settle(only.id);
    await vi.waitFor(() => expect(pending[only.id]).toHaveLength(1));
    settle(only.id);
    await vi.waitFor(() => expect(getState().batch?.finished).toBe(true));
    await Promise.all([single, all]);

    expect(overlapped).toBe(false);
    expect(api.exportPhoto).toHaveBeenCalledTimes(2);
    expect(getState().batch).toMatchObject({ finished: true, total: 1, ok: 1, failed: [] });
  });

  it('counts the running export when cancelled while it waits for it', async () => {
    const first = await addPhoto();
    draw(0.1);
    await addPhoto();
    draw(0.5);
    actions.select(first.id);
    const single = actions.exportCurrent();
    const all = actions.exportAll();
    actions.cancelExportAll();
    settle(first.id);
    await Promise.all([single, all]);

    expect(api.exportPhoto).toHaveBeenCalledOnce();
    expect(getState().batch).toMatchObject({ finished: true, ok: 1, cancelled: 1, failed: [] });
  });

  it('leaves the remove question to the single export it waited for', async () => {
    const extra = api as typeof api & Record<string, ReturnType<typeof vi.fn>>;
    extra['settings']!.mockResolvedValueOnce({
      exportTarget: 'suffix',
      exportChosen: true,
      checkForUpdates: false,
      afterExport: 'ask',
      theme: 'dark',
    });
    await actions.loadSettings();
    const only = await addPhoto();
    draw(0.1);
    const single = actions.exportCurrent();
    const all = actions.exportAll();
    settle(only.id);
    await vi.waitFor(() => expect(getState().removeQuestion).toBeDefined());
    actions.answerRemove(false);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(getState().removeQuestion).toBeUndefined();
    await Promise.all([single, all]);
  });

  it('keeps Export on a photo the batch is exporting blocked', async () => {
    const only = await addPhoto();
    draw(0.1);
    const all = actions.exportAll();
    await vi.waitFor(() => expect(pending[only.id]).toHaveLength(1));
    await actions.exportCurrent();
    expect(api.exportPhoto).toHaveBeenCalledOnce();

    settle(only.id);
    await all;
  });
});
