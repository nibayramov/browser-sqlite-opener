import { TopKRowidHeap } from '../core/topKHeap';
import type { CellValue } from '../core/types';
import { UTF8_DECODER } from '../core/values';
import { readOverflowPayload } from './overflow';
import {
  decodeInt64Cell,
  decodeRecordAt,
  decodeRecordAtFiltered,
  decodeSingleField,
  decodeTextSlice,
  ensureSerialTypesScratch,
  serialTypesScratch,
} from './recordCodec';
import { countTableBTreeRows, findRowByRowid } from './tableBTree';
import type { SqliteHeader } from './types';
import { lastVarintLen, readSignedIntBE, readVarintFast } from './varint';

/**
 * Fast direct Table B-Tree reader: decodes directly into CellValue[][] with zero
 * intermediate BTreeRow wrappers, zero per-row DataView allocations, and zero subarray
 * allocations for non-overflow cells.
 */
export interface RowidTracker {
  contiguous: boolean;
  rowids: number[] | null;
}

export function readTableRowsDirect(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  colMask?: Uint8Array,
  maxNeededCol?: number,
  rowidTracker?: RowidTracker,
): CellValue[][] {
  const hasMask = colMask !== undefined && maxNeededCol !== undefined;
  if (hasMask && maxNeededCol < 0) {
    const total = countTableBTreeRows(bytes, header, rootPage);
    return new Array<CellValue[]>(total).fill([]);
  }

  const rows: CellValue[][] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visitedInterior = new Set<number>();
  const maxLocal = header.usablePageSize - 35;
  const pageSize = header.pageSize;
  const encoding = header.textEncoding;
  const isUtf8 = encoding === 'UTF-8';
  const byteLen = bytes.byteLength;
  let stBuf = serialTypesScratch;
  const maskedOutLen = hasMask ? maxNeededCol + 1 : 0;
  const maskRowidNeeded =
    hasMask &&
    rowidAliasIdx >= 0 &&
    rowidAliasIdx < maskedOutLen &&
    colMask[rowidAliasIdx] === 1;

  function visitPage(pageNum: number) {
    if (pageNum < 1) return;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0d) {
      const cellPointerArrayStart = pageHeaderStart + 8;
      if (colMask !== undefined && maxNeededCol !== undefined) {
        const mask = colMask;
        const stopCol = maxNeededCol;
        for (let i = 0; i < cellCount; i++) {
          const ptrOff = cellPointerArrayStart + (i << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);

          let payloadSize = bytes[pos];
          if (payloadSize < 0x80) {
            pos++;
          } else {
            payloadSize = readVarintFast(bytes, pos);
            pos += lastVarintLen;
          }

          let rowid = bytes[pos];
          if (rowid < 0x80) {
            pos++;
          } else {
            const b1 = bytes[pos + 1];
            if (b1 < 0x80) {
              rowid = ((rowid & 0x7f) << 7) | b1;
              pos += 2;
            } else {
              rowid = readVarintFast(bytes, pos);
              pos += lastVarintLen;
            }
          }

          if (payloadSize <= maxLocal) {
            let headerSize = bytes[pos];
            let hdrPos: number;
            if (headerSize < 0x80) {
              hdrPos = pos + 1;
            } else {
              headerSize = readVarintFast(bytes, pos);
              hdrPos = pos + lastVarintLen;
            }
            const headerEnd = pos + headerSize;

            let stCount = 0;
            while (hdrPos < headerEnd && stCount <= stopCol) {
              if (stCount >= stBuf.length) {
                stBuf = ensureSerialTypesScratch(stCount);
              }
              const sb = bytes[hdrPos];
              if (sb < 0x80) {
                stBuf[stCount++] = sb;
                hdrPos++;
              } else {
                stBuf[stCount++] = readVarintFast(bytes, hdrPos);
                hdrPos += lastVarintLen;
              }
            }

            const values = new Array<CellValue>(maskedOutLen);
            let bodyPos = headerEnd;
            const decodeCount = Math.min(stCount, maskedOutLen);

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (mask[c] === 0) {
                if (st <= 4) bodyPos += st;
                else if (st === 5) bodyPos += 6;
                else if (st === 6 || st === 7) bodyPos += 8;
                else if (st >= 12) bodyPos += (st - 12) >>> 1;
                values[c] = null;
                continue;
              }
              if (st === 0) {
                values[c] = null;
              } else if (st === 1) {
                values[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                values[c] =
                  (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
                bodyPos += 2;
              } else if (st === 7) {
                values[c] = view.getFloat64(bodyPos, false);
                bodyPos += 8;
              } else if (st === 8) {
                values[c] = 0;
              } else if (st === 9) {
                values[c] = 1;
              } else if (st >= 13 && (st & 1) === 1) {
                const len = (st - 13) >>> 1;
                if (len === 0) {
                  values[c] = '';
                } else if (isUtf8) {
                  values[c] =
                    len === 1 && bytes[bodyPos] < 0x80
                      ? String.fromCharCode(bytes[bodyPos])
                      : UTF8_DECODER.decode(
                          bytes.subarray(bodyPos, bodyPos + len),
                        );
                } else {
                  values[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                values[c] =
                  (((bytes[bodyPos] << 16) |
                    (bytes[bodyPos + 1] << 8) |
                    bytes[bodyPos + 2]) <<
                    8) >>
                  8;
                bodyPos += 3;
              } else if (st === 4) {
                values[c] =
                  (bytes[bodyPos] << 24) |
                  (bytes[bodyPos + 1] << 16) |
                  (bytes[bodyPos + 2] << 8) |
                  bytes[bodyPos + 3];
                bodyPos += 4;
              } else if (st === 5) {
                values[c] = readSignedIntBE(bytes, view, bodyPos, 6);
                bodyPos += 6;
              } else if (st === 6) {
                values[c] = decodeInt64Cell(view, bodyPos);
                bodyPos += 8;
              } else if (st >= 12 && (st & 1) === 0) {
                const len = (st - 12) >>> 1;
                values[c] = bytes.slice(bodyPos, bodyPos + len);
                bodyPos += len;
              } else {
                values[c] = null;
              }
            }

            for (let c = decodeCount; c < maskedOutLen; c++) {
              values[c] = null;
            }
            if (maskRowidNeeded && values[rowidAliasIdx] === null) {
              values[rowidAliasIdx] = rowid;
            }
            rows.push(values);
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
            rows.push(
              decodeRecordAt(
                full,
                fullView,
                0,
                encoding,
                targetColCount,
                rowidAliasIdx,
                rowid,
                mask,
                stopCol,
              ),
            );
          }
        }
      } else {
        for (let i = 0; i < cellCount; i++) {
          const ptrOff = cellPointerArrayStart + (i << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);

          // Fast inline 1-byte varint for payloadSize
          let payloadSize = bytes[pos];
          if (payloadSize < 0x80) {
            pos++;
          } else {
            payloadSize = readVarintFast(bytes, pos);
            pos += lastVarintLen;
          }

          // Fast inline 1-or-2-byte varint for rowid
          let rowid = bytes[pos];
          if (rowid < 0x80) {
            pos++;
          } else {
            const b1 = bytes[pos + 1];
            if (b1 < 0x80) {
              rowid = ((rowid & 0x7f) << 7) | b1;
              pos += 2;
            } else {
              rowid = readVarintFast(bytes, pos);
              pos += lastVarintLen;
            }
          }

          if (rowidTracker) {
            if (rowidTracker.contiguous) {
              if (rowid !== rows.length + 1) {
                rowidTracker.contiguous = false;
                const list = new Array<number>(rows.length + 1);
                for (let k = 0; k < rows.length; k++) list[k] = k + 1;
                list[rows.length] = rowid;
                rowidTracker.rowids = list;
              }
            } else {
              rowidTracker.rowids?.push(rowid);
            }
          }

          if (payloadSize <= maxLocal) {
            // Inline record decode (zero per-row function call overhead!)
            let headerSize = bytes[pos];
            let hdrPos: number;
            if (headerSize < 0x80) {
              hdrPos = pos + 1;
            } else {
              headerSize = readVarintFast(bytes, pos);
              hdrPos = pos + lastVarintLen;
            }
            const headerEnd = pos + headerSize;

            let stCount = 0;
            while (hdrPos < headerEnd) {
              if (stCount >= stBuf.length) {
                stBuf = ensureSerialTypesScratch(stCount);
              }
              const sb = bytes[hdrPos];
              if (sb < 0x80) {
                stBuf[stCount++] = sb;
                hdrPos++;
              } else {
                stBuf[stCount++] = readVarintFast(bytes, hdrPos);
                hdrPos += lastVarintLen;
              }
            }

            const outLen = targetColCount > 0 ? targetColCount : stCount;
            const values = new Array<CellValue>(outLen);
            let bodyPos = headerEnd;
            const decodeCount = Math.min(stCount, outLen);

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (st === 0) {
                values[c] = null;
              } else if (st === 1) {
                values[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                values[c] =
                  (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
                bodyPos += 2;
              } else if (st === 7) {
                values[c] = view.getFloat64(bodyPos, false);
                bodyPos += 8;
              } else if (st === 8) {
                values[c] = 0;
              } else if (st === 9) {
                values[c] = 1;
              } else if (st >= 13 && (st & 1) === 1) {
                const len = (st - 13) >>> 1;
                if (len === 0) {
                  values[c] = '';
                } else if (isUtf8) {
                  values[c] =
                    len === 1 && bytes[bodyPos] < 0x80
                      ? String.fromCharCode(bytes[bodyPos])
                      : UTF8_DECODER.decode(
                          bytes.subarray(bodyPos, bodyPos + len),
                        );
                } else {
                  values[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                values[c] =
                  (((bytes[bodyPos] << 16) |
                    (bytes[bodyPos + 1] << 8) |
                    bytes[bodyPos + 2]) <<
                    8) >>
                  8;
                bodyPos += 3;
              } else if (st === 4) {
                values[c] =
                  (bytes[bodyPos] << 24) |
                  (bytes[bodyPos + 1] << 16) |
                  (bytes[bodyPos + 2] << 8) |
                  bytes[bodyPos + 3];
                bodyPos += 4;
              } else if (st === 5) {
                values[c] = readSignedIntBE(bytes, view, bodyPos, 6);
                bodyPos += 6;
              } else if (st === 6) {
                values[c] = decodeInt64Cell(view, bodyPos);
                bodyPos += 8;
              } else if (st >= 12 && (st & 1) === 0) {
                const len = (st - 12) >>> 1;
                values[c] = bytes.slice(bodyPos, bodyPos + len);
                bodyPos += len;
              } else {
                values[c] = null;
              }
            }

            for (let c = decodeCount; c < outLen; c++) {
              values[c] = null;
            }
            if (
              rowidAliasIdx >= 0 &&
              rowidAliasIdx < outLen &&
              values[rowidAliasIdx] === null
            ) {
              values[rowidAliasIdx] = rowid;
            }
            rows.push(values);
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
            rows.push(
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
  return rows;
}

/**
 * Filtered Table B-Tree reader: checks `filterColIdx` against `allowedKeys` directly on raw
 * binary record bytes BEFORE decoding remaining columns or allocating row arrays.
 */
export function readTableRowsFiltered(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  filterColIdx: number,
  allowedKeys: Set<CellValue>,
  colMask?: Uint8Array,
  maxNeededCol?: number,
): CellValue[][] {
  const rows: CellValue[][] = [];
  scanTableRowsDirect(
    bytes,
    header,
    rootPage,
    targetColCount,
    rowidAliasIdx,
    (rowBuf) => {
      rows.push(rowBuf.slice());
    },
    colMask,
    maxNeededCol,
    filterColIdx,
    allowedKeys,
  );
  return rows;
}

/**
 * Streaming zero-allocation Table B-Tree scanner: reuses a single scratch row buffer
 * across all rows and invokes `onRow(rowBuf)` inline during leaf-page traversal.
 * Supports optional column projection (`colMask` / `maxNeededCol`) and inline key
 * pre-filtering (`filterColIdx` / `allowedKeys`) before decoding remaining columns.
 * Callers that retain a row across iterations must copy it (e.g. `rowBuf.slice()`).
 */
export function scanTableRowsDirect(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  onRow: (row: CellValue[], rowid: number) => void,
  colMask?: Uint8Array,
  maxNeededCol?: number,
  filterColIdx = -1,
  allowedKeys?: { has(v: CellValue): boolean },
  allocateFreshRow = false,
): void {
  const hasMask = colMask !== undefined && maxNeededCol !== undefined;
  const hasFilter = filterColIdx >= 0 && allowedKeys !== undefined;

  if (hasMask && maxNeededCol < 0 && !hasFilter) {
    const total = countTableBTreeRows(bytes, header, rootPage);
    const emptyRow: CellValue[] = [];
    for (let i = 0; i < total; i++) onRow(emptyRow, i);
    return;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visitedInterior = new Set<number>();
  const maxLocal = header.usablePageSize - 35;
  const pageSize = header.pageSize;
  const encoding = header.textEncoding;
  const isUtf8 = encoding === 'UTF-8';
  const byteLen = bytes.byteLength;
  let stBuf = serialTypesScratch;

  const fixedOutLen = hasMask
    ? maxNeededCol < 0
      ? 0
      : maxNeededCol + 1
    : targetColCount;
  const sharedRowBuf = new Array<CellValue>(Math.max(fixedOutLen, 0));
  const filterOnRowid = hasFilter && filterColIdx === rowidAliasIdx;
  const stopCol = hasMask
    ? hasFilter && !filterOnRowid && filterColIdx > maxNeededCol
      ? filterColIdx
      : maxNeededCol
    : -1;
  const rowidNeeded =
    rowidAliasIdx >= 0 &&
    (fixedOutLen === 0 || rowidAliasIdx < fixedOutLen) &&
    (!hasMask ||
      (rowidAliasIdx <= maxNeededCol && colMask[rowidAliasIdx] === 1));

  function visitPage(pageNum: number) {
    if (pageNum < 1) return;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0d) {
      const cellPointerArrayStart = pageHeaderStart + 8;
      if (!hasMask && !hasFilter) {
        // Ultra-hot branch: zero mask/filter checks inside the per-column decode loop!
        for (let i = 0; i < cellCount; i++) {
          const ptrOff = cellPointerArrayStart + (i << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);

          let payloadSize = bytes[pos];
          if (payloadSize < 0x80) {
            pos++;
          } else {
            payloadSize = readVarintFast(bytes, pos);
            pos += lastVarintLen;
          }

          let rowid = bytes[pos];
          if (rowid < 0x80) {
            pos++;
          } else {
            const b1 = bytes[pos + 1];
            if (b1 < 0x80) {
              rowid = ((rowid & 0x7f) << 7) | b1;
              pos += 2;
            } else {
              rowid = readVarintFast(bytes, pos);
              pos += lastVarintLen;
            }
          }

          if (payloadSize <= maxLocal) {
            let headerSize = bytes[pos];
            let hdrPos: number;
            if (headerSize < 0x80) {
              hdrPos = pos + 1;
            } else {
              headerSize = readVarintFast(bytes, pos);
              hdrPos = pos + lastVarintLen;
            }
            const headerEnd = pos + headerSize;

            let stCount = 0;
            while (hdrPos < headerEnd) {
              if (stCount >= stBuf.length) {
                stBuf = ensureSerialTypesScratch(stCount);
              }
              const sb = bytes[hdrPos];
              if (sb < 0x80) {
                stBuf[stCount++] = sb;
                hdrPos++;
              } else {
                stBuf[stCount++] = readVarintFast(bytes, hdrPos);
                hdrPos += lastVarintLen;
              }
            }

            const outLen = fixedOutLen > 0 ? fixedOutLen : stCount;
            const rowBuf = allocateFreshRow
              ? new Array<CellValue>(outLen)
              : sharedRowBuf;
            if (!allocateFreshRow && rowBuf.length !== outLen)
              rowBuf.length = outLen;
            let bodyPos = headerEnd;
            const decodeCount = Math.min(stCount, outLen);

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (st === 0) {
                rowBuf[c] = null;
              } else if (st === 1) {
                rowBuf[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                rowBuf[c] =
                  (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
                bodyPos += 2;
              } else if (st === 7) {
                rowBuf[c] = view.getFloat64(bodyPos, false);
                bodyPos += 8;
              } else if (st === 8) {
                rowBuf[c] = 0;
              } else if (st === 9) {
                rowBuf[c] = 1;
              } else if (st >= 13 && (st & 1) === 1) {
                const len = (st - 13) >>> 1;
                if (len === 0) {
                  rowBuf[c] = '';
                } else if (isUtf8) {
                  rowBuf[c] =
                    len === 1 && bytes[bodyPos] < 0x80
                      ? String.fromCharCode(bytes[bodyPos])
                      : UTF8_DECODER.decode(
                          bytes.subarray(bodyPos, bodyPos + len),
                        );
                } else {
                  rowBuf[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                rowBuf[c] =
                  (((bytes[bodyPos] << 16) |
                    (bytes[bodyPos + 1] << 8) |
                    bytes[bodyPos + 2]) <<
                    8) >>
                  8;
                bodyPos += 3;
              } else if (st === 4) {
                rowBuf[c] =
                  (bytes[bodyPos] << 24) |
                  (bytes[bodyPos + 1] << 16) |
                  (bytes[bodyPos + 2] << 8) |
                  bytes[bodyPos + 3];
                bodyPos += 4;
              } else if (st === 5) {
                rowBuf[c] = readSignedIntBE(bytes, view, bodyPos, 6);
                bodyPos += 6;
              } else if (st === 6) {
                rowBuf[c] = decodeInt64Cell(view, bodyPos);
                bodyPos += 8;
              } else if (st >= 12 && (st & 1) === 0) {
                const len = (st - 12) >>> 1;
                rowBuf[c] = bytes.slice(bodyPos, bodyPos + len);
                bodyPos += len;
              } else {
                rowBuf[c] = null;
              }
            }

            for (let c = decodeCount; c < outLen; c++) {
              rowBuf[c] = null;
            }
            if (
              rowidNeeded &&
              rowidAliasIdx < outLen &&
              rowBuf[rowidAliasIdx] === null
            ) {
              rowBuf[rowidAliasIdx] = rowid;
            }
            onRow(rowBuf, rowid);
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
            onRow(
              decodeRecordAt(
                full,
                fullView,
                0,
                encoding,
                targetColCount,
                rowidAliasIdx,
                rowid,
              ),
              rowid,
            );
          }
        }
      } else {
        for (let i = 0; i < cellCount; i++) {
          const ptrOff = cellPointerArrayStart + (i << 1);
          let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);

          let payloadSize = bytes[pos];
          if (payloadSize < 0x80) {
            pos++;
          } else {
            payloadSize = readVarintFast(bytes, pos);
            pos += lastVarintLen;
          }

          let rowid = bytes[pos];
          if (rowid < 0x80) {
            pos++;
          } else {
            const b1 = bytes[pos + 1];
            if (b1 < 0x80) {
              rowid = ((rowid & 0x7f) << 7) | b1;
              pos += 2;
            } else {
              rowid = readVarintFast(bytes, pos);
              pos += lastVarintLen;
            }
          }

          if (filterOnRowid && allowedKeys && !allowedKeys.has(rowid)) continue;

          if (payloadSize <= maxLocal) {
            let headerSize = bytes[pos];
            let hdrPos: number;
            if (headerSize < 0x80) {
              hdrPos = pos + 1;
            } else {
              headerSize = readVarintFast(bytes, pos);
              hdrPos = pos + lastVarintLen;
            }
            const headerEnd = pos + headerSize;

            let stCount = 0;
            if (stopCol >= 0) {
              while (hdrPos < headerEnd && stCount <= stopCol) {
                if (stCount >= stBuf.length) {
                  stBuf = ensureSerialTypesScratch(stCount);
                }
                const sb = bytes[hdrPos];
                if (sb < 0x80) {
                  stBuf[stCount++] = sb;
                  hdrPos++;
                } else {
                  stBuf[stCount++] = readVarintFast(bytes, hdrPos);
                  hdrPos += lastVarintLen;
                }
              }
            } else {
              while (hdrPos < headerEnd) {
                if (stCount >= stBuf.length) {
                  stBuf = ensureSerialTypesScratch(stCount);
                }
                const sb = bytes[hdrPos];
                if (sb < 0x80) {
                  stBuf[stCount++] = sb;
                  hdrPos++;
                } else {
                  stBuf[stCount++] = readVarintFast(bytes, hdrPos);
                  hdrPos += lastVarintLen;
                }
              }
            }

            let preDecodedFilterVal: CellValue = null;
            if (hasFilter && !filterOnRowid) {
              if (filterColIdx >= stCount) continue;
              let fPos = headerEnd;
              for (let c = 0; c < filterColIdx; c++) {
                const st = stBuf[c];
                if (st <= 4) fPos += st;
                else if (st === 5) fPos += 6;
                else if (st === 6 || st === 7) fPos += 8;
                else if (st >= 12) fPos += (st - 12) >>> 1;
              }
              const fSt = stBuf[filterColIdx];
              if (fSt === 0) {
                continue;
              } else if (fSt === 1) {
                preDecodedFilterVal = (bytes[fPos] << 24) >> 24;
              } else if (fSt === 2) {
                preDecodedFilterVal =
                  (((bytes[fPos] << 8) | bytes[fPos + 1]) << 16) >> 16;
              } else if (fSt === 3) {
                preDecodedFilterVal =
                  (((bytes[fPos] << 16) |
                    (bytes[fPos + 1] << 8) |
                    bytes[fPos + 2]) <<
                    8) >>
                  8;
              } else if (fSt === 4) {
                preDecodedFilterVal =
                  (bytes[fPos] << 24) |
                  (bytes[fPos + 1] << 16) |
                  (bytes[fPos + 2] << 8) |
                  bytes[fPos + 3];
              } else if (fSt === 8) {
                preDecodedFilterVal = 0;
              } else if (fSt === 9) {
                preDecodedFilterVal = 1;
              } else {
                preDecodedFilterVal = decodeSingleField(
                  bytes,
                  view,
                  fSt,
                  fPos,
                  encoding,
                );
              }
              if (
                preDecodedFilterVal === null ||
                (allowedKeys && !allowedKeys.has(preDecodedFilterVal))
              )
                continue;
            }

            const outLen =
              fixedOutLen > 0 ? fixedOutLen : hasMask ? 0 : stCount;
            const rowBuf = allocateFreshRow
              ? new Array<CellValue>(outLen)
              : sharedRowBuf;
            if (!allocateFreshRow && rowBuf.length !== outLen)
              rowBuf.length = outLen;
            let bodyPos = headerEnd;
            const decodeCount = Math.min(stCount, outLen);

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (hasMask && colMask[c] === 0) {
                if (st <= 4) bodyPos += st;
                else if (st === 5) bodyPos += 6;
                else if (st === 6 || st === 7) bodyPos += 8;
                else if (st >= 12) bodyPos += (st - 12) >>> 1;
                rowBuf[c] = null;
                continue;
              }
              if (hasFilter && !filterOnRowid && c === filterColIdx) {
                rowBuf[c] = preDecodedFilterVal;
                if (st <= 4) bodyPos += st;
                else if (st === 5) bodyPos += 6;
                else if (st === 6 || st === 7) bodyPos += 8;
                else if (st >= 12) bodyPos += (st - 12) >>> 1;
                continue;
              }
              if (st === 0) {
                rowBuf[c] = null;
              } else if (st === 1) {
                rowBuf[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                rowBuf[c] =
                  (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
                bodyPos += 2;
              } else if (st === 7) {
                rowBuf[c] = view.getFloat64(bodyPos, false);
                bodyPos += 8;
              } else if (st === 8) {
                rowBuf[c] = 0;
              } else if (st === 9) {
                rowBuf[c] = 1;
              } else if (st >= 13 && (st & 1) === 1) {
                const len = (st - 13) >>> 1;
                if (len === 0) {
                  rowBuf[c] = '';
                } else if (isUtf8) {
                  rowBuf[c] =
                    len === 1 && bytes[bodyPos] < 0x80
                      ? String.fromCharCode(bytes[bodyPos])
                      : UTF8_DECODER.decode(
                          bytes.subarray(bodyPos, bodyPos + len),
                        );
                } else {
                  rowBuf[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                rowBuf[c] =
                  (((bytes[bodyPos] << 16) |
                    (bytes[bodyPos + 1] << 8) |
                    bytes[bodyPos + 2]) <<
                    8) >>
                  8;
                bodyPos += 3;
              } else if (st === 4) {
                rowBuf[c] =
                  (bytes[bodyPos] << 24) |
                  (bytes[bodyPos + 1] << 16) |
                  (bytes[bodyPos + 2] << 8) |
                  bytes[bodyPos + 3];
                bodyPos += 4;
              } else if (st === 5) {
                rowBuf[c] = readSignedIntBE(bytes, view, bodyPos, 6);
                bodyPos += 6;
              } else if (st === 6) {
                rowBuf[c] = decodeInt64Cell(view, bodyPos);
                bodyPos += 8;
              } else if (st >= 12 && (st & 1) === 0) {
                const len = (st - 12) >>> 1;
                rowBuf[c] = bytes.slice(bodyPos, bodyPos + len);
                bodyPos += len;
              } else {
                rowBuf[c] = null;
              }
            }

            for (let c = decodeCount; c < outLen; c++) {
              rowBuf[c] = null;
            }
            if (
              rowidNeeded &&
              rowidAliasIdx < outLen &&
              rowBuf[rowidAliasIdx] === null
            ) {
              rowBuf[rowidAliasIdx] = rowid;
            }
            onRow(rowBuf, rowid);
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
            if (hasFilter) {
              const row = decodeRecordAtFiltered(
                full,
                fullView,
                0,
                encoding,
                targetColCount,
                rowidAliasIdx,
                rowid,
                filterColIdx,
                allowedKeys as Set<CellValue>,
                colMask,
                maxNeededCol,
              );
              if (row !== null) onRow(row, rowid);
            } else {
              onRow(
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
                rowid,
              );
            }
          }
        }
      }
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
}

/**
 * Paginated streaming Table B-Tree scanner for star-join views:
 * - Probes 1 or 2 join key columns (`keyCol0`/`keySet0`, optional `keyCol1`/`keySet1`)
 *   directly on raw B-Tree bytes with zero allocations.
 * - Only decodes full row payloads for matching rows inside `[offset, offset + limit)`.
 * - When `countTotal === false`, aborts B-Tree traversal immediately once `offset + limit`
 *   matching rows are collected.
 */
export function scanTableRowsPaginatedJoin(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  keyCol0: number,
  keySet0: { has(v: CellValue): boolean },
  keyCol1: number,
  keySet1: { has(v: CellValue): boolean } | undefined,
  offset: number,
  limit: number,
  countTotal: boolean,
  colMask?: Uint8Array,
  maxNeededCol?: number,
): { rows: CellValue[][]; totalMatched: number } {
  const rows: CellValue[][] = [];
  const endOffset = offset + limit;
  let matched = 0;
  let done = false;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visitedInterior = new Set<number>();
  const maxLocal = header.usablePageSize - 35;
  const pageSize = header.pageSize;
  const encoding = header.textEncoding;
  const byteLen = bytes.byteLength;
  let stBuf = serialTypesScratch;

  const hasKey1 = keyCol1 >= 0 && keySet1 !== undefined;
  const key0IsRowid = keyCol0 === rowidAliasIdx;
  const key1IsRowid = hasKey1 && keyCol1 === rowidAliasIdx;
  const maxKeyCol =
    hasKey1 && !key1IsRowid
      ? !key0IsRowid && keyCol0 > keyCol1
        ? keyCol0
        : keyCol1
      : !key0IsRowid
        ? keyCol0
        : -1;

  function decodeKeyFast(st: number, pos: number): CellValue {
    if (st === 0) return null;
    if (st === 1) return (bytes[pos] << 24) >> 24;
    if (st === 2) return (((bytes[pos] << 8) | bytes[pos + 1]) << 16) >> 16;
    if (st === 3)
      return (
        (((bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2]) << 8) >>
        8
      );
    if (st === 4) {
      return (
        (bytes[pos] << 24) |
        (bytes[pos + 1] << 16) |
        (bytes[pos + 2] << 8) |
        bytes[pos + 3]
      );
    }
    if (st === 8) return 0;
    if (st === 9) return 1;
    return decodeSingleField(bytes, view, st, pos, encoding);
  }

  function visitPage(pageNum: number) {
    if (done || pageNum < 1) return;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount =
      (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0d) {
      const cellPointerArrayStart = pageHeaderStart + 8;
      for (let i = 0; i < cellCount; i++) {
        const ptrOff = cellPointerArrayStart + (i << 1);
        let pos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);

        let payloadSize = bytes[pos];
        if (payloadSize < 0x80) {
          pos++;
        } else {
          payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
        }

        let rowid = bytes[pos];
        if (rowid < 0x80) {
          pos++;
        } else {
          const b1 = bytes[pos + 1];
          if (b1 < 0x80) {
            rowid = ((rowid & 0x7f) << 7) | b1;
            pos += 2;
          } else {
            rowid = readVarintFast(bytes, pos);
            pos += lastVarintLen;
          }
        }

        if (key0IsRowid && !keySet0.has(rowid)) continue;
        if (key1IsRowid && keySet1 && !keySet1.has(rowid)) continue;

        if (payloadSize <= maxLocal) {
          if (maxKeyCol >= 0) {
            let headerSize = bytes[pos];
            let hdrPos: number;
            if (headerSize < 0x80) {
              hdrPos = pos + 1;
            } else {
              headerSize = readVarintFast(bytes, pos);
              hdrPos = pos + lastVarintLen;
            }
            const headerEnd = pos + headerSize;

            let stCount = 0;
            while (hdrPos < headerEnd && stCount <= maxKeyCol) {
              if (stCount >= stBuf.length) {
                stBuf = ensureSerialTypesScratch(stCount);
              }
              const sb = bytes[hdrPos];
              if (sb < 0x80) {
                stBuf[stCount++] = sb;
                hdrPos++;
              } else {
                stBuf[stCount++] = readVarintFast(bytes, hdrPos);
                hdrPos += lastVarintLen;
              }
            }

            if (!key0IsRowid) {
              if (keyCol0 >= stCount) continue;
              let p0 = headerEnd;
              for (let c = 0; c < keyCol0; c++) {
                const st = stBuf[c];
                if (st <= 4) p0 += st;
                else if (st === 5) p0 += 6;
                else if (st === 6 || st === 7) p0 += 8;
                else if (st >= 12) p0 += (st - 12) >>> 1;
              }
              const k0 = decodeKeyFast(stBuf[keyCol0], p0);
              if (k0 === null || !keySet0.has(k0)) continue;
            }

            if (hasKey1 && !key1IsRowid) {
              if (keyCol1 >= stCount) continue;
              let p1 = headerEnd;
              for (let c = 0; c < keyCol1; c++) {
                const st = stBuf[c];
                if (st <= 4) p1 += st;
                else if (st === 5) p1 += 6;
                else if (st === 6 || st === 7) p1 += 8;
                else if (st >= 12) p1 += (st - 12) >>> 1;
              }
              const k1 = decodeKeyFast(stBuf[keyCol1], p1);
              if (k1 === null || (keySet1 && !keySet1.has(k1))) continue;
            }
          }

          const idx = matched++;
          if (idx >= offset && idx < endOffset) {
            rows.push(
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
          }
          if (!countTotal && matched >= endOffset) {
            done = true;
            return;
          }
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
          const decoded = decodeRecordAt(
            full,
            fullView,
            0,
            encoding,
            targetColCount,
            rowidAliasIdx,
            rowid,
          );
          if (!key0IsRowid) {
            const k0 = decoded[keyCol0];
            if (k0 === null || !keySet0.has(k0)) continue;
          }
          if (hasKey1 && !key1IsRowid) {
            const k1 = decoded[keyCol1];
            if (k1 === null || (keySet1 && !keySet1.has(k1))) continue;
          }
          const idx = matched++;
          if (idx >= offset && idx < endOffset) {
            rows.push(decoded);
          }
          if (!countTotal && matched >= endOffset) {
            done = true;
            return;
          }
        }
      }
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
        if (done) return;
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

      if (!done) visitPage(rightMostChild);
    }
  }

  visitPage(rootPage);
  return { rows, totalMatched: matched };
}

/**
 * Direct zero-allocation B-Tree UI search: streams leaf pages into a single reusable
 * scratch row buffer and only clones rows that match `queryLower` within `[offset, offset + limit)`.
 */
export function searchTableRowsPageDirect(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  queryLower: string,
  offset: number,
  limit: number,
): { rows: CellValue[][]; rowIndices: number[]; totalRows: number } {
  const pageRows: CellValue[][] = [];
  const pageRowIndices: number[] = [];
  const endOffset = offset + limit;
  const canMatchNumber = /^[0-9.+\-e]+$/.test(queryLower);
  let tableRowIdx = 0;
  let totalMatched = 0;

  scanTableRowsDirect(
    bytes,
    header,
    rootPage,
    targetColCount,
    rowidAliasIdx,
    (row) => {
      const curRowIdx = tableRowIdx++;
      const len = row.length;
      for (let c = 0; c < len; c++) {
        const cell = row[c];
        if (cell === null) continue;
        if (typeof cell === 'number') {
          if (canMatchNumber && String(cell).includes(queryLower)) {
            const mIdx = totalMatched++;
            if (mIdx >= offset && mIdx < endOffset) {
              pageRows.push(row.slice());
              pageRowIndices.push(curRowIdx);
            }
            return;
          }
        } else if (typeof cell === 'string') {
          if (cell.toLowerCase().includes(queryLower)) {
            const mIdx = totalMatched++;
            if (mIdx >= offset && mIdx < endOffset) {
              pageRows.push(row.slice());
              pageRowIndices.push(curRowIdx);
            }
            return;
          }
        }
      }
    },
  );

  return {
    rows: pageRows,
    rowIndices: pageRowIndices,
    totalRows: totalMatched,
  };
}

/**
 * Zero-hydration streaming Top-K B-Tree sort for UI pagination (`offset + limit <= 500`):
 * Decodes only the single sort column across leaf pages using a scratch buffer,
 * maintains a bounded size-K max-heap of (val, rowid, rowIdx), and fetches only
 * the visible page rows via O(log N) `findRowByRowid`.
 */
export function sortTableRowsPageDirect(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  sortColIdx: number,
  desc: boolean,
  offset: number,
  limit: number,
  queryLower?: string,
  whereFilter?: (row: CellValue[]) => boolean,
  filterColMask?: Uint8Array,
  filterMaxNeededCol?: number,
): { rows: CellValue[][]; rowIndices: number[]; totalRows: number } {
  const k = offset + limit;
  if (k <= 0 && !queryLower && !whereFilter) {
    return {
      rows: [],
      rowIndices: [],
      totalRows: countTableBTreeRows(bytes, header, rootPage),
    };
  }

  const colMask = new Uint8Array(targetColCount);
  colMask[sortColIdx] = 1;
  const maxNeededCol = sortColIdx;

  const heap = new TopKRowidHeap(k, desc);
  let totalRows = 0;

  const searchQuery = queryLower ?? '';
  const hasSearch = searchQuery !== '';
  const canMatchNumber = hasSearch ? /^[0-9.+\-e]+$/.test(searchQuery) : false;
  const activeColMask = hasSearch ? undefined : (filterColMask ?? colMask);
  const activeMaxCol = hasSearch
    ? undefined
    : filterMaxNeededCol !== undefined
      ? filterMaxNeededCol
      : maxNeededCol;
  let tableRowIdx = 0;

  scanTableRowsDirect(
    bytes,
    header,
    rootPage,
    targetColCount,
    rowidAliasIdx,
    (row, rowid) => {
      const rIdx = tableRowIdx++;
      if (whereFilter !== undefined && !whereFilter(row)) return;
      if (hasSearch) {
        let matched = false;
        const len = row.length;
        for (let c = 0; c < len; c++) {
          const cell = row[c];
          if (cell === null) continue;
          if (typeof cell === 'number') {
            if (canMatchNumber && String(cell).includes(searchQuery)) {
              matched = true;
              break;
            }
          } else if (typeof cell === 'string') {
            if (cell.toLowerCase().includes(searchQuery)) {
              matched = true;
              break;
            }
          }
        }
        if (!matched) return;
      }
      totalRows++;
      heap.push(row[sortColIdx], rowid, rIdx);
    },
    activeColMask,
    activeMaxCol,
  );

  const order = heap.sortedSlots();
  const end = Math.min(offset + limit, heap.size);
  const count = Math.max(0, end - offset);
  const rows = new Array<CellValue[]>(count);
  const rowIndices = new Array<number>(count);

  for (let i = 0; i < count; i++) {
    const slot = order[offset + i];
    rowIndices[i] = heap.rowIndices[slot];
    const fullRow = findRowByRowid(
      bytes,
      header,
      rootPage,
      heap.rowids[slot],
      targetColCount,
      rowidAliasIdx,
    );
    rows[i] = fullRow ?? new Array<CellValue>(targetColCount).fill(null);
  }

  return { rows, rowIndices, totalRows };
}
