import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeJpeg, syntheticPhoto } from '../helpers/fixtures';
import { launch, type Launched } from './app';

const root = resolve(import.meta.dirname, '../..');
const electronPath = createRequire(import.meta.url)('electron') as string;

let running: Launched | undefined;
afterEach(async () => {
  await running?.app.close().catch(() => undefined);
  running = undefined;
});

async function photoFolder(...names: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pixlad-launch-'));
  const jpeg = await encodeJpeg(syntheticPhoto(160, 120));
  await Promise.all(names.map((name) => writeFile(join(dir, name), jpeg)));
  return dir;
}

const inSession = (page: Page, count: number, name: string): Promise<unknown> =>
  page.waitForFunction(
    ([n, current]) =>
      document.querySelector('[data-testid="strip"]')?.getAttribute('data-count') === String(n) &&
      document.querySelector('[data-testid="file-name"]')?.textContent === current,
    [count, name] as const,
  );

function launchAgain(userData: string, args: string[], cwd = root): Promise<number | null> {
  const sandbox = process.platform === 'linux' ? ['--no-sandbox'] : [];
  const child = spawn(electronPath, [root, `--user-data-dir=${userData}`, ...sandbox, ...args], {
    cwd,
    stdio: 'ignore',
    timeout: 30_000,
  });
  return new Promise((done, fail) => {
    child.once('error', fail);
    child.once('exit', done);
  });
}

const windowCount = ({ app }: Launched): Promise<number> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

describe('launching with photos', () => {
  it('opens the photos given as arguments', async () => {
    const dir = await photoFolder('a.jpg', 'b.jpg');
    running = await launch({ args: [join(dir, 'a.jpg'), join(dir, 'b.jpg')] });
    await inSession(running.page, 2, 'a.jpg');
  });

  it('adds photos from a second launch to the open window and shows the first of them', async () => {
    const dir = await photoFolder('a.jpg', 'b.jpg', 'c.jpg');
    running = await launch({ args: [join(dir, 'a.jpg')] });
    await inSession(running.page, 1, 'a.jpg');
    expect(await launchAgain(running.userData, ['b.jpg', 'c.jpg'], dir)).toBe(0);
    await inSession(running.page, 3, 'b.jpg');
    expect(await windowCount(running)).toBe(1);
  });

  it('shows a photo that is already open instead of adding it twice', async () => {
    const dir = await photoFolder('a.jpg', 'b.jpg');
    running = await launch({ args: [join(dir, 'a.jpg'), join(dir, 'b.jpg')] });
    await inSession(running.page, 2, 'a.jpg');
    expect(await launchAgain(running.userData, [join(dir, 'b.jpg')])).toBe(0);
    await inSession(running.page, 2, 'b.jpg');
  });

  it('brings the window back when launched again without photos', async () => {
    running = await launch();
    const { app, userData } = running;
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const calls: string[] = [];
      (globalThis as { __calls?: string[] }).__calls = calls;
      window.isMinimized = () => true;
      window.restore = () => void calls.push('restore');
      window.focus = () => void calls.push('focus');
    });
    expect(await launchAgain(userData, [])).toBe(0);
    await expect
      .poll(() => app.evaluate(() => (globalThis as { __calls?: string[] }).__calls))
      .toEqual(['restore', 'focus']);
    await app.evaluate(({ BrowserWindow }) => {
      const window: Partial<Electron.BrowserWindow> = BrowserWindow.getAllWindows()[0]!;
      delete window.isMinimized;
      delete window.restore;
      delete window.focus;
    });
    expect(await windowCount(running)).toBe(1);
  });

  it('opens a file sent through the macOS open event', async () => {
    const dir = await photoFolder('a.jpg');
    running = await launch();
    await running.app.evaluate(
      ({ app }, path) => void app.emit('open-file', { preventDefault: () => undefined }, path),
      join(dir, 'a.jpg'),
    );
    await inSession(running.page, 1, 'a.jpg');
  });
});
