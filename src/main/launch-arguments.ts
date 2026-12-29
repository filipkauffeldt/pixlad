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
  return userArguments
    .filter((argument) => argument !== '' && !argument.startsWith('-'))
    .map((argument) => toPath(argument, workingDirectory));
}
