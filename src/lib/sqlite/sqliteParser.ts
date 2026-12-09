import type { CellValue, ColumnInfo, SchemaObjectType } from '../../types/sqlite';

export interface SqliteHeader {
  pageSize: number;
  writeVersion: number;
  readVersion: number;
  reservedSpace: number;
  usablePageSize: number;
  fileChangeCounter: number;
  databaseSizePages: number;
  schemaCookie: number;
  schemaFormat: number;
  textEncoding: 'UTF-8' | 'UTF-16le' | 'UTF-16be';
  userVersion: number;
  applicationId: number;
  sqliteVersionNumber: number;
}

export interface MasterRow {
  type: SchemaObjectType;
  name: string;
  tbl_name: string;
  rootpage: number;
  sql: string | null;
}

export interface BTreeRow {
  rowid: number;
  values: CellValue[];
}

const MAGIC = 'SQLite format 3\0';
const UTF8_DECODER = new TextDecoder('utf-8');
const UTF16LE_DECODER = new TextDecoder('utf-16le');
const UTF16BE_DECODER = new TextDecoder('utf-16be');

let lastVarintLen = 0;

/**
 * Fast zero-allocation varint reader; stores byte length in `lastVarintLen`.
 */
function readVarintFast(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset];
  if (b0 < 0x80) {
    lastVarintLen = 1;
    return b0;
  }
  const b1 = bytes[offset + 1];
  if (b1 < 0x80) {
    lastVarintLen = 2;
    return ((b0 & 0x7f) << 7) | b1;
  }
  const b2 = bytes[offset + 2];
  if (b2 < 0x80) {
    lastVarintLen = 3;
    return ((b0 & 0x7f) << 14) | ((b1 & 0x7f) << 7) | b2;
  }
  const b3 = bytes[offset + 3];
  if (b3 < 0x80) {
    lastVarintLen = 4;
    return ((b0 & 0x7f) << 21) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 7) | b3;
  }
  let result = 0n;
  for (let i = 0; i < 9; i++) {
    const byte = bytes[offset + i];
    if (i === 8) {
      result = (result << 8n) | BigInt(byte);
      lastVarintLen = 9;
      return Number(result);
    }
    result = (result << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) {
      lastVarintLen = i + 1;
      return Number(result);
    }
  }
  lastVarintLen = 9;
  return Number(result);
}

/**
 * Reads a SQLite big-endian variable-length integer (1 to 9 bytes).
 * Returns [value, bytesConsumed].
 */
export function readVarint(bytes: Uint8Array, offset: number): [number, number] {
  const val = readVarintFast(bytes, offset);
  return [val, lastVarintLen];
}

function readSignedIntBE(bytes: Uint8Array, view: DataView, offset: number, length: number): number {
  switch (length) {
    case 1:
      return (bytes[offset] << 24) >> 24;
    case 2:
      return (((bytes[offset] << 8) | bytes[offset + 1]) << 16) >> 16;
    case 3:
      return (((bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2]) << 8) >> 8;
    case 4:
      return (
        (bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]
      );
    case 6: {
      const hi = (((bytes[offset] << 8) | bytes[offset + 1]) << 16) >> 16;
      const lo =
        ((bytes[offset + 2] << 24) >>> 0) +
        ((bytes[offset + 3] << 16) | (bytes[offset + 4] << 8) | bytes[offset + 5]);
      return hi * 4294967296 + lo;
    }
    case 8:
      return Number(view.getBigInt64(offset, false));
    default: {
      let value = 0n;
      for (let i = 0; i < length; i++) {
        value = (value << 8n) | BigInt(bytes[offset + i]);
      }
      const bits = BigInt(length * 8);
      const signBit = 1n << (bits - 1n);
      if (value >= signBit) value -= 1n << bits;
      return Number(value);
    }
  }
}

function decodeTextSlice(
  bytes: Uint8Array,
  start: number,
  len: number,
  encoding: SqliteHeader['textEncoding']
): string {
  if (len === 0) return '';
  if (encoding === 'UTF-8') {
    if (len === 1) {
      const b = bytes[start];
      if (b < 0x80) return String.fromCharCode(b);
    }
    return UTF8_DECODER.decode(bytes.subarray(start, start + len));
  }
  const decoder = encoding === 'UTF-16le' ? UTF16LE_DECODER : UTF16BE_DECODER;
  return decoder.decode(bytes.subarray(start, start + len));
}

export function parseSqliteHeader(bytes: Uint8Array): SqliteHeader {
  if (bytes.byteLength < 100) {
    throw new Error('File is too small to be a valid SQLite 3 database.');
  }

  const magic = new TextDecoder('ascii').decode(bytes.subarray(0, 16));
  if (magic !== MAGIC) {
    throw new Error('Invalid SQLite file header (expected "SQLite format 3").');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rawPageSize = view.getUint16(16, false);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  const writeVersion = view.getUint8(18);
  const readVersion = view.getUint8(19);
  const reservedSpace = view.getUint8(20);
  const usablePageSize = pageSize - reservedSpace;
  const fileChangeCounter = view.getUint32(24, false);
  const databaseSizePages = view.getUint32(28, false);
  const schemaCookie = view.getUint32(40, false);
  const schemaFormat = view.getUint32(44, false);
  const encodingCode = view.getUint32(56, false);
  const userVersion = view.getUint32(60, false);
  const applicationId = view.getUint32(68, false);
  const sqliteVersionNumber = view.getUint32(96, false);

  const textEncoding: SqliteHeader['textEncoding'] =
    encodingCode === 2 ? 'UTF-16le' : encodingCode === 3 ? 'UTF-16be' : 'UTF-8';

  return {
    pageSize,
    writeVersion,
    readVersion,
    reservedSpace,
    usablePageSize,
    fileChangeCounter,
    databaseSizePages,
    schemaCookie,
    schemaFormat,
    textEncoding,
    userVersion,
    applicationId,
    sqliteVersionNumber,
  };
}

let serialTypesScratch = new Int32Array(256);

function decodeRecordAt(
  bytes: Uint8Array,
  view: DataView,
  baseOffset: number,
  encoding: SqliteHeader['textEncoding'],
  targetColCount?: number,
  rowidAliasIdx = -1,
  rowid = 0,
  colMask?: Uint8Array,
  maxNeededCol?: number
): CellValue[] {
  if (colMask && maxNeededCol !== undefined && maxNeededCol < 0) {
    return [];
  }

  const headerSize = readVarintFast(bytes, baseOffset);
  let hdrPos = baseOffset + lastVarintLen;
  const headerEnd = baseOffset + headerSize;

  let stCount = 0;
  const stopCol = colMask && maxNeededCol !== undefined ? maxNeededCol : -1;
  while (hdrPos < headerEnd) {
    if (stCount >= serialTypesScratch.length) {
      const grown = new Int32Array(serialTypesScratch.length * 2);
      grown.set(serialTypesScratch);
      serialTypesScratch = grown;
    }
    serialTypesScratch[stCount++] = readVarintFast(bytes, hdrPos);
    hdrPos += lastVarintLen;
    if (stopCol >= 0 && stCount > stopCol) break;
  }

  const outLen =
    colMask && maxNeededCol !== undefined
      ? maxNeededCol + 1
      : targetColCount && targetColCount > 0
        ? targetColCount
        : stCount;
  const values = new Array<CellValue>(outLen);
  let bodyPos = headerEnd;

  const decodeCount = stCount < outLen ? stCount : outLen;
  for (let i = 0; i < decodeCount; i++) {
    const st = serialTypesScratch[i];
    if (colMask && colMask[i] === 0) {
      bodyPos += serialTypeByteLen(st);
      values[i] = null;
      continue;
    }
    if (st === 0) {
      values[i] = null;
    } else if (st === 1) {
      values[i] = (bytes[bodyPos] << 24) >> 24;
      bodyPos += 1;
    } else if (st === 2) {
      values[i] = (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
      bodyPos += 2;
    } else if (st === 3) {
      values[i] =
        (((bytes[bodyPos] << 16) | (bytes[bodyPos + 1] << 8) | bytes[bodyPos + 2]) << 8) >> 8;
      bodyPos += 3;
    } else if (st === 4) {
      values[i] =
        (bytes[bodyPos] << 24) |
        (bytes[bodyPos + 1] << 16) |
        (bytes[bodyPos + 2] << 8) |
        bytes[bodyPos + 3];
      bodyPos += 4;
    } else if (st === 5) {
      values[i] = readSignedIntBE(bytes, view, bodyPos, 6);
      bodyPos += 6;
    } else if (st === 6) {
      values[i] = Number(view.getBigInt64(bodyPos, false));
      bodyPos += 8;
    } else if (st === 7) {
      values[i] = view.getFloat64(bodyPos, false);
      bodyPos += 8;
    } else if (st === 8) {
      values[i] = 0;
    } else if (st === 9) {
      values[i] = 1;
    } else if (st === 10 || st === 11) {
      values[i] = null;
    } else if (st >= 12 && (st & 1) === 0) {
      const len = (st - 12) >>> 1;
      values[i] = bytes.slice(bodyPos, bodyPos + len);
      bodyPos += len;
    } else if (st >= 13 && (st & 1) === 1) {
      const len = (st - 13) >>> 1;
      values[i] = decodeTextSlice(bytes, bodyPos, len, encoding);
      bodyPos += len;
    } else {
      values[i] = null;
    }
  }

  for (let i = decodeCount; i < outLen; i++) {
    values[i] = null;
  }

  if (
    rowidAliasIdx >= 0 &&
    rowidAliasIdx < outLen &&
    (!colMask || colMask[rowidAliasIdx] === 1) &&
    values[rowidAliasIdx] === null
  ) {
    values[rowidAliasIdx] = rowid;
  }

  return values;
}

/**
 * Decodes a SQLite record payload into an array of CellValues.
 */
export function decodeRecord(payload: Uint8Array, encoding: SqliteHeader['textEncoding']): CellValue[] {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return decodeRecordAt(payload, view, 0, encoding);
}

/**
 * Reassembles an overflow cell payload across overflow pages.
 */
function readOverflowPayload(
  bytes: Uint8Array,
  view: DataView,
  header: SqliteHeader,
  payloadOffset: number,
  payloadSize: number
): Uint8Array {
  const U = header.usablePageSize;
  const X = U - 35;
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

/**
 * Fast direct Table B-Tree reader: decodes directly into CellValue[][] with zero
 * intermediate BTreeRow wrappers, zero per-row DataView allocations, and zero subarray
 * allocations for non-overflow cells.
 */
export function readTableRowsDirect(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  targetColCount: number,
  rowidAliasIdx: number,
  colMask?: Uint8Array,
  maxNeededCol?: number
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
  const maskRowidNeeded = hasMask && rowidAliasIdx >= 0 && rowidAliasIdx < maskedOutLen && colMask[rowidAliasIdx] === 1;

  function visitPage(pageNum: number) {
    if (pageNum < 1) return;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0d) {
      const cellPointerArrayStart = pageHeaderStart + 8;
      if (hasMask) {
        const mask = colMask!;
        const stopCol = maxNeededCol!;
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
                const grown = new Int32Array(stBuf.length * 2);
                grown.set(stBuf);
                stBuf = serialTypesScratch = grown;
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
            const decodeCount = stCount < maskedOutLen ? stCount : maskedOutLen;

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (mask[c] === 0) {
                if (st <= 4) bodyPos += st;
                else if (st === 5) bodyPos += 6;
                else if (st === 6 || st === 7) bodyPos += 8;
                else if (st >= 12) bodyPos += (st - (st & 1 ? 13 : 12)) >>> 1;
                values[c] = null;
                continue;
              }
              if (st === 0) {
                values[c] = null;
              } else if (st === 1) {
                values[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                values[c] = (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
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
                      : UTF8_DECODER.decode(bytes.subarray(bodyPos, bodyPos + len));
                } else {
                  values[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                values[c] =
                  (((bytes[bodyPos] << 16) | (bytes[bodyPos + 1] << 8) | bytes[bodyPos + 2]) << 8) >> 8;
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
                values[c] = Number(view.getBigInt64(bodyPos, false));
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
            const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
            const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
            rows.push(
              decodeRecordAt(full, fullView, 0, encoding, targetColCount, rowidAliasIdx, rowid, mask, stopCol)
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
                const grown = new Int32Array(stBuf.length * 2);
                grown.set(stBuf);
                stBuf = serialTypesScratch = grown;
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
            const decodeCount = stCount < outLen ? stCount : outLen;

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (st === 0) {
                values[c] = null;
              } else if (st === 1) {
                values[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                values[c] = (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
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
                      : UTF8_DECODER.decode(bytes.subarray(bodyPos, bodyPos + len));
                } else {
                  values[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                values[c] =
                  (((bytes[bodyPos] << 16) | (bytes[bodyPos + 1] << 8) | bytes[bodyPos + 2]) << 8) >> 8;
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
                values[c] = Number(view.getBigInt64(bodyPos, false));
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
            if (rowidAliasIdx >= 0 && rowidAliasIdx < outLen && values[rowidAliasIdx] === null) {
              values[rowidAliasIdx] = rowid;
            }
            rows.push(values);
          } else {
            const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
            const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
            rows.push(decodeRecordAt(full, fullView, 0, encoding, targetColCount, rowidAliasIdx, rowid));
          }
        }
      }
    } else if (pageType === 0x05) {
      if (visitedInterior.has(pageNum)) return;
      visitedInterior.add(pageNum);

      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const cellPointerArrayStart = pageHeaderStart + 12;

      for (let i = 0; i < cellCount; i++) {
        const ptrOff = cellPointerArrayStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChildPage =
          ((bytes[cellPos] << 24) | (bytes[cellPos + 1] << 16) | (bytes[cellPos + 2] << 8) | bytes[cellPos + 3]) >>> 0;
        visitPage(leftChildPage);
      }

      visitPage(rightMostChild);
    }
  }

  visitPage(rootPage);
  return rows;
}

function serialTypeByteLen(st: number): number {
  if (st <= 4) return st;
  if (st === 5) return 6;
  if (st === 6 || st === 7) return 8;
  if (st <= 11) return 0;
  return (st - (st & 1 ? 13 : 12)) >>> 1;
}

function decodeSingleField(
  bytes: Uint8Array,
  view: DataView,
  st: number,
  bodyPos: number,
  encoding: SqliteHeader['textEncoding']
): CellValue {
  if (st === 0) return null;
  if (st === 1) return (bytes[bodyPos] << 24) >> 24;
  if (st === 2) return (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
  if (st === 3) {
    return (((bytes[bodyPos] << 16) | (bytes[bodyPos + 1] << 8) | bytes[bodyPos + 2]) << 8) >> 8;
  }
  if (st === 4) {
    return (
      (bytes[bodyPos] << 24) |
      (bytes[bodyPos + 1] << 16) |
      (bytes[bodyPos + 2] << 8) |
      bytes[bodyPos + 3]
    );
  }
  if (st === 5) return readSignedIntBE(bytes, view, bodyPos, 6);
  if (st === 6) return Number(view.getBigInt64(bodyPos, false));
  if (st === 7) return view.getFloat64(bodyPos, false);
  if (st === 8) return 0;
  if (st === 9) return 1;
  if (st === 10 || st === 11) return null;
  if (st >= 12 && (st & 1) === 0) {
    const len = (st - 12) >>> 1;
    return bytes.slice(bodyPos, bodyPos + len);
  }
  if (st >= 13 && (st & 1) === 1) {
    const len = (st - 13) >>> 1;
    return decodeTextSlice(bytes, bodyPos, len, encoding);
  }
  return null;
}

function decodeRecordAtFiltered(
  bytes: Uint8Array,
  view: DataView,
  baseOffset: number,
  encoding: SqliteHeader['textEncoding'],
  targetColCount: number,
  rowidAliasIdx: number,
  rowid: number,
  filterColIdx: number,
  allowedKeys: Set<CellValue>,
  colMask?: Uint8Array,
  maxNeededCol?: number
): CellValue[] | null {
  // Ultra-fast path: filtering on the INTEGER PRIMARY KEY rowid alias doesn't even touch the record payload!
  if (filterColIdx === rowidAliasIdx) {
    if (!allowedKeys.has(rowid)) return null;
    return decodeRecordAt(
      bytes,
      view,
      baseOffset,
      encoding,
      targetColCount,
      rowidAliasIdx,
      rowid,
      colMask,
      maxNeededCol
    );
  }

  const headerSize = readVarintFast(bytes, baseOffset);
  let hdrPos = baseOffset + lastVarintLen;
  const headerEnd = baseOffset + headerSize;

  const hasMask = colMask !== undefined && maxNeededCol !== undefined;
  const stopCol = hasMask ? (filterColIdx > maxNeededCol ? filterColIdx : maxNeededCol) : -1;

  let stCount = 0;
  while (hdrPos < headerEnd) {
    if (stCount >= serialTypesScratch.length) {
      const grown = new Int32Array(serialTypesScratch.length * 2);
      grown.set(serialTypesScratch);
      serialTypesScratch = grown;
    }
    serialTypesScratch[stCount++] = readVarintFast(bytes, hdrPos);
    hdrPos += lastVarintLen;
    if (stopCol >= 0 && stCount > stopCol) break;
  }

  if (filterColIdx >= stCount) return null;

  let filterBodyPos = headerEnd;
  for (let i = 0; i < filterColIdx; i++) {
    filterBodyPos += serialTypeByteLen(serialTypesScratch[i]);
  }
  const filterVal = decodeSingleField(
    bytes,
    view,
    serialTypesScratch[filterColIdx],
    filterBodyPos,
    encoding
  );
  if (filterVal === null || !allowedKeys.has(filterVal)) {
    return null;
  }

  if (hasMask && maxNeededCol < 0) return [];

  const outLen = hasMask ? maxNeededCol + 1 : targetColCount > 0 ? targetColCount : stCount;
  const values = new Array<CellValue>(outLen);
  let bodyPos = headerEnd;
  const decodeCount = stCount < outLen ? stCount : outLen;
  for (let i = 0; i < decodeCount; i++) {
    const st = serialTypesScratch[i];
    if (hasMask && colMask[i] === 0) {
      bodyPos += serialTypeByteLen(st);
      values[i] = null;
      continue;
    }
    if (i === filterColIdx) {
      values[i] = filterVal;
      bodyPos += serialTypeByteLen(st);
    } else if (st === 0) {
      values[i] = null;
    } else if (st === 1) {
      values[i] = (bytes[bodyPos] << 24) >> 24;
      bodyPos += 1;
    } else if (st === 2) {
      values[i] = (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
      bodyPos += 2;
    } else if (st === 3) {
      values[i] =
        (((bytes[bodyPos] << 16) | (bytes[bodyPos + 1] << 8) | bytes[bodyPos + 2]) << 8) >> 8;
      bodyPos += 3;
    } else if (st === 4) {
      values[i] =
        (bytes[bodyPos] << 24) |
        (bytes[bodyPos + 1] << 16) |
        (bytes[bodyPos + 2] << 8) |
        bytes[bodyPos + 3];
      bodyPos += 4;
    } else if (st === 5) {
      values[i] = readSignedIntBE(bytes, view, bodyPos, 6);
      bodyPos += 6;
    } else if (st === 6) {
      values[i] = Number(view.getBigInt64(bodyPos, false));
      bodyPos += 8;
    } else if (st === 7) {
      values[i] = view.getFloat64(bodyPos, false);
      bodyPos += 8;
    } else if (st === 8) {
      values[i] = 0;
    } else if (st === 9) {
      values[i] = 1;
    } else if (st === 10 || st === 11) {
      values[i] = null;
    } else if (st >= 12 && (st & 1) === 0) {
      const len = (st - 12) >>> 1;
      values[i] = bytes.slice(bodyPos, bodyPos + len);
      bodyPos += len;
    } else if (st >= 13 && (st & 1) === 1) {
      const len = (st - 13) >>> 1;
      values[i] = decodeTextSlice(bytes, bodyPos, len, encoding);
      bodyPos += len;
    } else {
      values[i] = null;
    }
  }

  for (let i = decodeCount; i < outLen; i++) {
    values[i] = null;
  }

  if (
    rowidAliasIdx >= 0 &&
    rowidAliasIdx < outLen &&
    (!hasMask || colMask[rowidAliasIdx] === 1) &&
    values[rowidAliasIdx] === null
  ) {
    values[rowidAliasIdx] = rowid;
  }

  return values;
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
  maxNeededCol?: number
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
    allowedKeys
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
  allocateFreshRow = false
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

  const fixedOutLen = hasMask ? (maxNeededCol < 0 ? 0 : maxNeededCol + 1) : targetColCount;
  const sharedRowBuf = new Array<CellValue>(fixedOutLen > 0 ? fixedOutLen : 0);
  const filterOnRowid = hasFilter && filterColIdx === rowidAliasIdx;
  const stopCol = hasMask
    ? hasFilter && !filterOnRowid && filterColIdx > maxNeededCol
      ? filterColIdx
      : maxNeededCol
    : -1;
  const rowidNeeded =
    rowidAliasIdx >= 0 &&
    (fixedOutLen === 0 || rowidAliasIdx < fixedOutLen) &&
    (!hasMask || (rowidAliasIdx <= maxNeededCol && colMask[rowidAliasIdx] === 1));

  function visitPage(pageNum: number) {
    if (pageNum < 1) return;
    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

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
                const grown = new Int32Array(stBuf.length * 2);
                grown.set(stBuf);
                stBuf = serialTypesScratch = grown;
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
            const rowBuf = allocateFreshRow ? new Array<CellValue>(outLen) : sharedRowBuf;
            if (!allocateFreshRow && rowBuf.length !== outLen) rowBuf.length = outLen;
            let bodyPos = headerEnd;
            const decodeCount = stCount < outLen ? stCount : outLen;

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (st === 0) {
                rowBuf[c] = null;
              } else if (st === 1) {
                rowBuf[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                rowBuf[c] = (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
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
                      : UTF8_DECODER.decode(bytes.subarray(bodyPos, bodyPos + len));
                } else {
                  rowBuf[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                rowBuf[c] =
                  (((bytes[bodyPos] << 16) | (bytes[bodyPos + 1] << 8) | bytes[bodyPos + 2]) << 8) >> 8;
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
                rowBuf[c] = Number(view.getBigInt64(bodyPos, false));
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
            if (rowidNeeded && rowidAliasIdx < outLen && rowBuf[rowidAliasIdx] === null) {
              rowBuf[rowidAliasIdx] = rowid;
            }
            onRow(rowBuf, rowid);
          } else {
            const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
            const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
            onRow(decodeRecordAt(full, fullView, 0, encoding, targetColCount, rowidAliasIdx, rowid), rowid);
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

          if (filterOnRowid && !allowedKeys!.has(rowid)) continue;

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
                  const grown = new Int32Array(stBuf.length * 2);
                  grown.set(stBuf);
                  stBuf = serialTypesScratch = grown;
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
                  const grown = new Int32Array(stBuf.length * 2);
                  grown.set(stBuf);
                  stBuf = serialTypesScratch = grown;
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
                else if (st >= 12) fPos += (st - (st & 1 ? 13 : 12)) >>> 1;
              }
              const fSt = stBuf[filterColIdx];
              if (fSt === 0) {
                continue;
              } else if (fSt === 1) {
                preDecodedFilterVal = (bytes[fPos] << 24) >> 24;
              } else if (fSt === 2) {
                preDecodedFilterVal = (((bytes[fPos] << 8) | bytes[fPos + 1]) << 16) >> 16;
              } else if (fSt === 3) {
                preDecodedFilterVal =
                  (((bytes[fPos] << 16) | (bytes[fPos + 1] << 8) | bytes[fPos + 2]) << 8) >> 8;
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
                preDecodedFilterVal = decodeSingleField(bytes, view, fSt, fPos, encoding);
              }
              if (preDecodedFilterVal === null || !allowedKeys!.has(preDecodedFilterVal)) continue;
            }

            const outLen = fixedOutLen > 0 ? fixedOutLen : hasMask ? 0 : stCount;
            const rowBuf = allocateFreshRow ? new Array<CellValue>(outLen) : sharedRowBuf;
            if (!allocateFreshRow && rowBuf.length !== outLen) rowBuf.length = outLen;
            let bodyPos = headerEnd;
            const decodeCount = stCount < outLen ? stCount : outLen;

            for (let c = 0; c < decodeCount; c++) {
              const st = stBuf[c];
              if (hasMask && colMask[c] === 0) {
                if (st <= 4) bodyPos += st;
                else if (st === 5) bodyPos += 6;
                else if (st === 6 || st === 7) bodyPos += 8;
                else if (st >= 12) bodyPos += (st - (st & 1 ? 13 : 12)) >>> 1;
                rowBuf[c] = null;
                continue;
              }
              if (hasFilter && !filterOnRowid && c === filterColIdx) {
                rowBuf[c] = preDecodedFilterVal;
                if (st <= 4) bodyPos += st;
                else if (st === 5) bodyPos += 6;
                else if (st === 6 || st === 7) bodyPos += 8;
                else if (st >= 12) bodyPos += (st - (st & 1 ? 13 : 12)) >>> 1;
                continue;
              }
              if (st === 0) {
                rowBuf[c] = null;
              } else if (st === 1) {
                rowBuf[c] = (bytes[bodyPos] << 24) >> 24;
                bodyPos += 1;
              } else if (st === 2) {
                rowBuf[c] = (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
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
                      : UTF8_DECODER.decode(bytes.subarray(bodyPos, bodyPos + len));
                } else {
                  rowBuf[c] = decodeTextSlice(bytes, bodyPos, len, encoding);
                }
                bodyPos += len;
              } else if (st === 3) {
                rowBuf[c] =
                  (((bytes[bodyPos] << 16) | (bytes[bodyPos + 1] << 8) | bytes[bodyPos + 2]) << 8) >> 8;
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
                rowBuf[c] = Number(view.getBigInt64(bodyPos, false));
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
            if (rowidNeeded && rowidAliasIdx < outLen && rowBuf[rowidAliasIdx] === null) {
              rowBuf[rowidAliasIdx] = rowid;
            }
            onRow(rowBuf, rowid);
          } else {
            const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
            const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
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
                maxNeededCol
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
                  maxNeededCol
                ),
                rowid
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
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const cellPointerArrayStart = pageHeaderStart + 12;

      for (let i = 0; i < cellCount; i++) {
        const ptrOff = cellPointerArrayStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChildPage =
          ((bytes[cellPos] << 24) | (bytes[cellPos + 1] << 16) | (bytes[cellPos + 2] << 8) | bytes[cellPos + 3]) >>> 0;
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
  maxNeededCol?: number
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
    if (st === 3) return (((bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2]) << 8) >> 8;
    if (st === 4) {
      return (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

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
        if (key1IsRowid && !keySet1!.has(rowid)) continue;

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
                const grown = new Int32Array(stBuf.length * 2);
                grown.set(stBuf);
                stBuf = serialTypesScratch = grown;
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
                else if (st >= 12) p0 += (st - (st & 1 ? 13 : 12)) >>> 1;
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
                else if (st >= 12) p1 += (st - (st & 1 ? 13 : 12)) >>> 1;
              }
              const k1 = decodeKeyFast(stBuf[keyCol1], p1);
              if (k1 === null || !keySet1!.has(k1)) continue;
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
                maxNeededCol
              )
            );
          }
          if (!countTotal && matched >= endOffset) {
            done = true;
            return;
          }
        } else {
          const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
          const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
          const decoded = decodeRecordAt(
            full,
            fullView,
            0,
            encoding,
            targetColCount,
            rowidAliasIdx,
            rowid
          );
          if (!key0IsRowid) {
            const k0 = decoded[keyCol0];
            if (k0 === null || !keySet0.has(k0)) continue;
          }
          if (hasKey1 && !key1IsRowid) {
            const k1 = decoded[keyCol1];
            if (k1 === null || !keySet1!.has(k1)) continue;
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
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const cellPointerArrayStart = pageHeaderStart + 12;

      for (let i = 0; i < cellCount; i++) {
        if (done) return;
        const ptrOff = cellPointerArrayStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChildPage =
          ((bytes[cellPos] << 24) | (bytes[cellPos + 1] << 16) | (bytes[cellPos + 2] << 8) | bytes[cellPos + 3]) >>> 0;
        visitPage(leftChildPage);
      }

      if (!done) visitPage(rightMostChild);
    }
  }

  visitPage(rootPage);
  return { rows, totalMatched: matched };
}

/**
 * Traverses a Table B-Tree (interior 0x05 and leaf 0x0d pages) starting at `rootPage` (1-indexed).
 */
export function readTableBTree(bytes: Uint8Array, header: SqliteHeader, rootPage: number): BTreeRow[] {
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
        const cellRelOffset = view.getUint16(cellPointerArrayStart + i * 2, false);
        let pos = pageStart + cellRelOffset;

        const payloadSize = readVarintFast(bytes, pos);
        pos += lastVarintLen;
        const rowid = readVarintFast(bytes, pos);
        pos += lastVarintLen;

        if (payloadSize <= maxLocal) {
          rows.push({ rowid, values: decodeRecordAt(bytes, view, pos, header.textEncoding) });
        } else {
          const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
          const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
          rows.push({ rowid, values: decodeRecordAt(full, fullView, 0, header.textEncoding) });
        }
      }
    } else if (pageType === 0x05) {
      const rightMostChild = view.getUint32(pageHeaderStart + 8, false);
      const cellPointerArrayStart = pageHeaderStart + 12;

      for (let i = 0; i < cellCount; i++) {
        const cellRelOffset = view.getUint16(cellPointerArrayStart + i * 2, false);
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
  maxNeededCol?: number
): CellValue[] | null {
  if (rootPage < 1 || targetRowid < 0 || !Number.isSafeInteger(targetRowid)) return null;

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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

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
              maxNeededCol
            );
          }
          const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
          const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
          return decodeRecordAt(
            full,
            fullView,
            0,
            header.textEncoding,
            targetColCount,
            rowidAliasIdx,
            rowid,
            colMask,
            maxNeededCol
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
 * Counts total rows in a Table B-Tree by summing leaf page cellCounts without decoding payloads.
 */
export function countTableBTreeRows(bytes: Uint8Array, header: SqliteHeader, rootPage: number): number {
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x0d) {
      count += cellCount;
    } else if (pageType === 0x05) {
      if (visitedInterior.has(pageNum)) return;
      visitedInterior.add(pageNum);
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const cellPointerArrayStart = pageHeaderStart + 12;
      for (let i = 0; i < cellCount; i++) {
        const ptrOff = cellPointerArrayStart + (i << 1);
        const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
        const leftChildPage =
          ((bytes[cellPos] << 24) | (bytes[cellPos + 1] << 16) | (bytes[cellPos + 2] << 8) | bytes[cellPos + 3]) >>> 0;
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
  limit: number
): { rows: BTreeRow[]; totalRows: number } {
  const rows: BTreeRow[] = [];
  let seen = 0;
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
      const pageEnd = seen + cellCount;
      if (pageEnd > offset && seen < offset + limit) {
        const startIdx = Math.max(0, offset - seen);
        const endIdx = Math.min(cellCount, offset + limit - seen);
        const cellPointerArrayStart = pageHeaderStart + 8;

        for (let i = startIdx; i < endIdx; i++) {
          const cellRelOffset = view.getUint16(cellPointerArrayStart + i * 2, false);
          let pos = pageStart + cellRelOffset;

          const payloadSize = readVarintFast(bytes, pos);
          pos += lastVarintLen;
          const rowid = readVarintFast(bytes, pos);
          pos += lastVarintLen;

          if (payloadSize <= maxLocal) {
            rows.push({ rowid, values: decodeRecordAt(bytes, view, pos, header.textEncoding) });
          } else {
            const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
            const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
            rows.push({ rowid, values: decodeRecordAt(full, fullView, 0, header.textEncoding) });
          }
        }
      }
      seen = pageEnd;
    } else if (pageType === 0x05) {
      const rightMostChild = view.getUint32(pageHeaderStart + 8, false);
      const cellPointerArrayStart = pageHeaderStart + 12;
      for (let i = 0; i < cellCount; i++) {
        const cellRelOffset = view.getUint16(cellPointerArrayStart + i * 2, false);
        const leftChildPage = view.getUint32(pageStart + cellRelOffset, false);
        visitPage(leftChildPage);
      }
      visitPage(rightMostChild);
    }
  }

  visitPage(rootPage);
  return { rows, totalRows: seen };
}

/**
 * Reads sqlite_master from page 1.
 */
export function readSqliteMaster(bytes: Uint8Array, header: SqliteHeader): MasterRow[] {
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
 * Splits a comma-separated SQL definition list at top-level parentheses/quotes.
 */
function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" && !inDouble && !inBacktick) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
      current += ch;
    } else if (ch === '`' && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
      current += ch;
    } else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '(') {
        depth++;
        current += ch;
      } else if (ch === ')') {
        depth--;
        current += ch;
      } else if (ch === ',' && depth === 0) {
        parts.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    } else {
      current += ch;
    }
  }

  if (current.trim()) {
    parts.push(current.trim());
  }
  return parts;
}

function unquoteIdent(token: string): string {
  const trimmed = token.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

/**
 * Parses column definitions from a CREATE TABLE statement.
 */
export function parseCreateTableColumns(createSql: string | null): ColumnInfo[] {
  if (!createSql) return [];

  // Strip SQL comments
  const cleaned = createSql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');

  const openIdx = cleaned.indexOf('(');
  const closeIdx = cleaned.lastIndexOf(')');
  if (openIdx === -1 || closeIdx === -1 || closeIdx <= openIdx) return [];

  const body = cleaned.slice(openIdx + 1, closeIdx);
  const parts = splitTopLevelCommas(body);

  const columns: ColumnInfo[] = [];
  const tableLevelPkCols = new Set<string>();

  for (const part of parts) {
    const upper = part.trim().toUpperCase();
    if (
      upper.startsWith('PRIMARY KEY') ||
      upper.startsWith('CONSTRAINT') ||
      upper.startsWith('FOREIGN KEY') ||
      upper.startsWith('UNIQUE') ||
      upper.startsWith('CHECK')
    ) {
      const pkMatch = part.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
      if (pkMatch) {
        for (const colToken of pkMatch[1].split(',')) {
          const colName = unquoteIdent(colToken.trim().split(/\s+/)[0]);
          tableLevelPkCols.add(colName.toLowerCase());
        }
      }
      continue;
    }

    // Parse column name (quoted or bare)
    const nameMatch = part.match(/^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*([\s\S]*)$/);
    if (!nameMatch) continue;

    const colName = unquoteIdent(nameMatch[1]);
    const rest = (nameMatch[2] ?? '').trim();

    // Extract type up to first constraint keyword
    const typeMatch = rest.match(
      /^([A-Za-z0-9_]+(?:\s+[A-Za-z0-9_]+)?(?:\s*\([^)]*\))?)?/i
    );
    let colType = '';
    const constraintKeywords = new Set([
      'PRIMARY',
      'NOT',
      'NULL',
      'UNIQUE',
      'CHECK',
      'DEFAULT',
      'COLLATE',
      'REFERENCES',
      'GENERATED',
      'AS',
      'CONSTRAINT',
    ]);

    if (typeMatch && typeMatch[1]) {
      const tokens = typeMatch[1].trim().split(/\s+/);
      const validTokens: string[] = [];
      for (const tok of tokens) {
        if (constraintKeywords.has(tok.toUpperCase())) break;
        validTokens.push(tok);
      }
      colType = validTokens.join(' ');
    }

    const notnull = /\bNOT\s+NULL\b/i.test(rest);
    const pk = /\bPRIMARY\s+KEY\b/i.test(rest);
    const autoincrement = /\bAUTOINCREMENT\b/i.test(rest);

    let dflt: string | null = null;
    const defaultKwMatch = /\bDEFAULT\s+/i.exec(rest);
    if (defaultKwMatch) {
      const afterDef = rest.slice(defaultKwMatch.index + defaultKwMatch[0].length);
      if (afterDef.startsWith('(')) {
        const endParen = findMatchingParen(afterDef, 0);
        dflt = endParen !== -1 ? afterDef.slice(0, endParen + 1) : afterDef.split(/\s+/)[0];
      } else {
        const m = afterDef.match(/^('(?:''|[^'])*'|[^\s,]+)/);
        if (m) dflt = m[1];
      }
    }

    let generatedExpr: string | undefined;
    let generatedStored: boolean | undefined;
    const genMatch = /\b(?:GENERATED\s+ALWAYS\s+)?AS\s*\(/i.exec(rest);
    if (genMatch) {
      const parenStart = genMatch.index + genMatch[0].length - 1;
      const parenEnd = findMatchingParen(rest, parenStart);
      if (parenEnd !== -1) {
        generatedExpr = rest.slice(parenStart + 1, parenEnd).trim();
        const tail = rest.slice(parenEnd + 1).trim().toUpperCase();
        generatedStored = tail.startsWith('STORED');
      }
    }

    const restNoStrings = rest.replace(/'(?:''|[^'])*'/g, "''");
    const collateMatch = restNoStrings.match(/\bCOLLATE\s+(BINARY|NOCASE|RTRIM)\b/i);
    const colInfo: ColumnInfo = {
      cid: columns.length,
      name: colName,
      type: colType.toUpperCase() || 'ANY',
      notnull,
      dflt_value: dflt,
      pk,
    };
    if (collateMatch) {
      colInfo.collation = collateMatch[1].toUpperCase() as ColumnInfo['collation'];
    }
    if (autoincrement) colInfo.autoincrement = true;
    if (generatedExpr !== undefined) {
      colInfo.generatedExpr = generatedExpr;
      colInfo.generatedStored = generatedStored;
    }

    columns.push(colInfo);
  }

  for (const col of columns) {
    if (tableLevelPkCols.has(col.name.toLowerCase())) {
      col.pk = true;
    }
  }

  return columns;
}

function findMatchingParen(str: string, openIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (inSingle) {
      if (ch === "'") {
        if (str[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (str[i + 1] === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export type ForeignKeyAction = 'NO ACTION' | 'RESTRICT' | 'SET NULL' | 'SET DEFAULT' | 'CASCADE';

export interface ForeignKeyConstraint {
  columns: string[];
  refTable: string;
  refColumns?: string[];
  onDelete: ForeignKeyAction;
  onUpdate: ForeignKeyAction;
}

export interface TableConstraints {
  primaryKey: string[];
  uniqueGroups: string[][];
  checks: string[];
  foreignKeys: ForeignKeyConstraint[];
}

function parseFkActions(clause: string): { onDelete: ForeignKeyAction; onUpdate: ForeignKeyAction } {
  const parseAct = (raw: string | undefined): ForeignKeyAction => {
    if (!raw) return 'NO ACTION';
    const u = raw.replace(/\s+/g, ' ').trim().toUpperCase();
    if (u === 'CASCADE' || u === 'RESTRICT' || u === 'SET NULL' || u === 'SET DEFAULT' || u === 'NO ACTION') {
      return u;
    }
    return 'NO ACTION';
  };
  const delMatch = clause.match(/\bON\s+DELETE\s+(SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION|RESTRICT|CASCADE)\b/i);
  const updMatch = clause.match(/\bON\s+UPDATE\s+(SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION|RESTRICT|CASCADE)\b/i);
  return {
    onDelete: parseAct(delMatch?.[1]),
    onUpdate: parseAct(updMatch?.[1]),
  };
}

export function parseTableConstraints(createSql: string | null): TableConstraints {
  const result: TableConstraints = {
    primaryKey: [],
    uniqueGroups: [],
    checks: [],
    foreignKeys: [],
  };
  if (!createSql) return result;

  const cleaned = createSql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const openIdx = cleaned.indexOf('(');
  const closeIdx = cleaned.lastIndexOf(')');
  if (openIdx === -1 || closeIdx === -1 || closeIdx <= openIdx) return result;

  const body = cleaned.slice(openIdx + 1, closeIdx);
  const parts = splitTopLevelCommas(body);

  const parseColList = (raw: string): string[] =>
    raw.split(',').map((t) => unquoteIdent(t.trim().split(/\s+/)[0])).filter(Boolean);

  for (const rawPart of parts) {
    let part = rawPart.trim();
    const upper = part.toUpperCase();
    const isTableConstraint =
      upper.startsWith('PRIMARY KEY') ||
      upper.startsWith('CONSTRAINT') ||
      upper.startsWith('FOREIGN KEY') ||
      upper.startsWith('UNIQUE') ||
      upper.startsWith('CHECK');

    if (isTableConstraint) {
      part = part.replace(/^CONSTRAINT\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s+/i, '').trim();
      const u = part.toUpperCase();
      if (u.startsWith('PRIMARY KEY')) {
        const m = part.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
        if (m) result.primaryKey = parseColList(m[1]);
      } else if (u.startsWith('UNIQUE')) {
        const m = part.match(/UNIQUE\s*\(([^)]+)\)/i);
        if (m) result.uniqueGroups.push(parseColList(m[1]));
      } else if (u.startsWith('CHECK')) {
        const pStart = part.indexOf('(');
        if (pStart !== -1) {
          const pEnd = findMatchingParen(part, pStart);
          if (pEnd !== -1) result.checks.push(part.slice(pStart + 1, pEnd).trim());
        }
      } else if (u.startsWith('FOREIGN KEY')) {
        const m = part.match(
          /FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)(?:\s*\(([^)]+)\))?([\s\S]*)/i
        );
        if (m) {
          const { onDelete, onUpdate } = parseFkActions(m[4] ?? '');
          result.foreignKeys.push({
            columns: parseColList(m[1]),
            refTable: unquoteIdent(m[2]),
            refColumns: m[3] ? parseColList(m[3]) : undefined,
            onDelete,
            onUpdate,
          });
        }
      }
      continue;
    }

    // Column-level constraints
    const nameMatch = part.match(/^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*([\s\S]*)$/);
    if (!nameMatch) continue;
    const colName = unquoteIdent(nameMatch[1]);
    const rest = (nameMatch[2] ?? '').trim();

    if (/\bPRIMARY\s+KEY\b/i.test(rest) && result.primaryKey.length === 0) {
      result.primaryKey = [colName];
    }
    if (/\bUNIQUE\b/i.test(rest)) {
      result.uniqueGroups.push([colName]);
    }
    // Extract all CHECK (...) clauses on this column
    const checkRegex = /\bCHECK\s*\(/gi;
    let cm: RegExpExecArray | null;
    while ((cm = checkRegex.exec(rest)) !== null) {
      const pStart = cm.index + cm[0].length - 1;
      const pEnd = findMatchingParen(rest, pStart);
      if (pEnd !== -1) {
        result.checks.push(rest.slice(pStart + 1, pEnd).trim());
      }
    }
    // Extract REFERENCES ...
    const refMatch = rest.match(
      /\bREFERENCES\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)(?:\s*\(([^)]+)\))?([\s\S]*)/i
    );
    if (refMatch) {
      const { onDelete, onUpdate } = parseFkActions(refMatch[3] ?? '');
      result.foreignKeys.push({
        columns: [colName],
        refTable: unquoteIdent(refMatch[1]),
        refColumns: refMatch[2] ? parseColList(refMatch[2]) : undefined,
        onDelete,
        onUpdate,
      });
    }
  }

  return result;
}

function readIndexOverflowPayload(
  bytes: Uint8Array,
  view: DataView,
  header: SqliteHeader,
  payloadOffset: number,
  payloadSize: number
): Uint8Array {
  const U = header.usablePageSize;
  const X = Math.floor(((U - 12) * 64) / 255) - 23;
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

function compareIndexKey(a: CellValue, b: CellValue): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const aRank = typeof a === 'number' ? 1 : typeof a === 'string' ? 2 : 3;
  const bRank = typeof b === 'number' ? 1 : typeof b === 'string' ? 2 : 3;
  if (aRank !== bRank) return aRank < bRank ? -1 : 1;
  if (aRank === 1) return (a as number) < (b as number) ? -1 : 1;
  if (aRank === 2) return (a as string) < (b as string) ? -1 : 1;
  const ba = a as Uint8Array;
  const bb = b as Uint8Array;
  const minLen = ba.length < bb.length ? ba.length : bb.length;
  for (let i = 0; i < minLen; i++) {
    if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1;
  }
  return ba.length < bb.length ? -1 : ba.length > bb.length ? 1 : 0;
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
  maxRowids = 5000
): number[] | null {
  if (indexRootPage < 1 || targetKey === null) return null;

  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const encoding = header.textEncoding;
  const maxLocalIndex = Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRowids: number[] = [];
  const visited = new Set<number>();
  let aborted = false;

  function readCellKey(payloadStart: number, payloadSize: number): CellValue {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      const hdrPos = payloadStart + lastVarintLen;
      const st0 = readVarintFast(bytes, hdrPos);
      return decodeSingleField(bytes, view, st0, payloadStart + headerSize, encoding);
    }
    const full = readIndexOverflowPayload(bytes, view, header, payloadStart, payloadSize);
    const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
    const headerSize = readVarintFast(full, 0);
    const st0 = readVarintFast(full, lastVarintLen);
    return decodeSingleField(full, fullView, st0, headerSize, encoding);
  }

  function readCellRowid(payloadStart: number, payloadSize: number): number | null {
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
        encoding
      );
      return typeof rowidVal === 'number' ? rowidVal : null;
    }
    const full = readIndexOverflowPayload(bytes, view, header, payloadStart, payloadSize);
    const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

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
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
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
          const nextCellPos = pageStart + ((bytes[nextPtrOff] << 8) | bytes[nextPtrOff + 1]);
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
 * Extracts the leading ascending column name from a CREATE INDEX statement,
 * or from a table's PRIMARY KEY definition for `sqlite_autoindex_<table>_1`.
 * Returns null for partial, DESC, expression, or unsupported indexes.
 */
export function parseIndexLeadingColumn(
  indexRow: MasterRow,
  tableSql: string | null
): string | null {
  if (indexRow.sql) {
    const cleaned = indexRow.sql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ');
    // Skip partial indexes (WHERE ...)
    const openIdx = cleaned.indexOf('(');
    const closeIdx = cleaned.lastIndexOf(')');
    if (openIdx === -1 || closeIdx <= openIdx) return null;
    if (/\bWHERE\b/i.test(cleaned.slice(closeIdx + 1))) return null;
    const parts = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx));
    if (parts.length === 0) return null;
    const first = parts[0].trim();
    if (/\bDESC\b/i.test(first) || /\bCOLLATE\b/i.test(first)) return null;
    const m = first.match(/^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\s+ASC)?$/i);
    if (!m) return null;
    return unquoteIdent(m[1]);
  }

  // sqlite_autoindex_<table>_1 -> PRIMARY KEY index
  if (indexRow.name.endsWith('_1') && tableSql) {
    if (/\bWITHOUT\s+ROWID\b/i.test(tableSql)) return null;
    const cleaned = tableSql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ');
    const openIdx = cleaned.indexOf('(');
    const closeIdx = cleaned.lastIndexOf(')');
    if (openIdx === -1 || closeIdx <= openIdx) return null;
    const parts = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx));

    // Check table-level PRIMARY KEY (col1, ...)
    for (const part of parts) {
      const pkMatch = part.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
      if (pkMatch) {
        const firstCol = pkMatch[1].split(',')[0].trim();
        if (/\bDESC\b/i.test(firstCol) || /\bCOLLATE\b/i.test(firstCol)) return null;
        const m = firstCol.match(/^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\s+ASC)?$/i);
        return m ? unquoteIdent(m[1]) : null;
      }
    }

    // Check inline column-level PRIMARY KEY (non-INTEGER PK)
    for (const part of parts) {
      if (/\bPRIMARY\s+KEY\b/i.test(part)) {
        if (/\bDESC\b/i.test(part) || /\bCOLLATE\b/i.test(part)) return null;
        const m = part.match(/^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)/);
        return m ? unquoteIdent(m[1]) : null;
      }
    }
  }

  return null;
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
  limit: number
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
    }
  );

  return { rows: pageRows, rowIndices: pageRowIndices, totalRows: totalMatched };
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
  maxRows = 10000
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const ptrStart = pageHeaderStart + 12;

      let firstIdx = 0;
      if (minRowid !== null && cellCount > 0) {
        let lo = 0;
        let hi = cellCount - 1;
        firstIdx = cellCount;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const ptrOff = ptrStart + (mid << 1);
          const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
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
            maxNeededCol
          );
        } else {
          const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
          const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
          row = decodeRecordAt(
            full,
            fullView,
            0,
            encoding,
            targetColCount,
            rowidAliasIdx,
            rowid,
            colMask,
            maxNeededCol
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
  maxRowids = 5000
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
  const maxLocalIndex = Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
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
      return decodeSingleField(bytes, view, st0, payloadStart + headerSize, encoding);
    }
    const full = readIndexOverflowPayload(bytes, view, header, payloadStart, payloadSize);
    const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
    const headerSize = readVarintFast(full, 0);
    const st0 = readVarintFast(full, lastVarintLen);
    return decodeSingleField(full, fullView, st0, headerSize, encoding);
  }

  function readCellRowid(payloadStart: number, payloadSize: number): number | null {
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
        encoding
      );
      return typeof rowidVal === 'number' ? rowidVal : null;
    }
    const full = readIndexOverflowPayload(bytes, view, header, payloadStart, payloadSize);
    const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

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
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const ptrStart = pageHeaderStart + 12;

      let firstIdx = 0;
      if (cellCount > 0) {
        let lo = 0;
        let hi = cellCount - 1;
        firstIdx = cellCount;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const ptrOff = ptrStart + (mid << 1);
          const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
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
  filterMaxNeededCol?: number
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

  // Parallel arrays for the size-K max-heap (worst element at index 0)
  const heapVals = new Array<CellValue>(k);
  const heapRowids = new Float64Array(k);
  const heapRowIndices = new Int32Array(k);
  let heapSize = 0;
  let totalRows = 0;

  function isWorse(va: CellValue, ia: number, vb: CellValue, ib: number): boolean {
    if (va !== vb) {
      if (va === null) return desc;
      if (vb === null) return !desc;
      let cmp = 0;
      if (typeof va === 'number' && typeof vb === 'number') {
        cmp = va < vb ? -1 : 1;
      } else if (typeof va === 'string' && typeof vb === 'string') {
        cmp = va < vb ? -1 : 1;
      } else {
        const sa = String(va);
        const sb = String(vb);
        cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
      }
      const ordered = desc ? -cmp : cmp;
      return ordered > 0;
    }
    return ia > ib;
  }

  function siftUp(idx: number) {
    const val = heapVals[idx];
    const rid = heapRowids[idx];
    const rIdx = heapRowIndices[idx];
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (isWorse(val, rIdx, heapVals[parent], heapRowIndices[parent])) {
        heapVals[idx] = heapVals[parent];
        heapRowids[idx] = heapRowids[parent];
        heapRowIndices[idx] = heapRowIndices[parent];
        idx = parent;
      } else {
        break;
      }
    }
    heapVals[idx] = val;
    heapRowids[idx] = rid;
    heapRowIndices[idx] = rIdx;
  }

  function siftDown(idx: number) {
    const val = heapVals[idx];
    const rid = heapRowids[idx];
    const rIdx = heapRowIndices[idx];
    const half = heapSize >> 1;
    while (idx < half) {
      let child = (idx << 1) + 1;
      const right = child + 1;
      if (
        right < heapSize &&
        isWorse(heapVals[right], heapRowIndices[right], heapVals[child], heapRowIndices[child])
      ) {
        child = right;
      }
      if (isWorse(heapVals[child], heapRowIndices[child], val, rIdx)) {
        heapVals[idx] = heapVals[child];
        heapRowids[idx] = heapRowids[child];
        heapRowIndices[idx] = heapRowIndices[child];
        idx = child;
      } else {
        break;
      }
    }
    heapVals[idx] = val;
    heapRowids[idx] = rid;
    heapRowIndices[idx] = rIdx;
  }

  const hasSearch = queryLower !== undefined && queryLower !== '';
  const canMatchNumber = hasSearch ? /^[0-9.+\-e]+$/.test(queryLower!) : false;
  const activeColMask = hasSearch ? undefined : (filterColMask ?? colMask);
  const activeMaxCol = hasSearch ? undefined : (filterMaxNeededCol !== undefined ? filterMaxNeededCol : maxNeededCol);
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
            if (canMatchNumber && String(cell).includes(queryLower!)) {
              matched = true;
              break;
            }
          } else if (typeof cell === 'string') {
            if (cell.toLowerCase().includes(queryLower!)) {
              matched = true;
              break;
            }
          }
        }
        if (!matched) return;
      }
      totalRows++;
      const val = row[sortColIdx];
      if (heapSize < k) {
        heapVals[heapSize] = val;
        heapRowids[heapSize] = rowid;
        heapRowIndices[heapSize] = rIdx;
        siftUp(heapSize++);
      } else if (isWorse(heapVals[0], heapRowIndices[0], val, rIdx)) {
        heapVals[0] = val;
        heapRowids[0] = rowid;
        heapRowIndices[0] = rIdx;
        siftDown(0);
      }
    },
    activeColMask,
    activeMaxCol
  );

  // Sort the <= K heap items in ascending order (best first)
  const order = new Array<number>(heapSize);
  for (let i = 0; i < heapSize; i++) order[i] = i;
  order.sort((a, b) => {
    const va = heapVals[a];
    const vb = heapVals[b];
    if (va !== vb) {
      if (va === null) return desc ? 1 : -1;
      if (vb === null) return desc ? -1 : 1;
      let cmp = 0;
      if (typeof va === 'number' && typeof vb === 'number') {
        cmp = va < vb ? -1 : 1;
      } else if (typeof va === 'string' && typeof vb === 'string') {
        cmp = va < vb ? -1 : 1;
      } else {
        const sa = String(va);
        const sb = String(vb);
        cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
      }
      return desc ? -cmp : cmp;
    }
    return heapRowIndices[a] - heapRowIndices[b];
  });

  const end = Math.min(offset + limit, heapSize);
  const count = Math.max(0, end - offset);
  const rows = new Array<CellValue[]>(count);
  const rowIndices = new Array<number>(count);

  for (let i = 0; i < count; i++) {
    const slot = order[offset + i];
    rowIndices[i] = heapRowIndices[slot];
    const fullRow = findRowByRowid(
      bytes,
      header,
      rootPage,
      heapRowids[slot],
      targetColCount,
      rowidAliasIdx
    );
    rows[i] = fullRow ?? new Array<CellValue>(targetColCount).fill(null);
  }

  return { rows, rowIndices, totalRows };
}

/**
 * O(log N) Table B-Tree MIN/MAX rowid lookup (interior 0x05 / leaf 0x0d pages).
 * Returns `null` if the table is empty, or `undefined` if traversal hits an unexpected structure.
 */
export function findTableRowidExtreme(
  bytes: Uint8Array,
  header: SqliteHeader,
  rootPage: number,
  isMax: boolean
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const ptrStart = pageHeaderStart + 12;

      if (isMax) {
        const res = traverse(rightMostChild);
        if (res !== null) return res;
        for (let i = cellCount - 1; i >= 0; i--) {
          const ptrOff = ptrStart + (i << 1);
          const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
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
          const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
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
 * O(log N) Secondary Index B-Tree MIN/MAX non-NULL key lookup (interior 0x02 / leaf 0x0a pages).
 * Returns `null` if the index is empty or all keys are NULL, or `undefined` on unsupported structure.
 */
export function findIndexKeyExtreme(
  bytes: Uint8Array,
  header: SqliteHeader,
  indexRootPage: number,
  isMax: boolean
): CellValue | undefined {
  if (indexRootPage < 1) return undefined;
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const encoding = header.textEncoding;
  const maxLocalIndex = Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visited = new Set<number>();

  function readCellKey(payloadStart: number, payloadSize: number): CellValue {
    if (payloadSize <= maxLocalIndex) {
      const headerSize = readVarintFast(bytes, payloadStart);
      const hdrPos = payloadStart + lastVarintLen;
      const st0 = readVarintFast(bytes, hdrPos);
      return decodeSingleField(bytes, view, st0, payloadStart + headerSize, encoding);
    }
    const full = readIndexOverflowPayload(bytes, view, header, payloadStart, payloadSize);
    const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x02) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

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
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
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
  limit: number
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
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

    if (pageType === 0x05) {
      const rmOff = pageHeaderStart + 8;
      const rightMostChild =
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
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
            decodeRecordAt(bytes, view, pos, encoding, targetColCount, rowidAliasIdx, rowid)
          );
        } else {
          const full = readOverflowPayload(bytes, view, header, pos, payloadSize);
          const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
          outRows.push(
            decodeRecordAt(full, fullView, 0, encoding, targetColCount, rowidAliasIdx, rowid)
          );
        }
      }
    }
  }

  traverse(rootPage);
  return outRows;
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
  limit: number
): number[] | null {
  if (indexRootPage < 1 || limit <= 0) return [];
  const pageSize = header.pageSize;
  const byteLen = bytes.byteLength;
  const encoding = header.textEncoding;
  const maxLocalIndex = Math.floor(((header.usablePageSize - 12) * 64) / 255) - 23;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outRowids: number[] = [];
  const visited = new Set<number>();
  let skipped = 0;
  let aborted = false;

  function readCellRowid(payloadStart: number, payloadSize: number): number | null {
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
        encoding
      );
      return typeof rowidVal === 'number' ? rowidVal : null;
    }
    const full = readIndexOverflowPayload(bytes, view, header, payloadStart, payloadSize);
    const fullView = new DataView(full.buffer, full.byteOffset, full.byteLength);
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
    if (aborted || outRowids.length >= limit || pageNum < 1 || visited.has(pageNum)) return;
    visited.add(pageNum);

    const pageStart = (pageNum - 1) * pageSize;
    if (pageStart >= byteLen) return;

    const pageHeaderStart = pageStart + (pageNum === 1 ? 100 : 0);
    const pageType = bytes[pageHeaderStart];
    const cellCount = (bytes[pageHeaderStart + 3] << 8) | bytes[pageHeaderStart + 4];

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
        for (let i = startIdx; i < cellCount && outRowids.length < limit && !aborted; i++) {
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
        for (let i = startIdx; i >= 0 && outRowids.length < limit && !aborted; i--) {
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
        ((bytes[rmOff] << 24) | (bytes[rmOff + 1] << 16) | (bytes[rmOff + 2] << 8) | bytes[rmOff + 3]) >>> 0;
      const ptrStart = pageHeaderStart + 12;

      if (!desc) {
        for (let i = 0; i < cellCount && outRowids.length < limit && !aborted; i++) {
          const ptrOff = ptrStart + (i << 1);
          const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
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
        for (let i = cellCount - 1; i >= 0 && outRowids.length < limit && !aborted; i--) {
          const ptrOff = ptrStart + (i << 1);
          const cellPos = pageStart + ((bytes[ptrOff] << 8) | bytes[ptrOff + 1]);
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

/**
 * Checks if a column is a SQLite ROWID alias (single INTEGER PRIMARY KEY).
 */
export function getRowidAliasIndex(columns: ColumnInfo[]): number {
  const pkCols = columns.filter((c) => c.pk);
  if (pkCols.length !== 1) return -1;
  const pk = pkCols[0];
  if (pk.type.toUpperCase() === 'INTEGER') {
    return pk.cid;
  }
  return -1;
}
