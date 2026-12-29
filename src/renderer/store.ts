// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
import { useSyncExternalStore } from 'react';
import { defaultBlockPx } from '../shared/block-size';
import type { AfterExport, ExportTarget, PhotoInfo, Theme } from '../shared/ipc';
import type { ReleaseNote } from '../shared/update';
import { opHasAddedArea, type Point, type Rect, type Shape } from '../shared/types';
import {
  facesInLasso,
  newAreaId,
  opFromAreas,
  withDetectedFaces,
  withoutBurnedAreas,
  withoutFacesInside,
  type FaceData,
  type FaceShape,
  type RetouchArea,
  type Outline,
  type RetouchMode,
} from './retouch';

/** What a drag acts on: faces found inside it, or the drawn area itself. */
export type Target = 'faces' | 'area';
export type ExportStatus = 'idle' | 'exporting' | 'exported' | 'failed';

export interface PhotoState {
  info: PhotoInfo;
  areas: RetouchArea[];
  undo: RetouchArea[][];
  /** What Undo took off, newest last. Any new edit clears it. */
  redo: RetouchArea[][];
  blockPx: number;
  facePadding: number;
  /** Bumped by every change that alters the mosaic. */
  rev: number;
  /** The `rev` the last successful export was made from. */
  exportedRev: number;
  status: ExportStatus;
  message?: string;
  /** Bumped when the file on disk was overwritten, so the image and thumbnail load again. */
  fileVersion: number;
}

export interface Notice {
  id: number;
  lines: string[];
  kind: 'info' | 'error';
}

/** The update the app knows about, and how far along it is. */
export type UpdateState =
  | { phase: 'idle' }
  | { phase: 'available'; version: string }
  | { phase: 'downloading'; version: string; percent: number | undefined }
  /** Windows and Fedora: downloaded, and the app can restart into it. */
  | { phase: 'ready'; version: string }
  /** macOS: the disk image is in Downloads and open. */
  | { phase: 'opened'; version: string; fileName: string }
  | { phase: 'failed'; version: string; message: string };

/** What the About dialog says about its last "Check for updates", when no update is known. */
export type AboutCheck =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'up-to-date' }
  | { phase: 'error'; message: string };

export interface DetectRegion {
  photoId: string | undefined;
  shape: Shape | undefined;
}

/** An Export all in progress, or the numbers of the last one while the footer still shows them. */
export interface Batch {
  done: number;
  total: number;
  failed: string[];
  finished: boolean;
  ok: number;
  /** Cancel was pressed: the photo being written finishes, the rest are left alone. */
  cancelling: boolean;
  /** Photos that were never started because the batch was cancelled. */
  cancelled: number;
  /** A photo whose outlines are still being traced: it goes last, once they are in. */
  waiting?: string;
}

export interface AppState {
  photos: PhotoState[];
  currentId: string | undefined;
  target: Target;
  /** How found faces are covered. */
  faceShape: FaceShape;
  /** Outlines being traced after a detection, for the status bar. */
  tracing: { photoId: string; done: number; total: number } | undefined;
  outline: Outline;
  mode: RetouchMode;
  detecting: boolean;
  /** What the detector is looking at, so the stage can keep it in view. No shape: the whole photo. */
  detectRegion: DetectRegion | undefined;
  /** "No faces found", kept for a couple of seconds where the detector looked. */
  noFaces: DetectRegion | undefined;
  adding: boolean;
  notices: Notice[];
  toasts: Notice[];
  batch: Batch | undefined;
  dragging: boolean;
  exportTarget: ExportTarget;
  /** Whether the user has picked an export target. Until then the first export asks. */
  exportChosen: boolean;
  /** The first-export choice, open under the Export or the Export all button. */
  exportChoice: { anchor: 'export' | 'all' } | undefined;
  /** A photo whose unexported areas are about to be lost, waiting for an answer. */
  removePhotoQuestion: { id: string; name: string } | undefined;
  /** The Replace original confirmation, open for one photo or for every photo with a mosaic. */
  overwriteConfirm: { anchor: 'export' | 'all' } | undefined;
  /** False once the user ticked "Don't ask again this session". Never saved, so a restart asks. */
  overwriteAsk: boolean;
  checkForUpdates: boolean;
  theme: Theme;
  /** What happens to exported photos in the session: ask, keep, or remove. Saved. */
  afterExport: AfterExport;
  aboutOpen: boolean;
  shortcutsOpen: boolean;
  update: UpdateState;
  /** The user chose Later, so the prompt stays away until something new happens. */
  updatePromptHidden: boolean;
  /** What changed in the update, when GitHub has a list to show. */
  updateNotes: ReleaseNote[] | undefined;
  notesOpen: boolean;
  aboutCheck: AboutCheck;
  /** The question after an export: take these photos out of the session? */
  removeQuestion: { count: number; name: string | undefined } | undefined;
}

const initial: AppState = {
  photos: [],
  currentId: undefined,
  target: 'faces',
  faceShape: 'rectangle',
  tracing: undefined,
  outline: 'rect',
  mode: 'add',
  detecting: false,
  detectRegion: undefined,
  noFaces: undefined,
  adding: false,
  notices: [],
  toasts: [],
  batch: undefined,
  dragging: false,
  exportTarget: 'suffix',
  // True until the settings load, so an export started before that never asks twice.
  exportChosen: true,
  exportChoice: undefined,
  removePhotoQuestion: undefined,
  overwriteConfirm: undefined,
  overwriteAsk: true,
  checkForUpdates: true,
  theme: 'system',
  afterExport: 'ask',
  aboutOpen: false,
  shortcutsOpen: false,
  update: { phase: 'idle' },
  updatePromptHidden: false,
  updateNotes: undefined,
  notesOpen: false,
  aboutCheck: { phase: 'idle' },
  removeQuestion: undefined,
};

let state = initial;
const listeners = new Set<() => void>();
let noticeId = 0;

const set = (next: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void => {
  state = { ...state, ...(typeof next === 'function' ? next(state) : next) };
  listeners.forEach((l) => l());
};

export const getState = (): AppState => state;
export const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useApp = (): AppState => useSyncExternalStore(subscribe, getState, getState);

const isAsking = (s: AppState): boolean =>
  [s.exportChoice, s.overwriteConfirm, s.removePhotoQuestion, s.removeQuestion].some(Boolean);

/** Resolves once `ready` holds, checked after every change to the state. */
const until = (ready: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    if (ready()) return resolve();
    const stop = subscribe(() => {
      if (!ready()) return;
      stop();
      resolve();
    });
  });

export const longEdgeOf = (p: PhotoState): number => Math.max(p.info.width, p.info.height);
export const opOf = (p: PhotoState) =>
  opFromAreas(p.areas, p.blockPx, p.facePadding, longEdgeOf(p));
export const hasMosaic = (p: PhotoState): boolean => opHasAddedArea(opOf(p));
export const isUnexported = (p: PhotoState): boolean => hasMosaic(p) && p.exportedRev !== p.rev;
export const unexportedCount = (s: AppState): number => s.photos.filter(isUnexported).length;
export const currentPhoto = (s: AppState): PhotoState | undefined =>
  s.photos.find((p) => p.info.id === s.currentId);

const updatePhoto = (id: string, fn: (p: PhotoState) => PhotoState): void =>
  set((s) => ({ photos: s.photos.map((p) => (p.info.id === id ? fn(p) : p)) }));

/** Replace original asks before it writes over a file, unless it was just confirmed or silenced. */
const needsOverwriteConfirm = (confirmed: boolean): boolean =>
  !confirmed && state.exportTarget === 'overwrite' && state.overwriteAsk;

const UNDO_STEPS = 50;

/** An edit to the areas: remembered for Undo, forgets Redo, bumps the revision. */
const editAreas = (id: string, fn: (areas: RetouchArea[]) => RetouchArea[]): void =>
  updatePhoto(id, (p) => {
    const areas = fn(p.areas);
    if (areas === p.areas) return p;
    return {
      ...p,
      areas,
      undo: [...p.undo.slice(-(UNDO_STEPS - 1)), p.areas],
      redo: [],
      rev: p.rev + 1,
    };
  });

const INFO_NOTICE_MS = 8000;
let infoNoticeTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Errors stay until dismissed. An info notice replaces the previous one and clears itself after a
 * few seconds, so repeating the same action never stacks a pile of identical messages.
 */
const notify = (lines: string[], kind: Notice['kind'] = 'info'): void => {
  const id = ++noticeId;
  if (kind !== 'info') {
    set((s) => ({ notices: [...s.notices, { id, lines, kind }] }));
    return;
  }
  clearTimeout(infoNoticeTimer);
  set((s) => ({
    notices: [...s.notices.filter((n) => n.kind !== 'info'), { id, lines, kind }],
  }));
  infoNoticeTimer = setTimeout(() => actions.dismissNotice(id), INFO_NOTICE_MS);
};
const NO_FACES_MS = 2000;
let noFacesTimer: ReturnType<typeof setTimeout> | undefined;

const toast = (lines: string[]): void =>
  set((s) => ({ toasts: [...s.toasts, { id: ++noticeId, lines, kind: 'error' }] }));

/** The padding the user chose last. New photos start with it, for this session only. */
let lastFacePadding = 0.15;

const newPhoto = (info: PhotoInfo): PhotoState => ({
  info,
  areas: [],
  undo: [],
  redo: [],
  blockPx: defaultBlockPx(Math.max(info.width, info.height)),
  facePadding: lastFacePadding,
  rev: 0,
  exportedRev: 0,
  status: 'idle',
  fileVersion: 0,
});

let startupCheckDone = false;

let additions: Promise<void> = Promise.resolve();
let removalPrompts: Promise<void> = Promise.resolve();
let answerRemoveQuestion: ((remove: boolean, dontAsk: boolean) => void) | undefined;

/** Show the remove question and wait for the answer, and whether to stop asking. */
const askRemove = (
  count: number,
  name: string | undefined,
): Promise<{ remove: boolean; dontAsk: boolean }> =>
  new Promise((resolve) => {
    answerRemoveQuestion = (remove, dontAsk) => {
      answerRemoveQuestion = undefined;
      set({ removeQuestion: undefined });
      resolve({ remove, dontAsk });
    };
    set({ removeQuestion: { count, name } });
  });

/**
 * Take these exported photos out of the session, or keep them, as the After export setting says,
 * asking when it says ask. One question at a time, and a photo edited since its export is left
 * out: removing it would lose that edit.
 */
const offerRemoval = (ids: readonly string[]): Promise<void> => {
  const removable = (): PhotoState[] =>
    state.photos.filter((p) => ids.includes(p.info.id) && !isUnexported(p));
  removalPrompts = removalPrompts
    .then(async () => {
      const offered = removable();
      if (offered.length === 0 || state.afterExport === 'keep') return;
      let remove = true;
      if (state.afterExport === 'ask') {
        const name = offered.length === 1 ? offered[0]!.info.name : undefined;
        const answer = await askRemove(offered.length, name);
        remove = answer.remove;
        // The answer just given is the one that is saved.
        if (answer.dontAsk) void actions.setAfterExport(remove ? 'remove' : 'keep');
      }
      if (remove) for (const photo of removable()) actions.remove(photo.info.id);
    })
    .catch((cause: unknown) => {
      notify([`Could not remove the exported photos: ${errorText(cause)}`], 'error');
    });
  return removalPrompts;
};

const errorText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Take a photo out of the session, keeping the current photo near where it was. */
const removeNow = (id: string): void => {
  const index = state.photos.findIndex((p) => p.info.id === id);
  if (index < 0) return;
  void window.api.removePhoto(id);
  set((s) => {
    const photos = s.photos.filter((p) => p.info.id !== id);
    const currentId =
      s.currentId === id
        ? (photos[Math.min(index, photos.length - 1)]?.info.id ?? undefined)
        : s.currentId;
    return { photos, currentId };
  });
};

const sameBox = (a: Rect, b: Rect): boolean =>
  a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/** Faces traced per request, so outlines appear as they finish. */
const TRACE_BATCH = 8;

/**
 * Trace outlines for faces just added and put each batch in place as it comes, without a separate
 * Undo step. A face the tracing drops (a balaclava with nothing showing, a tattoo) is taken out.
 */
async function traceOutlines(id: string, faces: readonly FaceData[]): Promise<void> {
  set({ tracing: { photoId: id, done: 0, total: faces.length } });
  try {
    for (let start = 0; start < faces.length; start += TRACE_BATCH) {
      const batch = faces.slice(start, start + TRACE_BATCH);
      const outlines = await window.api.trace(
        id,
        batch.map(({ box, kind, angle, confirmed, eyes }) => ({
          box,
          kind,
          angle,
          confirmed,
          eyes,
        })),
      );
      updatePhoto(id, (p) => ({
        ...p,
        areas: p.areas.flatMap((a) => {
          if (!a.face) return [a];
          const k = batch.findIndex((f) => sameBox(f.box, a.face!.box));
          if (k < 0) return [a];
          const outline = outlines[k];
          if (outline === null) return [];
          return outline ? [{ ...a, face: { ...a.face, outline } }] : [a];
        }),
        rev: p.rev + 1,
      }));
      set({ tracing: { photoId: id, done: start + batch.length, total: faces.length } });
    }
  } catch (cause) {
    document.dispatchEvent(
      new CustomEvent('pixlad:detect-failed', {
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
    );
  } finally {
    set({ tracing: undefined });
  }
}

export const actions = {
  setDragging: (dragging: boolean): void => set({ dragging }),
  setAboutOpen: (aboutOpen: boolean): void => set({ aboutOpen }),
  setShortcutsOpen: (shortcutsOpen: boolean): void => set({ shortcutsOpen }),
  setTarget: (target: Target): void => set({ target }),
  /** Load the Outlines models ahead of use; nothing happens when they are loaded already. */
  warmFaces(): void {
    void window.api.warmFaces().catch(() => undefined);
  },

  /** How faces are covered; the faces already found on the current photo change with it. */
  setFaceShape(shape: FaceShape): void {
    set({ faceShape: shape });
    // Load the models now, while an area is picked, so the first Outlines run doesn't wait.
    if (shape === 'outline') actions.warmFaces();
    const id = state.currentId;
    if (!id) return;
    // Outlines are traced when faces are found: faces without one keep their shape.
    editAreas(id, (areas) =>
      areas.map((a) =>
        !a.face || (shape === 'outline' && !a.face.outline)
          ? a
          : { ...a, face: { ...a.face, shape } },
      ),
    );
  },
  setOutline: (outline: Outline): void => set({ outline }),
  /**
   * The answer to the remove question: true takes the photos out of the session. `dontAsk` saves
   * this answer as the After export setting.
   */
  answerRemove: (remove: boolean, dontAsk = false): void => answerRemoveQuestion?.(remove, dontAsk),
  setMode: (mode: RetouchMode): void => set({ mode }),
  dismissNotice: (id: number): void =>
    set((s) => ({
      notices: s.notices.filter((n) => n.id !== id),
      toasts: s.toasts.filter((n) => n.id !== id),
    })),

  async openDialog(): Promise<void> {
    const paths = await window.api.openDialog();
    if (paths.length > 0) await actions.addPaths(paths);
  },

  /** Add dropped files and folders. In chunks, so the window stays responsive for hundreds. */
  addPaths(paths: string[], showFirst = false): Promise<void> {
    set({ adding: true });
    const addition = additions.then(() => actions.addPathsNow(paths, showFirst));
    additions = addition;
    return addition.finally(() => {
      if (additions === addition) set({ adding: false });
    });
  },

  async addPathsNow(paths: string[], showFirst: boolean): Promise<void> {
    let shown = !showFirst;
    const refused: string[] = [];
    let duplicates = 0;
    try {
      for (let i = 0; i < paths.length; i += 25) {
        const result = await window.api.addPaths(paths.slice(i, i + 25));
        duplicates += result.duplicates;
        for (const r of result.refused) refused.push(`"${r.name}" ${r.reason}.`);
        if (result.photos.length > 0) {
          set((s) => ({
            photos: [...s.photos, ...result.photos.map(newPhoto)],
            currentId: s.currentId ?? result.photos[0]!.id,
          }));
        }
        if (!shown && result.firstId) {
          shown = true;
          if (!isAsking(state)) actions.select(result.firstId);
        }
      }
    } catch (cause) {
      refused.push(
        `Could not add the files: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (duplicates > 0) {
      notify([
        duplicates === 1
          ? '1 photo was already in the session.'
          : `${duplicates} photos were already in the session.`,
      ]);
    }
    if (refused.length > 0) {
      const shown = refused.slice(0, 8);
      if (refused.length > 8) shown.push(`…and ${refused.length - 8} more.`);
      notify(shown, 'error');
    }
  },

  select(id: string): void {
    if (state.photos.some((p) => p.info.id === id)) set({ currentId: id });
  },

  step(direction: 1 | -1): void {
    const index = state.photos.findIndex((p) => p.info.id === state.currentId);
    const next = state.photos[index + direction];
    if (next) set({ currentId: next.info.id });
  },

  /** Remove from the session only; the file is never touched. Asks first if work would be lost. */
  remove(id: string): void {
    const photo = state.photos.find((p) => p.info.id === id);
    if (!photo) return;
    if (isUnexported(photo)) {
      set({ removePhotoQuestion: { id, name: photo.info.name } });
      return;
    }
    removeNow(id);
  },

  /** The answer to "Remove <name> from the session?": true removes it, false keeps it. */
  answerRemovePhoto(remove: boolean): void {
    const question = state.removePhotoQuestion;
    set({ removePhotoQuestion: undefined });
    if (remove && question) removeNow(question.id);
  },

  addShape(shape: Shape, mode: RetouchMode): void {
    const id = state.currentId;
    if (!id) return;
    editAreas(id, (areas) => [
      ...areas,
      {
        id: newAreaId(),
        kind: shape.type === 'rect' ? 'rect' : 'lasso',
        mode,
        enabled: true,
        shape,
      },
    ]);
  },

  toggleArea(index: number): void {
    const id = state.currentId;
    if (!id) return;
    editAreas(id, (areas) =>
      areas.map((a, i) => (i === index ? { ...a, enabled: !a.enabled } : a)),
    );
  },

  /** Take one area away for good; Undo brings it back. */
  removeArea(index: number): void {
    const id = state.currentId;
    if (!id) return;
    editAreas(id, (areas) =>
      index >= 0 && index < areas.length ? areas.filter((_, i) => i !== index) : areas,
    );
  },

  removeFacesInside(region: Shape): void {
    const id = state.currentId;
    if (!id) return;
    editAreas(id, (areas) => {
      const next = withoutFacesInside(areas, region);
      return next.length === areas.length ? areas : next;
    });
  },

  addFaces(id: string, faces: FaceData[], mode: RetouchMode): void {
    editAreas(id, (areas) => {
      const next = withDetectedFaces(areas, faces, mode);
      return next.length === areas.length ? areas : next;
    });
  },

  /** The detector starts on `region` (none: the whole photo) or stops. */
  setDetecting(detecting: boolean, region?: Shape): void {
    if (!detecting) {
      set({ detecting, detectRegion: undefined });
      return;
    }
    clearTimeout(noFacesTimer);
    set({
      detecting,
      detectRegion: { photoId: state.currentId, shape: region },
      noFaces: undefined,
    });
  },

  /** The detector found nothing: say so where it looked, then let it go. */
  noFacesFound(): void {
    const where = state.detectRegion ?? { photoId: state.currentId, shape: undefined };
    clearTimeout(noFacesTimer);
    set({ detecting: false, detectRegion: undefined, noFaces: where });
    noFacesTimer = setTimeout(() => set({ noFaces: undefined }), NO_FACES_MS);
  },

  /**
   * Run the detector over `region` of a photo and add what it finds, as Faces + Add does. The
   * stage outlines the region (or the lasso) while it works; `outline: false` leaves it to the
   * label's whole-photo position.
   */
  async detectFaces(
    id: string,
    region: Rect,
    lasso?: readonly Point[],
    outline = true,
  ): Promise<void> {
    const shape: Shape | undefined = !outline
      ? undefined
      : lasso
        ? { type: 'polygon', points: [...lasso] }
        : region;
    actions.setDetecting(true, shape);
    const faceShape = state.faceShape;
    try {
      const found = await window.api.detect(id, region, { people: faceShape === 'outline' });
      const inside = lasso ? facesInLasso(found, lasso) : found;
      // Nothing found is not an error, but the user should see it, where the detector looked.
      if (inside.length === 0) actions.noFacesFound();
      const faces = inside.map(({ landmarks: _landmarks, ...f }) => ({ ...f, shape: faceShape }));
      actions.addFaces(id, faces, 'add');
      // The faces show (as ovals) right away; their outlines follow.
      if (faceShape === 'outline' && faces.length > 0) {
        actions.setDetecting(false);
        void traceOutlines(id, faces);
      }
    } catch (cause) {
      document.dispatchEvent(
        new CustomEvent('pixlad:detect-failed', {
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    } finally {
      actions.setDetecting(false);
    }
  },

  /** The whole current photo, for the Find all faces button and its shortcut. */
  async findAllFaces(): Promise<void> {
    const id = state.currentId;
    if (!id || state.detecting) return;
    await actions.detectFaces(id, { type: 'rect', x: 0, y: 0, w: 1, h: 1 }, undefined, false);
  },
  notice: (lines: string[], kind: Notice['kind'] = 'info'): void => notify(lines, kind),

  undo(): void {
    const id = state.currentId;
    if (!id) return;
    updatePhoto(id, (p) => {
      const previous = p.undo[p.undo.length - 1];
      if (!previous) return p;
      return {
        ...p,
        areas: previous,
        undo: p.undo.slice(0, -1),
        redo: [...p.redo, p.areas],
        rev: p.rev + 1,
      };
    });
  },

  redo(): void {
    const id = state.currentId;
    if (!id) return;
    updatePhoto(id, (p) => {
      const next = p.redo[p.redo.length - 1];
      if (!next) return p;
      return {
        ...p,
        areas: next,
        undo: [...p.undo.slice(-(UNDO_STEPS - 1)), p.areas],
        redo: p.redo.slice(0, -1),
        rev: p.rev + 1,
      };
    });
  },

  reset(): void {
    const id = state.currentId;
    if (id) editAreas(id, (areas) => (areas.length === 0 ? areas : []));
  },

  setBlockPx(px: number): void {
    const id = state.currentId;
    if (id) updatePhoto(id, (p) => (p.blockPx === px ? p : { ...p, blockPx: px, rev: p.rev + 1 }));
  },

  setFacePadding(value: number): void {
    lastFacePadding = value;
    const id = state.currentId;
    set((s) => ({
      photos: s.photos.map((p) => {
        if (p.facePadding === value) return p;
        if (p.info.id === id) return { ...p, facePadding: value, rev: p.rev + 1 };
        // A photo with no areas yet has nothing to keep its old value for.
        if (p.areas.length === 0) return { ...p, facePadding: value };
        return p;
      }),
    }));
  },

  /** Export one photo from what is on screen right now. */
  async exportPhoto(id: string, quiet = false): Promise<boolean> {
    const photo = state.photos.find((p) => p.info.id === id);
    if (!photo || !hasMosaic(photo)) return false;
    const rev = photo.rev;
    const op = opOf(photo);
    const exportedIds = new Set(photo.areas.filter((area) => area.enabled).map((area) => area.id));
    updatePhoto(id, (p) => ({ ...p, status: 'exporting', message: 'Exporting…' }));
    const result = await window.api.exportPhoto(id, op);
    if (result.ok && result.overwrote) {
      // The file now holds the areas that were on and they cannot be taken out again, so they stop
      // being edits. Areas that were off, and anything drawn while the export ran, are still edits.
      updatePhoto(id, (p) => {
        const areas = withoutBurnedAreas(p.areas, exportedIds);
        const nextRev = p.rev + 1;
        const next = {
          ...p,
          areas,
          undo: [],
          redo: [],
          rev: nextRev,
          status: 'exported' as const,
          fileVersion: p.fileVersion + 1,
          message: `Saved over ${result.name}`,
        };
        return { ...next, exportedRev: hasMosaic(next) ? p.exportedRev : nextRev };
      });
    } else if (result.ok) {
      updatePhoto(id, (p) => ({
        ...p,
        status: 'exported',
        exportedRev: rev,
        message: `Saved as ${result.name}${result.replaced ? ' (replaced the earlier export)' : ''}`,
      }));
    } else {
      updatePhoto(id, (p) => ({ ...p, status: 'failed', message: result.message }));
      if (!quiet) toast([result.message]);
    }
    return result.ok;
  },

  async exportCurrent(confirmed = false, id = state.currentId): Promise<void> {
    const photo = state.photos.find((p) => p.info.id === id);
    if (!id || !photo || !hasMosaic(photo) || photo.status === 'exporting') return;
    // Outlines still coming in would be missing from the file.
    if (state.tracing?.photoId === id) return;
    if (!state.exportChosen) {
      set({ exportChoice: { anchor: 'export' } });
      return;
    }
    if (needsOverwriteConfirm(confirmed)) {
      set({ overwriteConfirm: { anchor: 'export' } });
      return;
    }
    if (await actions.exportPhoto(id)) await offerRemoval([id]);
  },

  /**
   * Saves the choice from the first-export popover, then runs the export it was opened for. The
   * popover already said that Replace original cannot be undone, so it does not ask again.
   */
  async chooseExportTarget(target: ExportTarget): Promise<void> {
    const choice = state.exportChoice;
    const id = state.currentId;
    set({ exportChoice: undefined });
    await actions.setExportTarget(target);
    if (choice?.anchor === 'all') await actions.exportAll(true);
    else await actions.exportCurrent(true, id);
  },

  cancelExportChoice: (): void => set({ exportChoice: undefined }),

  /** Runs the export the Replace original confirmation was opened for. */
  async confirmOverwrite(dontAskAgain: boolean): Promise<void> {
    const confirm = state.overwriteConfirm;
    set({ overwriteConfirm: undefined, ...(dontAskAgain ? { overwriteAsk: false } : {}) });
    if (confirm?.anchor === 'all') await actions.exportAll(true);
    else if (confirm) await actions.exportCurrent(true);
  },

  cancelOverwrite: (): void => set({ overwriteConfirm: undefined }),

  async loadSettings(): Promise<void> {
    const { exportTarget, exportChosen, checkForUpdates, afterExport, theme } =
      await window.api.settings();
    set({ exportTarget, exportChosen, checkForUpdates, afterExport, theme });
  },

  async setTheme(theme: Theme): Promise<void> {
    set({ theme });
    try {
      await window.api.setTheme(theme);
    } catch (cause) {
      notify(
        [`Could not save the setting, so it lasts until you close the app: ${errorText(cause)}`],
        'error',
      );
    }
  },

  async setCheckForUpdates(checkForUpdates: boolean): Promise<void> {
    set({ checkForUpdates });
    try {
      await window.api.setCheckForUpdates(checkForUpdates);
    } catch (cause) {
      notify(
        [`Could not save the setting, so it lasts until you close the app: ${errorText(cause)}`],
        'error',
      );
    }
  },

  /** Reveal the exported file in the system file manager. */
  async showInFolder(id: string): Promise<void> {
    try {
      await window.api.showInFolder(id);
    } catch (cause) {
      notify([`Could not show the file: ${errorText(cause)}`], 'error');
    }
  },

  async setAfterExport(afterExport: AfterExport): Promise<void> {
    set({ afterExport });
    try {
      await window.api.setAfterExport(afterExport);
    } catch (cause) {
      notify(
        [`Could not save the setting, so it lasts until you close the app: ${errorText(cause)}`],
        'error',
      );
    }
  },

  async setExportTarget(exportTarget: ExportTarget): Promise<void> {
    set({ exportTarget, exportChosen: true });
    try {
      await window.api.setExportTarget(exportTarget);
    } catch (cause) {
      notify(
        [`Could not save the setting, so it lasts until you close the app: ${errorText(cause)}`],
        'error',
      );
    }
  },

  /** The quiet check when the app starts. A failure is only a console warning. */
  async checkForUpdatesOnStart(): Promise<void> {
    if (startupCheckDone) return;
    startupCheckDone = true;
    try {
      const result = await window.api.checkForUpdatesOnStart();
      if (result?.status === 'available') {
        set({
          update: { phase: 'available', version: result.version },
          updateNotes: result.notes,
          updatePromptHidden: false,
        });
      } else if (result?.status === 'error') {
        console.warn(`Could not check for updates: ${result.message}`);
      }
    } catch (cause) {
      console.warn(`Could not check for updates: ${errorText(cause)}`);
    }
  },

  /** The About dialog's button. */
  async checkForUpdates(): Promise<void> {
    if (state.aboutCheck.phase === 'checking') return;
    set({ aboutCheck: { phase: 'checking' } });
    try {
      const result = await window.api.checkForUpdates();
      if (result.status === 'available') {
        set({
          aboutCheck: { phase: 'idle' },
          update: { phase: 'available', version: result.version },
          updateNotes: result.notes,
        });
      } else if (result.status === 'up-to-date') {
        set({ aboutCheck: { phase: 'up-to-date' } });
      } else {
        set({ aboutCheck: { phase: 'error', message: result.message } });
      }
    } catch (cause) {
      set({ aboutCheck: { phase: 'error', message: errorText(cause) } });
    }
  },

  /** Download the update that was found, with progress. */
  async startUpdate(): Promise<void> {
    const current = state.update;
    if (current.phase !== 'available' && current.phase !== 'failed') return;
    const version = current.version;
    set({
      update: { phase: 'downloading', version, percent: undefined },
      updatePromptHidden: false,
    });
    const stop = window.api.onUpdateProgress((percent) =>
      set((s) => (s.update.phase === 'downloading' ? { update: { ...s.update, percent } } : {})),
    );
    try {
      const result = await window.api.downloadUpdate();
      if (!result.ok) {
        set({ update: { phase: 'failed', version, message: result.message } });
      } else if (result.next === 'restart') {
        set({ update: { phase: 'ready', version }, updatePromptHidden: false });
      } else {
        set({ update: { phase: 'opened', version, fileName: result.fileName } });
      }
    } catch (cause) {
      set({ update: { phase: 'failed', version, message: errorText(cause) } });
    } finally {
      stop();
    }
  },

  async installUpdate(): Promise<void> {
    if (state.update.phase !== 'ready') return;
    try {
      await window.api.installUpdate();
    } catch (cause) {
      notify([`Could not restart to update: ${errorText(cause)}`], 'error');
    }
  },

  hideUpdatePrompt: (): void => set({ updatePromptHidden: true }),

  setNotesOpen: (notesOpen: boolean): void =>
    set(notesOpen ? { notesOpen, aboutOpen: false } : { notesOpen }),

  /** Stop Export all after the photo being written. Photos already exported stay exported. */
  cancelExportAll(): void {
    set((s) =>
      s.batch && !s.batch.finished && !s.batch.cancelling
        ? { batch: { ...s.batch, cancelling: true } }
        : {},
    );
  },

  /** Every photo with a mosaic, one after the other, in the background. */
  async exportAll(confirmed = false): Promise<void> {
    if (state.batch && !state.batch.finished) return;
    // A photo still being traced goes last, so the others are not held up by it.
    const tracing = state.tracing?.photoId;
    const ids = state.photos
      .filter(hasMosaic)
      .map((p) => p.info.id)
      .sort((a, b) => Number(a === tracing) - Number(b === tracing));
    if (ids.length === 0) return;
    if (!state.exportChosen) {
      set({ exportChoice: { anchor: 'all' } });
      return;
    }
    if (needsOverwriteConfirm(confirmed)) {
      set({ overwriteConfirm: { anchor: 'all' } });
      return;
    }
    set({
      batch: {
        done: 0,
        total: ids.length,
        failed: [],
        finished: false,
        ok: 0,
        cancelling: false,
        cancelled: 0,
      },
    });
    const exported: string[] = [];
    const cancelFrom = (index: number): void => {
      const left = ids.slice(index).filter((rest) => state.photos.some((p) => p.info.id === rest));
      set((s) => ({ batch: s.batch && { ...s.batch, cancelled: left.length } }));
    };
    for (const [index, id] of ids.entries()) {
      if (state.batch?.cancelling) {
        cancelFrom(index);
        break;
      }
      if (state.tracing?.photoId === id) {
        set((s) => ({ batch: s.batch && { ...s.batch, waiting: id } }));
        await until(() => state.tracing?.photoId !== id || state.batch?.cancelling === true);
        set((s) => ({ batch: s.batch && { ...s.batch, waiting: undefined } }));
        if (state.batch?.cancelling) {
          cancelFrom(index);
          break;
        }
      }
      const find = (): PhotoState | undefined => state.photos.find((p) => p.info.id === id);
      const waited = find()?.status === 'exporting';
      if (waited) await until(() => find()?.status !== 'exporting');
      const photo = find();
      const covered = waited && photo?.status === 'exported' && !isUnexported(photo);
      if (waited && !covered && state.batch?.cancelling) {
        cancelFrom(index);
        break;
      }
      const name = photo?.info.name ?? id;
      let ok = covered;
      if (!covered && photo && hasMosaic(photo)) ok = await actions.exportPhoto(id, true);
      if (ok && !covered) exported.push(id);
      else if (!photo) {
        set((s) => ({ batch: s.batch && { ...s.batch, total: s.batch.total - 1 } }));
        continue;
      }
      set((s) => ({
        batch: s.batch && {
          ...s.batch,
          done: s.batch.done + 1,
          ok: s.batch.ok + (ok ? 1 : 0),
          failed: ok ? s.batch.failed : [...s.batch.failed, name],
        },
      }));
    }
    set((s) => ({ batch: s.batch && { ...s.batch, finished: true } }));
    const batch = state.batch;
    if (batch && batch.failed.length > 0) {
      toast([`${batch.ok} exported, ${batch.failed.length} failed:`, ...batch.failed]);
    }
    await offerRemoval(exported);
  },
};
