// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Filip Kauffeldt

export interface IptcDataset {
  record: number;
  dataset: number;
  bytes: Uint8Array;
}

/** 2:200-202: the object preview file format, its version and the preview data. */
export const isIptcPreview = ({ record, dataset }: IptcDataset): boolean =>
  record === 2 && dataset >= 200 && dataset <= 202;

/** Split IPTC-IIM into datasets, or undefined when it does not parse to the very last byte. */
export function parseIptc(data: Uint8Array): IptcDataset[] | undefined {
  const datasets: IptcDataset[] = [];
  let at = 0;
  while (at < data.length) {
    if (at + 5 > data.length || data[at] !== 0x1c) return undefined;
    const record = data[at + 1]!;
    const dataset = data[at + 2]!;
    let length = (data[at + 3]! << 8) | data[at + 4]!;
    let dataAt = at + 5;
    if (length & 0x8000) {
      const lengthBytes = length & 0x7fff;
      if (lengthBytes < 1 || lengthBytes > 4 || dataAt + lengthBytes > data.length)
        return undefined;
      length = 0;
      for (let i = 0; i < lengthBytes; i++) length = length * 256 + data[dataAt + i]!;
      dataAt += lengthBytes;
    }
    if (dataAt + length > data.length) return undefined;
    datasets.push({ record, dataset, bytes: data.subarray(at, dataAt + length) });
    at = dataAt + length;
  }
  return datasets;
}
