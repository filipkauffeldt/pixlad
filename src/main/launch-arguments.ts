// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function toPath(argument: string, workingDirectory: string): string {
  if (/^file:\/\//i.test(argument)) {
    try {
      return fileURLToPath(argument);
    } catch {
      return argument;
    }
  }
  return resolve(workingDirectory, argument);
}

export function pathsFromArguments(
  userArguments: readonly string[],
  workingDirectory: string,
): string[] {
  const separator = userArguments.indexOf('--');
  const end = separator < 0 ? userArguments.length : separator;
  const beforeSeparator = userArguments.slice(0, end).filter((a) => !a.startsWith('-'));
  return [...beforeSeparator, ...userArguments.slice(end + 1)]
    .filter((argument) => argument !== '')
    .map((argument) => toPath(argument, workingDirectory));
}
