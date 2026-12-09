import type { CellValue } from '../core/types';
import { UTF8_DECODER, UTF8_ENCODER } from '../core/values';
import type { SqliteHeader } from './types';
import { encodeVarint, lastVarintLen, readSignedIntBE, readVarintFast, writeSignedIntBE } from './varint';

const UTF16LE_DECODER = new TextDecoder('utf-16le');
const UTF16BE_DECODER = new TextDecoder('utf-16be');

export let serialTypesScratch = new Int32Array(256);

export function ensureSerialTypesScratch(minSize: number): Int32Array<ArrayBuffer> {
  if (minSize >= serialTypesScratch.length) {
    const grown = new Int32Array(serialTypesScratch.length * 2);
    grown.set(serialTypesScratch);
    serialTypesScratch = grown;
  }
  return serialTypesScratch;
}

export function decodeTextSlice(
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

export function serialTypeByteLen(st: number): number {
  if (st <= 4) return st;
  if (st === 5) return 6;
  if (st === 6 || st === 7) return 8;
  if (st <= 11) return 0;
  return (st - (st & 1 ? 13 : 12)) >>> 1;
}

export function decodeSingleField(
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

export function decodeRecordAt(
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

export function decodeRecordAtFiltered(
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
 * Encodes an array of CellValues into SQLite's binary record format.
 */
export function encodeRecord(values: CellValue[]): Uint8Array {
  const serialTypes: number[] = [];
  const bodyChunks: Uint8Array[] = [];

  for (const val of values) {
    if (val === null || val === undefined) {
      serialTypes.push(0);
    } else if (val instanceof Uint8Array) {
      serialTypes.push(12 + val.byteLength * 2);
      bodyChunks.push(val);
    } else if (typeof val === 'number') {
      if (Number.isInteger(val) && Number.isSafeInteger(val)) {
        if (val === 0) {
          serialTypes.push(8);
        } else if (val === 1) {
          serialTypes.push(9);
        } else if (val >= -128 && val <= 127) {
          serialTypes.push(1);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 1));
        } else if (val >= -32768 && val <= 32767) {
          serialTypes.push(2);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 2));
        } else if (val >= -8388608 && val <= 8388607) {
          serialTypes.push(3);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 3));
        } else if (val >= -2147483648 && val <= 2147483647) {
          serialTypes.push(4);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 4));
        } else if (val >= -140737488355328 && val <= 140737488355327) {
          serialTypes.push(5);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 6));
        } else {
          serialTypes.push(6);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 8));
        }
      } else {
        serialTypes.push(7);
        const buf = new ArrayBuffer(8);
        new DataView(buf).setFloat64(0, val, false);
        bodyChunks.push(new Uint8Array(buf));
      }
    } else {
      const encoded = UTF8_ENCODER.encode(String(val));
      serialTypes.push(13 + encoded.byteLength * 2);
      bodyChunks.push(encoded);
    }
  }

  const serialTypeBytes = serialTypes.map(encodeVarint);
  const stTotalLen = serialTypeBytes.reduce((sum, b) => sum + b.byteLength, 0);

  // Header size includes its own varint length
  let headerSize = stTotalLen + 1;
  while (encodeVarint(headerSize).byteLength + stTotalLen !== headerSize) {
    headerSize = encodeVarint(headerSize).byteLength + stTotalLen;
  }
  const headerSizeBytes = encodeVarint(headerSize);
  const bodyTotalLen = bodyChunks.reduce((sum, b) => sum + b.byteLength, 0);

  const out = new Uint8Array(headerSize + bodyTotalLen);
  let offset = 0;
  out.set(headerSizeBytes, offset);
  offset += headerSizeBytes.byteLength;

  for (const st of serialTypeBytes) {
    out.set(st, offset);
    offset += st.byteLength;
  }

  for (const chunk of bodyChunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}
