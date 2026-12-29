// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt
const SETTLE_MS = 100;

export class OpenQueue {
  private waiting: string[] = [];
  private deliver: ((paths: string[]) => void) | undefined;
  private timer: NodeJS.Timeout | undefined;

  add(paths: readonly string[]): void {
    if (paths.length === 0) return;
    this.waiting.push(...paths);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), SETTLE_MS);
  }

  connect(deliver: (paths: string[]) => void): void {
    this.deliver = deliver;
    this.flush();
  }

  private flush(): void {
    if (!this.deliver || this.waiting.length === 0) return;
    clearTimeout(this.timer);
    const paths = this.waiting;
    this.waiting = [];
    this.deliver(paths);
  }
}
