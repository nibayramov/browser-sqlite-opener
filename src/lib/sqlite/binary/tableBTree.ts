import type { CellValue, SchemaObjectType } from '../core/types';
import { readOverflowPayload } from './overflow';
import { decodeRecordAt } from './recordCodec';
import type { BTreeRow, MasterRow, SqliteHeader } from './types';
import { lastVarintLen, readVarintFast } from './varint';

/**
 * Traverses a Table B-Tree (interior 0x05 and leaf 0x0d pages) starting at `rootPage` (1-indexed).
 */
export function readTableBTree(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
): BTreeRow[] {
  const rows: BTreeRow[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visited = new Set<number>();
  const maxLocal = header.usablePageSize - 35;

  function visitPage(pageNum: number) {
    if (pageNum < 1 || visited.has(pageNum)) return;
    visited.add(pageNum);

    const pageStart = (pageNum - 1) * header.pageSize;
    if (pageStart >= bytes.byteLength) return;

    const headerOffset = pageNum === 1 ? 100 : 0;
    const pageHeaderStart = pageStart + headerOffset;
    const pageType = view.getUint8(pageHeaderStart);
    const cellCount = view.getUint16(pageHeaderStart + 3, false);

    if (pageType === 0x0d) {
      const cellPointerArrayStart = pageHeaderStart + 8;
      for (let i = 0; i < cellCount; i++) {
        const cellRelOffset = view.getUint16(
          cellPointerArrayStart + i * 2,
          false,
        );
        let pos = pageStart + cellRelOffset;

        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const rowid = readVarintFast(bytes, pos);
        pos += lastVarintLen;

        if (payloadSize <= maxLocal) {
          rows.push({
            rowid,
            values: decodeRecordAt(bytes, view, pos, header.textEncoding),
          });
        } else {
          const full = readOverflowPayload(
            bytes,
            view,
            header,
            pos,
            payloadSize,
          );
          const fullView = new DataView(
            full.buffer,
            full.byteOffset,
            full.byteLength,
          );
          rows.push({
            rowid,
            values: decodeRecordAt(full, fullView, 0, header.textEncoding),
          });
        }
      }
    } else if (pageType === 0x05) {
      const rightMostChild = view.getUint32(pageHeaderStart + 8, false);
      const cellPointerArrayStart = pageHeaderStart + 12;

      for (let i = 0; i < cellCount; i++) {
        const cellRelOffset = view.getUint16(
          cellPointerArrayStart + i * 2,
          false,
        );
        const cellPos = pageStart + cellRelOffset;
        const leftChildPage = view.getUint32(cellPos, false);
        visitPage(leftChildPage);
      }

      visitPage(rightMostChild);
    }
  }

  visitPage(rootPage);
  return rows;
}

/**
 * O(log N) Table B-Tree point lookup by exact non-negative integer rowid using binary search
 * on interior (0x05) and leaf (0x0d) pages. Returns null if the rowid does not exist.
 */
export function findRowByRowid(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetRowid: number,
  targetColCount: number,
  rowidAliasIdx: number,
  colMask?: Uint8Array,
  maxNeededCol?: number,
): CellValue[] | null {
  if (rootPage < 1 || targetRowid < 0 || !Number.isSafeInteger(targetRowid))
    return null;

  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const maxLocal = header.usablePageSize - 35;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pageNum = rootPage;

  for (let depth = 0; depth < 64; depth++) {
    if (pageNum < 1) return null;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return null;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const cellPointerArrayStart = pageHeaderStart + 12;
      let lo = 0;
      let hi = cellCount - 1;
      let chosenPage = 0;

      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const ptrOff = cellPointerArrayStart + (mid << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const key = readVarintFast(bytes, cellPos + 4);
        if (targetRowid <= key) {
          chosenPage =
            ((bytes[cellPos] << 24) |
              (bytes[cellPos + 1] << 16) |
              (bytes[cellPos + 2] << 8) |
              bytes[cellPos + 3]) >>>
            0;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }

      if (chosenPage !== 0) {
        pageNum = chosenPage;
      } else {
        const rmOff = pageHeaderStart + 8;
        pageNum =
          ((bytes[rmOff] << 24) |
            (bytes[rmOff + 1] << 16) |
            (bytes[rmOff + 2] << 8) |
            bytes[rmOff + 3]) >>>
          0;
      }
    } else if (pageType === 0x0d) {
      const cellPointerArrayStart = pageHeaderStart + 8;
      let lo = 0;
      let hi = cellCount - 1;

      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const ptrOff = cellPointerArrayStart + (mid << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);

        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const rowid = readVarintFast(bytes, pos);
        pos += lastVarintLen;

        if (rowid === targetRowid) {
          if (payloadSize <= maxLocal) {
            return decodeRecordAt(
              bytes,
              view,
              pos,
              header.textEncoding,
              targetColCount,
              rowidAliasIdx,
              rowid,
              colMask,
              maxNeededCol,
            );
          }
          const full = readOverflowPayload(
            bytes,
            view,
            header,
            pos,
            payloadSize,
          );
          const fullView = new DataView(
            full.buffer,
            full.byteOffset,
            full.byteLength,
          );
          return decodeRecordAt(
            full,
            fullView,
            0,
            header.textEncoding,
            targetColCount,
            rowidAliasIdx,
            rowid,
            colMask,
            maxNeededCol,
          );
        }

        if (rowid < targetRowid) {
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return null;
    } else {
      return null;
    }
  }

  return null;
}

/**
 * O(log N + K) batch Table B-Tree point lookup for a sorted ascending list of non-negative
 * integer rowids. Performs a single pruned in-order B-tree walk (touching each needed interior
 * and leaf page once and allocating a single DataView) instead of K root-to-leaf descents.
 */
export function findRowsByRowids(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  sortedRowids: number[],
  targetColCount: number,
  rowidAliasIdx: number,
  colMask?: Uint8Array,
  maxNeededCol?: number,
): CellValue[][] {
  const len = sortedRowids.length;
  if (rootPage < 1 || len === 0) return [];
  if (len === 1) {
    const r = findRowByRowid(
      bytes,
      header,
      rootPage,
      sortedRowids[0],
      targetColCount,
      rowidAliasIdx,
      colMask,
      maxNeededCol,
    );
    return r !== null ? [r] : [];
  }

  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const maxLocal = header.usablePageSize - 35;
  const encoding = header.textEncoding;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRows: CellValue[][] = [];
  let cursor = 0;
  while (
    cursor < len &&
    (sortedRowids[cursor] < 0 || !Number.isSafeInteger(sortedRowids[cursor]))
  ) {
    cursor++;
  }

  function visit(pageNum: number, depth: number): void {
    if (cursor >= len || pageNum < 1 || depth >= 64) return;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const ptrStart = pageHeaderStart + 12;
      let startCell = 0;

      while (cursor < len) {
        const target = sortedRowids[cursor];
        let lo = startCell;
        let hi = cellCount - 1;
        let foundIdx = -1;
        let foundKey = 0;

        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const ptrOff = ptrStart + (mid << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const key = readVarintFast(bytes, cellPos + 4);
          if (target <= key) {
            foundIdx = mid;
            foundKey = key;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }

        if (foundIdx !== -1) {
          const ptrOff = ptrStart + (foundIdx << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const leftChild =
            ((bytes[cellPos] << 24) |
              (bytes[cellPos + 1] << 16) |
              (bytes[cellPos + 2] << 8) |
              bytes[cellPos + 3]) >>>
            0;
          visit(leftChild, depth + 1);
          while (cursor < len && sortedRowids[cursor] <= foundKey) {
            cursor++;
          }
          startCell = foundIdx + 1;
        } else {
          const rmOff = pageHeaderStart + 8;
          const rightMostChild =
            ((bytes[rmOff] << 24) |
              (bytes[rmOff + 1] << 16) |
              (bytes[rmOff + 2] << 8) |
              bytes[rmOff + 3]) >>>
            0;
          visit(rightMostChild, depth + 1);
          break;
        }
      }
    } else if (pageType === 0x0d) {
      if (cellCount === 0) return;
      const ptrStart = pageHeaderStart + 8;
      const firstTarget = sortedRowids[cursor];

      let lo = 0;
      let hi = cellCount - 1;
      let firstIdx = cellCount;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const ptrOff = ptrStart + (mid << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const rowid = readVarintFast(bytes, pos);
        if (rowid >= firstTarget) {
          firstIdx = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }

      for (let i = firstIdx; i < cellCount && cursor < len; i++) {
        const ptrOff = ptrStart + (i << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const rowid = readVarintFast(bytes, pos);
        pos += lastVarintLen;

        while (cursor < len && sortedRowids[cursor] < rowid) {
          cursor++;
        }
        if (cursor >= len) break;

        if (sortedRowids[cursor] === rowid) {
          if (payloadSize <= maxLocal) {
            outRows.push(
              decodeRecordAt(
                bytes,
                view,
                pos,
                encoding,
                targetColCount,
                rowidAliasIdx,
                rowid,
                colMask,
                maxNeededCol,
              ),
            );
          } else {
            const full = readOverflowPayload(
              bytes,
              view,
              header,
              pos,
              payloadSize,
            );
            const fullView = new DataView(
              full.buffer,
              full.byteOffset,
              full.byteLength,
            );
            outRows.push(
              decodeRecordAt(
                full,
                fullView,
                0,
                encoding,
                targetColCount,
                rowidAliasIdx,
                rowid,
                colMask,
                maxNeededCol,
              ),
            );
          }
          while (cursor < len && sortedRowids[cursor] === rowid) {
            cursor++;
          }
        }
      }
    }
  }

  visit(rootPage, 0);
  return outRows;
}

/**
 * Counts total rows in a Table B-Tree by summing leaf page cellCounts without decoding payloads.
 */
export function countTableBTreeRows(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
): number {
  let count = 0;
  const visitedInterior = new Set<number>();
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;

  function visitPage(pageNum: number) {
    if (pageNum < 1) return;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0d) {
      count += cellCount;
    } else if (pageType === 0x05) {
      if (visitedInterior.has(pageNum)) return;
      visitedInterior.add(pageNum);
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const cellPointerArrayStart = pageHeaderStart + 12;
      for (let i = 0; i < cellCount; i++) {
        const ptrOff = cellPointerArrayStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChildPage =
          ((bytes[cellPos] << 24) |
            (bytes[cellPos + 1] << 16) |
            (bytes[cellPos + 2] << 8) |
            bytes[cellPos + 3]) >>>
          0;
        visitPage(leftChildPage);
      }
      visitPage(rightMostChild);
    }
  }

  visitPage(rootPage);
  return count;
}

/**
 * Reads only a [offset, offset + limit) slice of rows from a Table B-Tree,
 * skipping entire leaf pages before `offset` and stopping once `limit` rows are collected.
 */
export function readTableBTreeSlice(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  offset: number,
  limit: number,
  countTotal = true,
): { rows: BTreeRow[]; totalRows: number } {
  const rows: BTreeRow[] = [];
  let seen = 0;
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visitedInterior = new Set<number>();
  const maxLocal = header.usablePageSize - 35;
  const targetEnd = offset + limit;
  const stopEarly = !countTotal;

  function visitPage(pageNum: number) {
    if (stopEarly && seen >= targetEnd) return;
    if (pageNum < 1) return;

    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0d) {
      const pageEnd = seen + cellCount;
      if (pageEnd > offset && seen < targetEnd) {
        const startIdx = offset > seen ? offset - seen : 0;
        const endIdx = Math.min(targetEnd - seen, cellCount);
        const cellPointerArrayStart = pageHeaderStart + 8;

        for (let i = startIdx; i < endIdx; i++) {
          const ptrOff = cellPointerArrayStart + (i << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);

          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          const rowid = readVarintFast(bytes, pos);
          pos += lastVarintLen;

          if (payloadSize <= maxLocal) {
            rows.push({
              rowid,
              values: decodeRecordAt(bytes, view, pos, header.textEncoding),
            });
          } else {
            const full = readOverflowPayload(
              bytes,
              view,
              header,
              pos,
              payloadSize,
            );
            const fullView = new DataView(
              full.buffer,
              full.byteOffset,
              full.byteLength,
            );
            rows.push({
              rowid,
              values: decodeRecordAt(full, fullView, 0, header.textEncoding),
            });
          }
        }
      }
      seen = pageEnd;
    } else if (pageType === 0x05) {
      if (visitedInterior.has(pageNum)) return;
      visitedInterior.add(pageNum);
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const cellPointerArrayStart = pageHeaderStart + 12;
      for (let i = 0; i < cellCount; i++) {
        if (stopEarly && seen >= targetEnd) return;
        const ptrOff = cellPointerArrayStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChildPage =
          ((bytes[cellPos] << 24) |
            (bytes[cellPos + 1] << 16) |
            (bytes[cellPos + 2] << 8) |
            bytes[cellPos + 3]) >>>
          0;
        visitPage(leftChildPage);
      }
      if (!stopEarly || seen < targetEnd) {
        visitPage(rightMostChild);
      }
    }
  }

  visitPage(rootPage);
  return { rows, totalRows: seen };
}

/**
 * Reads sqlite_master from page 1.
 */
export function readSqliteMaster(
  bytes: Uint8Array,
  header: SqliteHeader,
): MasterRow[] {
  const btreeRows = readTableBTree(bytes, header, 1);
  const masterRows: MasterRow[] = [];

  for (const row of btreeRows) {
    const [type, name, tblName, rootpage, sql] = row.values;
    if (typeof type !== 'string' || typeof name !== 'string') continue;
    masterRows.push({
      type: type as SchemaObjectType,
      name,
      tbl_name: typeof tblName === 'string' ? tblName : name,
      rootpage: typeof rootpage === 'number' ? rootpage : 0,
      sql: typeof sql === 'string' ? sql : null,
    });
  }

  return masterRows;
}

/**
 * O(log N + M) Table B-Tree rowid range scan (interior 0x05 / leaf 0x0d pages):
 * Returns all rows whose rowid is within [minRowid, maxRowid] (inclusive, either bound optional).
 * Returns `null` if matches exceed `maxRows` (caller should fall back to table scan).
 */
export function findRowsByRowidRange(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  minRowid: number | null,
  maxRowid: number | null,
  targetColCount: number,
  rowidAliasIdx: number,
  colMask?: Uint8Array,
  maxNeededCol?: number,
  maxRows = 10000,
): CellValue[][] | null {
  if (rootPage < 1) return null;
  if (minRowid !== null && maxRowid !== null && minRowid > maxRowid) return [];

  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const maxLocal = header.usablePageSize - 35;
  const encoding = header.textEncoding;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRows: CellValue[][] = [];
  const visited = new Set<number>();
  let aborted = false;
  let done = false;

  function traverse(pageNum: number) {
    if (aborted || done || pageNum < 1 || visited.has(pageNum)) return;
    visited.add(pageNum);

    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const ptrStart = pageHeaderStart + 12;

      let firstIdx = 0;
      if (minRowid !== null && cellCount > 0) {
        let lo = 0;
        let hi = cellCount - 1;
        firstIdx = cellCount;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const ptrOff = ptrStart + (mid << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const key = readVarintFast(bytes, cellPos + 4);
          if (key >= minRowid) {
            firstIdx = mid;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
      }

      for (let i = firstIdx; i < cellCount; i++) {
        if (aborted || done) return;
        const ptrOff = ptrStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChild =
          ((bytes[cellPos] << 24) |
            (bytes[cellPos + 1] << 16) |
            (bytes[cellPos + 2] << 8) |
            bytes[cellPos + 3]) >>>
          0;
        const key = readVarintFast(bytes, cellPos + 4);

        traverse(leftChild);
        if (aborted || done) return;
        if (maxRowid !== null && key >= maxRowid) {
          done = true;
          return;
        }
      }

      if (!aborted && !done) {
        traverse(rightMostChild);
      }
    } else if (pageType === 0x0d) {
      const ptrStart = pageHeaderStart + 8;
      let firstIdx = 0;
      if (minRowid !== null && cellCount > 0) {
        let lo = 0;
        let hi = cellCount - 1;
        firstIdx = cellCount;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const ptrOff = ptrStart + (mid << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          readVarintFast(bytes, pos);
          pos += lastVarintLen;
          const rowid = readVarintFast(bytes, pos);
          if (rowid >= minRowid) {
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
        const rowid = readVarintFast(bytes, pos);
        pos += lastVarintLen;

        if (maxRowid !== null && rowid > maxRowid) {
          done = true;
          return;
        }

        let row: CellValue[];
        if (payloadSize <= maxLocal) {
          row = decodeRecordAt(
            bytes,
            view,
            pos,
            encoding,
            targetColCount,
            rowidAliasIdx,
            rowid,
            colMask,
            maxNeededCol,
          );
        } else {
          const full = readOverflowPayload(
            bytes,
            view,
            header,
            pos,
            payloadSize,
          );
          const fullView = new DataView(
            full.buffer,
            full.byteOffset,
            full.byteLength,
          );
          row = decodeRecordAt(
            full,
            fullView,
            0,
            encoding,
            targetColCount,
            rowidAliasIdx,
            rowid,
            colMask,
            maxNeededCol,
          );
        }
        outRows.push(row);
        if (outRows.length > maxRows) {
          aborted = true;
          return;
        }
      }
    }
  }

  traverse(rootPage);
  return aborted ? null : outRows;
}

/**
 * O(log N) Table B-Tree MIN/MAX rowid lookup (interior 0x05 / leaf 0x0d pages).
 * Returns `null` if the table is empty, or `undefined` if traversal hits an unexpected structure.
 */
export function findTableRowidExtreme(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  isMax: boolean,
): number | null | undefined {
  if (rootPage < 1) return undefined;
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const visited = new Set<number>();

  function traverse(pageNum: number): number | null | undefined {
    if (pageNum < 1 || visited.has(pageNum)) return undefined;
    visited.add(pageNum);
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return undefined;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const ptrStart = pageHeaderStart + 12;

      if (isMax) {
        const res = traverse(rightMostChild);
        if (res !== null) return res;
        for (let i = cellCount - 1; i >= 0; i--) {
          const ptrOff = ptrStart + (i << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const leftChild =
            ((bytes[cellPos] << 24) |
              (bytes[cellPos + 1] << 16) |
              (bytes[cellPos + 2] << 8) |
              bytes[cellPos + 3]) >>>
            0;
          const r = traverse(leftChild);
          if (r !== null) return r;
        }
        return null;
      } else {
        for (let i = 0; i < cellCount; i++) {
          const ptrOff = ptrStart + (i << 1);
          const cellPos =
            pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
          const leftChild =
            ((bytes[cellPos] << 24) |
              (bytes[cellPos + 1] << 16) |
              (bytes[cellPos + 2] << 8) |
              bytes[cellPos + 3]) >>>
            0;
          const r = traverse(leftChild);
          if (r !== null) return r;
        }
        return traverse(rightMostChild);
      }
    } else if (pageType === 0x0d) {
      if (cellCount === 0) return null;
      const ptrStart = pageHeaderStart + 8;
      const targetIdx = isMax ? cellCount - 1 : 0;
      const ptrOff = ptrStart + (targetIdx << 1);
      let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
      readVarintFast(bytes, pos); // payloadSize
      pos += lastVarintLen;
      return readVarintFast(bytes, pos); // rowid
    }
    return undefined;
  }

  return traverse(rootPage);
}

/**
 * O(log N + K) Reverse Table B-Tree slice reader (interior 0x05 / leaf 0x0d pages):
 * Traverses right-to-left (descending rowid order), skipping `offset` rows and decoding
 * only `limit` rows.
 */
export function readTableBTreeSliceReverse(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  offset: number,
  limit: number,
): CellValue[][] {
  if (rootPage < 1 || limit <= 0) return [];
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const maxLocal = header.usablePageSize - 35;
  const encoding = header.textEncoding;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRows: CellValue[][] = [];
  const visited = new Set<number>();
  let skipped = 0;

  function traverse(pageNum: number) {
    if (outRows.length >= limit || pageNum < 1 || visited.has(pageNum)) return;
    visited.add(pageNum);

    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) |
          (bytes[rmOff + 1] << 16) |
          (bytes[rmOff + 2] << 8) |
          bytes[rmOff + 3]) >>>
        0;
      const ptrStart = pageHeaderStart + 12;

      traverse(rightMostChild);
      for (let i = cellCount - 1; i >= 0 && outRows.length < limit; i--) {
        const ptrOff = ptrStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChild =
          ((bytes[cellPos] << 24) |
            (bytes[cellPos + 1] << 16) |
            (bytes[cellPos + 2] << 8) |
            bytes[cellPos + 3]) >>>
          0;
        traverse(leftChild);
      }
    } else if (pageType === 0x0d) {
      if (skipped + cellCount <= offset) {
        skipped += cellCount;
        return;
      }
      const ptrStart = pageHeaderStart + 8;
      let startIdx = cellCount - 1;
      if (skipped < offset) {
        startIdx -= offset - skipped;
        skipped = offset;
      }
      for (let i = startIdx; i >= 0 && outRows.length < limit; i--) {
        const ptrOff = ptrStart + (i << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const rowid = readVarintFast(bytes, pos);
        pos += lastVarintLen;

        if (payloadSize <= maxLocal) {
          outRows.push(
            decodeRecordAt(
              bytes,
              view,
              pos,
              encoding,
              targetColCount,
              rowidAliasIdx,
              rowid,
            ),
          );
        } else {
          const full = readOverflowPayload(
            bytes,
            view,
            header,
            pos,
            payloadSize,
          );
          const fullView = new DataView(
            full.buffer,
            full.byteOffset,
            full.byteLength,
          );
          outRows.push(
            decodeRecordAt(
              full,
              fullView,
              0,
              encoding,
              targetColCount,
              rowidAliasIdx,
              rowid,
            ),
          );
        }
      }
    }
  }

  traverse(rootPage);
  return outRows;
}
