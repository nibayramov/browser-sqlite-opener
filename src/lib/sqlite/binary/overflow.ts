import type { SqliteHeader } from './types';

/**
 * Reassembles an overflow cell payload across SQLite overflow pages.
 * Supports both table B-Tree cells (`isIndex = false`) and index B-Tree cells (`isIndex = true`).
 */
export function readOverflowPayload(
  bytes: Uint8Array,
  view: DataView,
  header: SqliteHeader,
  payloadOffset: number,
  payloadSize: number,
  isIndex = false,
): Uint8Array {
  const U = header.usablePageSize;
  const X = isIndex ? Math.floor(((U - 12) * 64) / 255) - 23 : U - 35;
  const M = Math.floor(((U - 12) * 32) / 255) - 23;
  const K = M + ((payloadSize - M) % (U - 4));
  const localSize = K <= X ? K : M;

  const full = new Uint8Array(payloadSize);
  full.set(bytes.subarray(payloadOffset, payloadOffset + localSize), 0);

  let overflowPage = view.getUint32(payloadOffset + localSize, false);
  let written = localSize;

  while (overflowPage !== 0 && written < payloadSize) {
    const pageStart = (overflowPage - 1) * header.pageSize;
    const nextOverflow = view.getUint32(pageStart, false);
    const chunkSize = Math.min(U - 4, payloadSize - written);
    full.set(bytes.subarray(pageStart + 4, pageStart + 4 + chunkSize), written);
    written += chunkSize;
    overflowPage = nextOverflow;
  }

  return full;
}
