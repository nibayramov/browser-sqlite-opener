import type { CellValue } from '../core/types';
import { compareSqliteStorageOrder as compareIndexKey } from '../core/values';
import { readOverflowPayload } from './overflow';
import {
  decodeRecordAt,
  decodeSingleField,
  serialTypeByteLen,
} from './recordCodec';
import type { SqliteHeader } from './types';
import { lastVarintLen, readVarintFast } from './varint';

function readIndexOverflowPayload(
  bytes: Uint8Array,
  view: DataView,
  header: SqliteHeader,
  payloadOffset: number,
  payloadSize: number,
): Uint8Array {
  return readOverflowPayload(
    bytes,
    view,
    header,
    payloadOffset,
    payloadSize,
    true,
  );
}

/**
 * O(log N + M) Secondary Index B-Tree lookup (interior 0x02 / leaf 0x0a pages):
 * Finds all table rowids whose leading indexed column equals `targetKey`.
 * Returns `null` if matches exceed `maxRowids` (caller should fall back to table scan)
 * or if the index structure is unsupported.
 */
export function findRowidsByIndexKey(
  bytes: Uint8Array,
  header: SqliteHeader,
  indexRootPage: number,
  targetKey: CellValue,
  maxRowids = 5000,
): number[] | null {
  if (indexRootPage < 1 || targetKey === null) return null;

  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const encoding = header.textEncoding;
  const maxLocalIndex =
    Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRowids: number[] = [];
  const visited = new Set<number>();
  let aborted = false;

  function readCellKey(payloadStart: number, payloadSize: number): CellValue {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      const hdrPos = payloadStart + lastVarintLen;
      const st0 = readVarintFast(bytes, hdrPos);
      return decodeSingleField(
        bytes,
        view,
        st0,
        payloadStart + headerSize,
        encoding,
      );
    }
    const full = readIndexOverflowPayload(
      bytes,
      view,
      header,
      payloadStart,
      payloadSize,
    );
    const fullView = new DataView(
      full.buffer,
      full.byteOffset,
      full.byteLength,
    );
    const headerSize = readVarintFast(full, 0);
    const st0 = readVarintFast(full, lastVarintLen);
    return decodeSingleField(full, fullView, st0, headerSize, encoding);
  }

  function readCellRowid(
    payloadStart: number,
    payloadSize: number,
  ): number | null {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      let hdrPos = payloadStart + lastVarintLen;
      const headerEnd = payloadStart + headerSize;
      let lastSt = 0;
      while (hdrPos < headerEnd) {
        lastSt = readVarintFast(bytes, hdrPos);
        hdrPos += lastVarintLen;
      }
      const lastLen = serialTypeByteLen(lastSt);
      const rowidVal = decodeSingleField(
        bytes,
        view,
        lastSt,
        payloadStart + payloadSize - lastLen,
        encoding,
      );
      return typeof rowidVal === 'number' ? rowidVal : null;
    }
    const full = readIndexOverflowPayload(
      bytes,
      view,
      header,
      payloadStart,
      payloadSize,
    );
    const fullView = new DataView(
      full.buffer,
      full.byteOffset,
      full.byteLength,
    );
    const vals = decodeRecordAt(full, fullView, 0, encoding);
    const last = vals[vals.length - 1];
    return typeof last === 'number' ? last : null;
  }

  function searchPage(pageNum: number) {
    if (aborted || pageNum < 1 || visited.has(pageNum)) return;
    visited.add(pageNum);

    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0a) {
      // Leaf index page: binary search for first cell >= targetKey
      const ptrStart = pageHeaderStart + 8;
      let lo = 0;
      let hi = cellCount - 1;
      let firstIdx = cellCount;

      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const ptrOff = ptrStart + (mid << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const key = readCellKey(pos, payloadSize);
        if (compareIndexKey(key, targetKey) >= 0) {
          firstIdx = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }

      for (let i = firstIdx; i < cellCount; i++) {
        const ptrOff = ptrStart + (i << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const key = readCellKey(pos, payloadSize);
        if (compareIndexKey(key, targetKey) !== 0) break;
        const rid = readCellRowid(pos, payloadSize);
        if (rid === null) {
          aborted = true;
          return;
        }
        outRowids.push(rid);
        if (outRowids.length > maxRowids) {
          aborted = true;
          return;
        }
      }
    } else if (pageType === 0x02) {
      // Interior index page: binary search for first cell >= targetKey
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const ptrStart = pageHeaderStart + 12;

      let lo = 0;
      let hi = cellCount - 1;
      let firstIdx = cellCount;

      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const ptrOff = ptrStart + (mid << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        let pos = cellPos + 4;
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const key = readCellKey(pos, payloadSize);
        if (compareIndexKey(key, targetKey) >= 0) {
          firstIdx = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }

      // Visit the child to the left of firstIdx (or rightMostChild if all keys < targetKey)
      if (firstIdx < cellCount) {
        const ptrOff = ptrStart + (firstIdx << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChild =
          ((bytes[cellPos] << 24) |
            (bytes[cellPos + 1] << 16) |
            (bytes[cellPos + 2] << 8) |
            bytes[cellPos + 3]) >>>
          0;
        searchPage(leftChild);
      } else {
        searchPage(rightMostChild);
      }

      // Scan matching interior cells and visit their right-hand subtrees
      for (let i = firstIdx; i < cellCount; i++) {
        if (aborted) return;
        const ptrOff = ptrStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        let pos = cellPos + 4;
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const key = readCellKey(pos, payloadSize);
        if (compareIndexKey(key, targetKey) !== 0) break;

        const rid = readCellRowid(pos, payloadSize);
        if (rid === null) {
          aborted = true;
          return;
        }
        outRowids.push(rid);
        if (outRowids.length > maxRowids) {
          aborted = true;
          return;
        }

        if (i + 1 < cellCount) {
          const nextPtrOff = ptrStart + ((i + 1) << 1);
          const nextCellPos =
            pageStart + ((bytes[nextPtrOff] << 8) | bytes[nextPtrOff + 1]);
          const rightChild =
            ((bytes[nextCellPos] << 24) |
              (bytes[nextCellPos + 1] << 16) |
              (bytes[nextCellPos + 2] << 8) |
              bytes[nextCellPos + 3]) >>>
            0;
          searchPage(rightChild);
        } else {
          searchPage(rightMostChild);
        }
      }
    } else {
      aborted = true;
    }
  }

  searchPage(indexRootPage);
  return aborted ? null : outRowids;
}

/**
 * O(log N + M) Secondary Index B-Tree range lookup (interior 0x02 / leaf 0x0a pages):
 * Finds all table rowids whose leading indexed column satisfies the given lower/upper bounds.
 * Returns `null` if matches exceed `maxRowids` or if the index structure is unsupported.
 */
export function findRowidsByIndexRange(
  bytes: Uint8Array,
  header: SqliteHeader,
  indexRootPage: number,
  minKey: CellValue | null,
  minInclusive: boolean,
  maxKey: CellValue | null,
  maxInclusive: boolean,
  maxRowids = 5000,
): number[] | null {
  if (indexRootPage < 1) return null;
  if (minKey === null && maxKey === null) return null;
  if (minKey !== null && maxKey !== null) {
    const c = compareIndexKey(minKey, maxKey);
    if (c > 0 || (c === 0 && (!minInclusive || !maxInclusive))) return [];
  }

  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const encoding = header.textEncoding;
  const maxLocalIndex =
    Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRowids: number[] = [];
  const visited = new Set<number>();
  let aborted = false;

  function meetsMin(key: CellValue): boolean {
    if (minKey === null) return key !== null;
    const c = compareIndexKey(key, minKey);
    return minInclusive ? c >= 0 : c > 0;
  }

  function meetsMax(key: CellValue): boolean {
    if (maxKey === null) return true;
    const c = compareIndexKey(key, maxKey);
    return maxInclusive ? c <= 0 : c < 0;
  }

  function readCellKey(payloadStart: number, payloadSize: number): CellValue {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      const hdrPos = payloadStart + lastVarintLen;
      const st0 = readVarintFast(bytes, hdrPos);
      return decodeSingleField(
        bytes,
        view,
        st0,
        payloadStart + headerSize,
        encoding,
      );
    }
    const full = readIndexOverflowPayload(
      bytes,
      view,
      header,
      payloadStart,
      payloadSize,
    );
    const fullView = new DataView(
      full.buffer,
      full.byteOffset,
      full.byteLength,
    );
    const headerSize = readVarintFast(full, 0);
    const st0 = readVarintFast(full, lastVarintLen);
    return decodeSingleField(full, fullView, st0, headerSize, encoding);
  }

  function readCellRowid(
    payloadStart: number,
    payloadSize: number,
  ): number | null {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      let hdrPos = payloadStart + lastVarintLen;
      const headerEnd = payloadStart + headerSize;
      let lastSt = 0;
      while (hdrPos < headerEnd) {
        lastSt = readVarintFast(bytes, hdrPos);
        hdrPos += lastVarintLen;
      }
      const lastLen = serialTypeByteLen(lastSt);
      const rowidVal = decodeSingleField(
        bytes,
        view,
        lastSt,
        payloadStart + payloadSize - lastLen,
        encoding,
      );
      return typeof rowidVal === 'number' ? rowidVal : null;
    }
    const full = readIndexOverflowPayload(
      bytes,
      view,
      header,
      payloadStart,
      payloadSize,
    );
    const fullView = new DataView(
      full.buffer,
      full.byteOffset,
      full.byteLength,
    );
    const vals = decodeRecordAt(full, fullView, 0, encoding);
    const last = vals[vals.length - 1];
    return typeof last === 'number' ? last : null;
  }

  function searchPage(pageNum: number) {
    if (aborted || pageNum < 1 || visited.has(pageNum)) return;
    visited.add(pageNum);

    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0a) {
      const ptrStart = pageHeaderStart + 8;
      let firstIdx = 0;
      if (cellCount > 0) {
        let lo = 0;
        let hi = cellCount - 1;
        firstIdx = cellCount;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const ptrOff = ptrStart + (mid << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          const key = readCellKey(pos, payloadSize);
          if (meetsMin(key)) {
            firstIdx = mid;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
      }

      for (let i = firstIdx; i < cellCount; i++) {
        const ptrOff = ptrStart + (i << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const key = readCellKey(pos, payloadSize);
        if (!meetsMax(key)) break;
        const rid = readCellRowid(pos, payloadSize);
        if (rid === null) {
          aborted = true;
          return;
        }
        outRowids.push(rid);
        if (outRowids.length > maxRowids) {
          aborted = true;
          return;
        }
      }
    } else if (pageType === 0x02) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const ptrStart = pageHeaderStart + 12;

      let firstIdx = 0;
      if (cellCount > 0) {
        let lo = 0;
        let hi = cellCount - 1;
        firstIdx = cellCount;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const ptrOff = ptrStart + (mid << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          let pos = cellPos + 4;
          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          const key = readCellKey(pos, payloadSize);
          if (meetsMin(key)) {
            firstIdx = mid;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
      }

      let stoppedEarly = false;
      for (let i = firstIdx; i < cellCount; i++) {
        if (aborted) return;
        const ptrOff = ptrStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChild =
          ((bytes[cellPos] << 24) |
            (bytes[cellPos + 1] << 16) |
            (bytes[cellPos + 2] << 8) |
            bytes[cellPos + 3]) >>>
          0;
        let pos = cellPos + 4;
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const key = readCellKey(pos, payloadSize);

        searchPage(leftChild);
        if (aborted) return;

        if (!meetsMax(key)) {
          stoppedEarly = true;
          break;
        }
        const rid = readCellRowid(pos, payloadSize);
        if (rid === null) {
          aborted = true;
          return;
        }
        outRowids.push(rid);
        if (outRowids.length > maxRowids) {
          aborted = true;
          return;
        }
      }

      if (!aborted && !stoppedEarly) {
        searchPage(rightMostChild);
      }
    } else {
      aborted = true;
    }
  }

  searchPage(indexRootPage);
  return aborted ? null : outRowids;
}

/**
 * O(log N) Secondary Index B-Tree MIN/MAX non-NULL key lookup (interior 0x02 / leaf 0x0a pages).
 * Returns `null` if the index is empty or all keys are NULL, or `undefined` on unsupported structure.
 */
export function findIndexKeyExtreme(
  bytes: Uint8Array,
  header: SqliteHeader,
  indexRootPage: number,
  isMax: boolean,
): CellValue | undefined {
  if (indexRootPage < 1) return undefined;
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const encoding = header.textEncoding;
  const maxLocalIndex =
    Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visited = new Set<number>();

  function readCellKey(payloadStart: number, payloadSize: number): CellValue {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      const hdrPos = payloadStart + lastVarintLen;
      const st0 = readVarintFast(bytes, hdrPos);
      return decodeSingleField(
        bytes,
        view,
        st0,
        payloadStart + headerSize,
        encoding,
      );
    }
    const full = readIndexOverflowPayload(
      bytes,
      view,
      header,
      payloadStart,
      payloadSize,
    );
    const fullView = new DataView(
      full.buffer,
      full.byteOffset,
      full.byteLength,
    );
    const headerSize = readVarintFast(full, 0);
    const st0 = readVarintFast(full, lastVarintLen);
    return decodeSingleField(full, fullView, st0, headerSize, encoding);
  }

  function traverseMax(pageNum: number): CellValue | undefined {
    if (pageNum < 1 || visited.has(pageNum)) return undefined;
    visited.add(pageNum);
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return undefined;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x02) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const r = traverseMax(rightMostChild);
      if (r !== null) return r;
      const ptrStart = pageHeaderStart + 12;
      if (cellCount > 0) {
        const ptrOff = ptrStart + ((cellCount - 1) << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        let pos = cellPos + 4;
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        return readCellKey(pos, payloadSize);
      }
      return null;
    } else if (pageType === 0x0a) {
      if (cellCount === 0) return null;
      const ptrStart = pageHeaderStart + 8;
      const ptrOff = ptrStart + ((cellCount - 1) << 1);
      let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
      const payloadSize = readVarintFast(bytes, pos);
      pos += lastVarintLen;
      return readCellKey(pos, payloadSize);
    }
    return undefined;
  }

  function traverseMinNonNull(pageNum: number): CellValue | undefined {
    if (pageNum < 1 || visited.has(pageNum)) return undefined;
    visited.add(pageNum);
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return undefined;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0a) {
      const ptrStart = pageHeaderStart + 8;
      // Binary search for first cell whose key !== null (NULLs sort first in SQLite)
      let lo = 0;
      let hi = cellCount - 1;
      let firstNonNull = -1;
      let firstKey: CellValue = null;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const ptrOff = ptrStart + (mid << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const k = readCellKey(pos, payloadSize);
        if (k !== null) {
          firstNonNull = mid;
          firstKey = k;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      return firstNonNull >= 0 ? firstKey : null;
    } else if (pageType === 0x02) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const ptrStart = pageHeaderStart + 12;

      // Binary search for first interior separator whose key !== null
      let lo = 0;
      let hi = cellCount - 1;
      let firstIdx = cellCount;
      let sepKey: CellValue = null;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const ptrOff = ptrStart + (mid << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        let pos = cellPos + 4;
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const k = readCellKey(pos, payloadSize);
        if (k !== null) {
          firstIdx = mid;
          sepKey = k;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }

      if (firstIdx < cellCount) {
        const ptrOff = ptrStart + (firstIdx << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChild =
          ((bytes[cellPos] << 24) |
            (bytes[cellPos + 1] << 16) |
            (bytes[cellPos + 2] << 8) |
            bytes[cellPos + 3]) >>>
          0;
        const leftMin = traverseMinNonNull(leftChild);
        if (leftMin === undefined) return undefined;
        return leftMin !== null ? leftMin : sepKey;
      }
      return traverseMinNonNull(rightMostChild);
    }
    return undefined;
  }

  return isMax ? traverseMax(indexRootPage) : traverseMinNonNull(indexRootPage);
}

/**
 * O(log N + K) Secondary Index B-Tree ordered slice reader (interior 0x02 / leaf 0x0a pages):
 * Traverses the index in ascending (`!desc`) or descending (`desc`) key order,
 * skipping `offset` entries and collecting `limit` table rowids.
 * Returns `null` if the index structure is unsupported.
 */
export function readIndexBTreeSlice(
  bytes: Uint8Array,
  header: SqliteHeader,
  indexRootPage: number,
  desc: boolean,
  offset: number,
  limit: number,
): number[] | null {
  if (indexRootPage < 1 || limit <= 0) return [];
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const encoding = header.textEncoding;
  const maxLocalIndex =
    Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRowids: number[] = [];
  const visited = new Set<number>();
  let skipped = 0;
  let aborted = false;

  function readCellRowid(
    payloadStart: number,
    payloadSize: number,
  ): number | null {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      let hdrPos = payloadStart + lastVarintLen;
      const headerEnd = payloadStart + headerSize;
      let lastSt = 0;
      while (hdrPos < headerEnd) {
        lastSt = readVarintFast(bytes, hdrPos);
        hdrPos += lastVarintLen;
      }
      const lastLen = serialTypeByteLen(lastSt);
      const rowidVal = decodeSingleField(
        bytes,
        view,
        lastSt,
        payloadStart + payloadSize - lastLen,
        encoding,
      );
      return typeof rowidVal === 'number' ? rowidVal : null;
    }
    const full = readIndexOverflowPayload(
      bytes,
      view,
      header,
      payloadStart,
      payloadSize,
    );
    const fullView = new DataView(
      full.buffer,
      full.byteOffset,
      full.byteLength,
    );
    const vals = decodeRecordAt(full, fullView, 0, encoding);
    const last = vals[vals.length - 1];
    return typeof last === 'number' ? last : null;
  }

  function emitCell(payloadStart: number, payloadSize: number) {
    if (skipped < offset) {
      skipped++;
      return;
    }
    const rid = readCellRowid(payloadStart, payloadSize);
    if (rid === null) {
      aborted = true;
      return;
    }
    outRowids.push(rid);
  }

  function traverse(pageNum: number) {
    if (
      aborted ||
      outRowids.length >= limit ||
      pageNum < 1 ||
      visited.has(pageNum)
    )
      return;
    visited.add(pageNum);

    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0a) {
      if (skipped + cellCount <= offset) {
        skipped += cellCount;
        return;
      }
      const ptrStart = pageHeaderStart + 8;
      if (!desc) {
        let startIdx = 0;
        if (skipped < offset) {
          startIdx = offset - skipped;
          skipped = offset;
        }
        for (
          let i = startIdx;
          i < cellCount && outRowids.length < limit && !aborted;
          i++
        ) {
          const ptrOff = ptrStart + (i << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          emitCell(pos, payloadSize);
        }
      } else {
        let startIdx = cellCount - 1;
        if (skipped < offset) {
          startIdx -= offset - skipped;
          skipped = offset;
        }
        for (
          let i = startIdx;
          i >= 0 && outRowids.length < limit && !aborted;
          i--
        ) {
          const ptrOff = ptrStart + (i << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          emitCell(pos, payloadSize);
        }
      }
    } else if (pageType === 0x02) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const ptrStart = pageHeaderStart + 12;

      if (!desc) {
        for (
          let i = 0;
          i < cellCount && outRowids.length < limit && !aborted;
          i++
        ) {
          const ptrOff = ptrStart + (i << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const leftChild =
            ((bytes[cellPos] << 24) |
              (bytes[cellPos + 1] << 16) |
              (bytes[cellPos + 2] << 8) |
              bytes[cellPos + 3]) >>>
            0;
          traverse(leftChild);
          if (aborted || outRowids.length >= limit) return;
          let pos = cellPos + 4;
          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          emitCell(pos, payloadSize);
        }
        if (!aborted && outRowids.length < limit) {
          traverse(rightMostChild);
        }
      } else {
        traverse(rightMostChild);
        for (
          let i = cellCount - 1;
          i >= 0 && outRowids.length < limit && !aborted;
          i--
        ) {
          const ptrOff = ptrStart + (i << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          let pos = cellPos + 4;
          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          emitCell(pos, payloadSize);
          if (aborted || outRowids.length >= limit) return;
          const leftChild =
            ((bytes[cellPos] << 24) |
              (bytes[cellPos + 1] << 16) |
              (bytes[cellPos + 2] << 8) |
              bytes[cellPos + 3]) >>>
            0;
          traverse(leftChild);
        }
      }
    } else {
      aborted = true;
    }
  }

  traverse(indexRootPage);
  return aborted ? null : outRowids;
}
