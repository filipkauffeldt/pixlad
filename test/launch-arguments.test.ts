import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { pathsFromArguments } from '../src/main/launch-arguments';

const folder = resolve('/photos');

describe('paths from launch arguments', () => {
  it('keeps absolute paths in the order they were given', () => {
    const paths = [join(folder, 'b 1.jpg'), join(folder, 'a.jpg')];
    expect(pathsFromArguments(paths, resolve('/elsewhere'))).toEqual(paths);
  });

  it('resolves relative paths against the folder the launch came from', () => {
    expect(pathsFromArguments(['a.jpg', join('..', 'b.jpg')], folder)).toEqual([
      join(folder, 'a.jpg'),
      resolve('/b.jpg'),
    ]);
  });

  it('turns file URLs into paths', () => {
    const path = join(folder, 'å photo #1.jpg');
    expect(pathsFromArguments([pathToFileURL(path).href], folder)).toEqual([path]);
  });

  it('keeps a malformed file URL so it is reported as unreadable', () => {
    expect(pathsFromArguments(['file:///%'], folder)).toEqual(['file:///%']);
  });

  it('leaves out switches and empty arguments', () => {
    const args = ['--updated', '--user-data-dir=/tmp/x', '-n', '', 'a.jpg'];
    expect(pathsFromArguments(args, folder)).toEqual([join(folder, 'a.jpg')]);
  });

  it('takes everything after -- as a file, also when it starts with a dash', () => {
    expect(pathsFromArguments(['-n', 'a.jpg', '--', '-b.jpg'], folder)).toEqual([
      join(folder, 'a.jpg'),
      join(folder, '-b.jpg'),
    ]);
  });
});
