import type { CellValue } from '../core/types';
import { UTF8_DECODER, UTF8_ENCODER } from '../core/values';
import type { SqliteHeader } from './types';
import {
  encodeVarint,
  lastVarintLen,
  readSignedIntBE,
  readVarintFast,
} from './varint';

const UTF16LE_DECODER = new TextDecoder('utf-16le');
const UTF16BE_DECODER = new TextDecoder('utf-16be');

export let serialTypesScratch = new Int32Array(256);

export function ensureSerialTypesScratch(
  minSize: number,
): Int32Array<ArrayBuffer> {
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
  encoding: SqliteHeader['textEncoding'],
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

const MIN_SAFE_BIGINT = -9007199254740991n;
const MAX_SAFE_BIGINT = 9007199254740991n;

export function decodeInt64Cell(
  view: DataView,
  bodyPos: number,
): number | bigint {
  const v = view.getBigInt64(bodyPos, false);
  return v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT ? Number(v) : v;
}

export function decodeSingleField(
  bytes: Uint8Array,
  view: DataView,
  st: number,
  bodyPos: number,
  encoding: SqliteHeader['textEncoding'],
): CellValue {
  if (st === 0) return null;
  if (st === 1) return (bytes[bodyPos] << 24) >> 24;
  if (st === 2)
    return (((bytes[bodyPos] << 8) | bytes[bodyPos + 1]) << 16) >> 16;
  if (st === 3) {
    return (
      (((bytes[bodyPos] << 16) |
        (bytes[bodyPos + 1] << 8) |
        bytes[bodyPos + 2]) <<
        8) >>
      8
    );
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
  if (st === 6) return decodeInt64Cell(view, bodyPos);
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
  maxNeededCol?: number,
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

  const decodeCount = Math.min(stCount, outLen);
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
        (((bytes[bodyPos] << 16) |
          (bytes[bodyPos + 1] << 8) |
          bytes[bodyPos + 2]) <<
          8) >>
        8;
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
      values[i] = decodeInt64Cell(view, bodyPos);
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
export function decodeRecord(
  payload: Uint8Array,
  encoding: SqliteHeader['textEncoding'],
): CellValue[] {
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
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
  maxNeededCol?: number,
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
      maxNeededCol,
    );
  }

  const headerSize = readVarintFast(bytes, baseOffset);
  let hdrPos = baseOffset + lastVarintLen;
  const headerEnd = baseOffset + headerSize;

  const hasMask = colMask !== undefined && maxNeededCol !== undefined;
  const stopCol = hasMask ? Math.max(filterColIdx, maxNeededCol) : -1;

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
    encoding,
  );
  if (filterVal === null || !allowedKeys.has(filterVal)) {
    return null;
  }

  if (hasMask && maxNeededCol < 0) return [];

  const outLen = hasMask
    ? maxNeededCol + 1
    : targetColCount > 0
      ? targetColCount
      : stCount;
  const values = new Array<CellValue>(outLen);
  let bodyPos = headerEnd;
  const decodeCount = Math.min(stCount, outLen);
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
        (((bytes[bodyPos] << 16) |
          (bytes[bodyPos + 1] << 8) |
          bytes[bodyPos + 2]) <<
          8) >>
        8;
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
      values[i] = decodeInt64Cell(view, bodyPos);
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

export function varintByteLen(n: number): number {
  if (n >= 0) {
    if (n < 0x80) return 1;
    if (n < 0x4000) return 2;
    if (n < 0x200000) return 3;
    if (n < 0x10000000) return 4;
  }
  return encodeVarint(n).byteLength;
}

export function writeVarintInto(
  buf: Uint8Array,
  offset: number,
  n: number,
): number {
  if (n >= 0) {
    if (n < 0x80) {
      buf[offset] = n;
      return offset + 1;
    }
    if (n < 0x4000) {
      buf[offset] = 0x80 | (n >>> 7);
      buf[offset + 1] = n & 0x7f;
      return offset + 2;
    }
    if (n < 0x200000) {
      buf[offset] = 0x80 | (n >>> 14);
      buf[offset + 1] = 0x80 | ((n >>> 7) & 0x7f);
      buf[offset + 2] = n & 0x7f;
      return offset + 3;
    }
    if (n < 0x10000000) {
      buf[offset] = 0x80 | (n >>> 21);
      buf[offset + 1] = 0x80 | ((n >>> 14) & 0x7f);
      buf[offset + 2] = 0x80 | ((n >>> 7) & 0x7f);
      buf[offset + 3] = n & 0x7f;
      return offset + 4;
    }
  }
  const encoded = encodeVarint(n);
  buf.set(encoded, offset);
  return offset + encoded.byteLength;
}

const F64_SCRATCH = new Float64Array(1);
const F64_BYTES = new Uint8Array(F64_SCRATCH.buffer);
const IS_LITTLE_ENDIAN = (() => {
  const u16 = new Uint16Array([0x0102]);
  return new Uint8Array(u16.buffer)[0] === 0x02;
})();

export function writeFloat64BE(
  target: Uint8Array,
  offset: number,
  val: number,
): void {
  F64_SCRATCH[0] = val;
  if (IS_LITTLE_ENDIAN) {
    target[offset] = F64_BYTES[7];
    target[offset + 1] = F64_BYTES[6];
    target[offset + 2] = F64_BYTES[5];
    target[offset + 3] = F64_BYTES[4];
    target[offset + 4] = F64_BYTES[3];
    target[offset + 5] = F64_BYTES[2];
    target[offset + 6] = F64_BYTES[1];
    target[offset + 7] = F64_BYTES[0];
  } else {
    target[offset] = F64_BYTES[0];
    target[offset + 1] = F64_BYTES[1];
    target[offset + 2] = F64_BYTES[2];
    target[offset + 3] = F64_BYTES[3];
    target[offset + 4] = F64_BYTES[4];
    target[offset + 5] = F64_BYTES[5];
    target[offset + 6] = F64_BYTES[6];
    target[offset + 7] = F64_BYTES[7];
  }
}

function writeInt6BE(target: Uint8Array, offset: number, val: number): void {
  const hi = Math.floor(val / 4294967296);
  const lo = (val - hi * 4294967296) >>> 0;
  target[offset] = (hi >>> 8) & 0xff;
  target[offset + 1] = hi & 0xff;
  target[offset + 2] = (lo >>> 24) & 0xff;
  target[offset + 3] = (lo >>> 16) & 0xff;
  target[offset + 4] = (lo >>> 8) & 0xff;
  target[offset + 5] = lo & 0xff;
}

export const COL_HINT_ROWID = 0;
export const COL_HINT_INT = 1;
export const COL_HINT_REAL = 2;
export const COL_HINT_TEXT = 3;
export const COL_HINT_BLOB = 4;
export const COL_HINT_ANY = 5;

let encSerialTypes = new Int32Array(256);
let encBodyBuf = new Uint8Array(8192);
let encBodyView = new DataView(encBodyBuf.buffer);
let encOutBuf = new Uint8Array(8192);

function ensureEncBodyCapacity(needed: number): void {
  if (needed <= encBodyBuf.byteLength) return;
  let nextSize = encBodyBuf.byteLength * 2;
  while (nextSize < needed) nextSize *= 2;
  const grown = new Uint8Array(nextSize);
  grown.set(encBodyBuf);
  encBodyBuf = grown;
  encBodyView = new DataView(encBodyBuf.buffer);
}

function ensureEncOutCapacity(needed: number): void {
  if (needed <= encOutBuf.byteLength) return;
  let nextSize = encOutBuf.byteLength * 2;
  while (nextSize < needed) nextSize *= 2;
  encOutBuf = new Uint8Array(nextSize);
}

let preparedHeaderSize = 0;
let preparedBodyPos = 0;
let preparedColCount = 0;

/**
 * Fast single-pass direct encoder for inline Table Leaf cells whose column serial types
 * each fit in 1 byte (NULL, numbers, and strings/blobs < 58 UTF-8 bytes) and colCount < 127.
 * Writes [payloadSize varint][rowid varint][headerSize][serialTypes...][body...] directly
 * into `dst` starting at `cellStart`.
 * Returns total cell byte length on success, or -1 if the row needs the general/overflow path.
 * Caller must ensure `dst.byteLength - cellStart >= 4096`.
 */
export function tryEncodeInlineCellDirect(
  dst: Uint8Array,
  cellStart: number,
  rowid: number,
  values: CellValue[],
  colHints: Uint8Array,
  maxLocal: number,
): number {
  const n = values.length;
  if (n > 126 || n !== colHints.length) return -1;

  // Reserve 1 byte at cellStart for payloadSize (shifted +1 if payloadSize >= 128)
  let headerStart: number;
  if (rowid >= 0) {
    if (rowid < 0x80) {
      dst[cellStart + 1] = rowid;
      headerStart = cellStart + 2;
    } else if (rowid < 0x4000) {
      dst[cellStart + 1] = 0x80 | (rowid >>> 7);
      dst[cellStart + 2] = rowid & 0x7f;
      headerStart = cellStart + 3;
    } else if (rowid < 0x200000) {
      dst[cellStart + 1] = 0x80 | (rowid >>> 14);
      dst[cellStart + 2] = 0x80 | ((rowid >>> 7) & 0x7f);
      dst[cellStart + 3] = rowid & 0x7f;
      headerStart = cellStart + 4;
    } else if (rowid < 0x10000000) {
      dst[cellStart + 1] = 0x80 | (rowid >>> 21);
      dst[cellStart + 2] = 0x80 | ((rowid >>> 14) & 0x7f);
      dst[cellStart + 3] = 0x80 | ((rowid >>> 7) & 0x7f);
      dst[cellStart + 4] = rowid & 0x7f;
      headerStart = cellStart + 5;
    } else {
      headerStart = writeVarintInto(dst, cellStart + 1, rowid);
    }
  } else {
    headerStart = writeVarintInto(dst, cellStart + 1, rowid);
  }

  const headerSize = 1 + n;
  dst[headerStart] = headerSize;
  const stBase = headerStart + 1;
  let pos = headerStart + headerSize;
  const limit = dst.byteLength - 8;

  for (let i = 0; i < n; i++) {
    const val = values[i];
    const hint = colHints[i];

    if (hint === COL_HINT_ROWID) {
      if (
        val === null ||
        val === undefined ||
        (typeof val === 'number' &&
          ((val | 0) === val || Number.isInteger(val)))
      ) {
        dst[stBase + i] = 0;
        continue;
      }
    }

    if (val === null || val === undefined) {
      dst[stBase + i] = 0;
      continue;
    }

    if (hint === COL_HINT_TEXT && typeof val === 'string') {
      const sLen = val.length;
      if (sLen === 0) {
        dst[stBase + i] = 13;
        continue;
      }
      if (sLen >= 58 || pos + sLen * 3 > limit) return -1;
      let or = 0;
      for (let j = 0; j < sLen; j++) {
        const c = val.charCodeAt(j);
        or |= c;
        dst[pos + j] = c;
      }
      if (or < 0x80) {
        dst[stBase + i] = 13 + (sLen << 1);
        pos += sLen;
      } else {
        const res = UTF8_ENCODER.encodeInto(val, dst.subarray(pos));
        const byteLen = res.written;
        if (byteLen >= 58) return -1;
        dst[stBase + i] = 13 + (byteLen << 1);
        pos += byteLen;
      }
      continue;
    }

    if (hint === COL_HINT_REAL && typeof val === 'number') {
      if ((val | 0) !== val && !Number.isInteger(val)) {
        if (pos + 8 > limit) return -1;
        dst[stBase + i] = 7;
        F64_SCRATCH[0] = val;
        if (IS_LITTLE_ENDIAN) {
          dst[pos] = F64_BYTES[7];
          dst[pos + 1] = F64_BYTES[6];
          dst[pos + 2] = F64_BYTES[5];
          dst[pos + 3] = F64_BYTES[4];
          dst[pos + 4] = F64_BYTES[3];
          dst[pos + 5] = F64_BYTES[2];
          dst[pos + 6] = F64_BYTES[1];
          dst[pos + 7] = F64_BYTES[0];
        } else {
          dst[pos] = F64_BYTES[0];
          dst[pos + 1] = F64_BYTES[1];
          dst[pos + 2] = F64_BYTES[2];
          dst[pos + 3] = F64_BYTES[3];
          dst[pos + 4] = F64_BYTES[4];
          dst[pos + 5] = F64_BYTES[5];
          dst[pos + 6] = F64_BYTES[6];
          dst[pos + 7] = F64_BYTES[7];
        }
        pos += 8;
        continue;
      }
    }

    if (typeof val === 'number') {
      if ((val | 0) === val) {
        if (val === 0) {
          dst[stBase + i] = 8;
        } else if (val === 1) {
          dst[stBase + i] = 9;
        } else if (val >= -128 && val <= 127) {
          if (pos + 1 > limit) return -1;
          dst[stBase + i] = 1;
          dst[pos++] = val & 0xff;
        } else if (val >= -32768 && val <= 32767) {
          if (pos + 2 > limit) return -1;
          dst[stBase + i] = 2;
          dst[pos++] = (val >>> 8) & 0xff;
          dst[pos++] = val & 0xff;
        } else if (val >= -8388608 && val <= 8388607) {
          if (pos + 3 > limit) return -1;
          dst[stBase + i] = 3;
          dst[pos++] = (val >>> 16) & 0xff;
          dst[pos++] = (val >>> 8) & 0xff;
          dst[pos++] = val & 0xff;
        } else {
          if (pos + 4 > limit) return -1;
          dst[stBase + i] = 4;
          dst[pos++] = (val >>> 24) & 0xff;
          dst[pos++] = (val >>> 16) & 0xff;
          dst[pos++] = (val >>> 8) & 0xff;
          dst[pos++] = val & 0xff;
        }
      } else if (Number.isInteger(val) && Number.isSafeInteger(val)) {
        if (val >= -140737488355328 && val <= 140737488355327) {
          if (pos + 6 > limit) return -1;
          dst[stBase + i] = 5;
          writeInt6BE(dst, pos, val);
          pos += 6;
        } else {
          return -1;
        }
      } else {
        if (pos + 8 > limit) return -1;
        dst[stBase + i] = 7;
        F64_SCRATCH[0] = val;
        if (IS_LITTLE_ENDIAN) {
          dst[pos] = F64_BYTES[7];
          dst[pos + 1] = F64_BYTES[6];
          dst[pos + 2] = F64_BYTES[5];
          dst[pos + 3] = F64_BYTES[4];
          dst[pos + 4] = F64_BYTES[3];
          dst[pos + 5] = F64_BYTES[2];
          dst[pos + 6] = F64_BYTES[1];
          dst[pos + 7] = F64_BYTES[0];
        } else {
          dst[pos] = F64_BYTES[0];
          dst[pos + 1] = F64_BYTES[1];
          dst[pos + 2] = F64_BYTES[2];
          dst[pos + 3] = F64_BYTES[3];
          dst[pos + 4] = F64_BYTES[4];
          dst[pos + 5] = F64_BYTES[5];
          dst[pos + 6] = F64_BYTES[6];
          dst[pos + 7] = F64_BYTES[7];
        }
        pos += 8;
      }
      continue;
    }

    if (typeof val === 'string') {
      const sLen = val.length;
      if (sLen === 0) {
        dst[stBase + i] = 13;
        continue;
      }
      if (sLen >= 58 || pos + sLen * 3 > limit) return -1;
      let or = 0;
      for (let j = 0; j < sLen; j++) {
        const c = val.charCodeAt(j);
        or |= c;
        dst[pos + j] = c;
      }
      if (or < 0x80) {
        dst[stBase + i] = 13 + (sLen << 1);
        pos += sLen;
      } else {
        const res = UTF8_ENCODER.encodeInto(val, dst.subarray(pos));
        const byteLen = res.written;
        if (byteLen >= 58) return -1;
        dst[stBase + i] = 13 + (byteLen << 1);
        pos += byteLen;
      }
      continue;
    }

    if (val instanceof Uint8Array) {
      const byteLen = val.byteLength;
      if (byteLen >= 58 || pos + byteLen > limit) return -1;
      dst[stBase + i] = 12 + (byteLen << 1);
      if (byteLen > 0) {
        dst.set(val, pos);
        pos += byteLen;
      }
      continue;
    }

    return -1;
  }

  const payloadLen = pos - headerStart;
  if (payloadLen > maxLocal) return -1;

  if (payloadLen < 0x80) {
    dst[cellStart] = payloadLen;
    return pos - cellStart;
  }

  // payloadLen in [128, maxLocal] (always a 2-byte varint since maxLocal <= 4061 < 16384)
  dst.copyWithin(cellStart + 2, cellStart + 1, pos);
  dst[cellStart] = 0x80 | (payloadLen >>> 7);
  dst[cellStart + 1] = payloadLen & 0x7f;
  return pos - cellStart + 1;
}

/**
 * Encodes values into module-level serial-type and body scratch buffers without copying
 * into an intermediate output buffer. Returns total encoded record length in bytes.
 * Call `writePreparedRecordInto(target, offset)` before the next call.
 */
export function prepareEncodedRecord(
  values: CellValue[],
  rowidAliasIdx = -1,
): number {
  const n = values.length;
  if (n > encSerialTypes.length) {
    let nextSize = encSerialTypes.length * 2;
    while (nextSize < n) nextSize *= 2;
    encSerialTypes = new Int32Array(nextSize);
  }

  let stTotalLen = 0;
  let bodyPos = 0;
  let bodyCap = encBodyBuf.byteLength;

  for (let i = 0; i < n; i++) {
    const val = values[i];
    if (
      val === null ||
      val === undefined ||
      (i === rowidAliasIdx &&
        typeof val === 'number' &&
        ((val | 0) === val || Number.isInteger(val)))
    ) {
      encSerialTypes[i] = 0;
      stTotalLen += 1;
    } else if (typeof val === 'number') {
      if ((val | 0) === val) {
        if (val === 0) {
          encSerialTypes[i] = 8;
          stTotalLen += 1;
        } else if (val === 1) {
          encSerialTypes[i] = 9;
          stTotalLen += 1;
        } else if (val >= -128 && val <= 127) {
          encSerialTypes[i] = 1;
          stTotalLen += 1;
          if (bodyPos + 1 > bodyCap) {
            ensureEncBodyCapacity(bodyPos + 1);
            bodyCap = encBodyBuf.byteLength;
          }
          encBodyBuf[bodyPos++] = val & 0xff;
        } else if (val >= -32768 && val <= 32767) {
          encSerialTypes[i] = 2;
          stTotalLen += 1;
          if (bodyPos + 2 > bodyCap) {
            ensureEncBodyCapacity(bodyPos + 2);
            bodyCap = encBodyBuf.byteLength;
          }
          encBodyBuf[bodyPos++] = (val >>> 8) & 0xff;
          encBodyBuf[bodyPos++] = val & 0xff;
        } else if (val >= -8388608 && val <= 8388607) {
          encSerialTypes[i] = 3;
          stTotalLen += 1;
          if (bodyPos + 3 > bodyCap) {
            ensureEncBodyCapacity(bodyPos + 3);
            bodyCap = encBodyBuf.byteLength;
          }
          encBodyBuf[bodyPos++] = (val >>> 16) & 0xff;
          encBodyBuf[bodyPos++] = (val >>> 8) & 0xff;
          encBodyBuf[bodyPos++] = val & 0xff;
        } else {
          encSerialTypes[i] = 4;
          stTotalLen += 1;
          if (bodyPos + 4 > bodyCap) {
            ensureEncBodyCapacity(bodyPos + 4);
            bodyCap = encBodyBuf.byteLength;
          }
          encBodyBuf[bodyPos++] = (val >>> 24) & 0xff;
          encBodyBuf[bodyPos++] = (val >>> 16) & 0xff;
          encBodyBuf[bodyPos++] = (val >>> 8) & 0xff;
          encBodyBuf[bodyPos++] = val & 0xff;
        }
      } else if (Number.isInteger(val) && Number.isSafeInteger(val)) {
        if (val >= -140737488355328 && val <= 140737488355327) {
          encSerialTypes[i] = 5;
          stTotalLen += 1;
          if (bodyPos + 6 > bodyCap) {
            ensureEncBodyCapacity(bodyPos + 6);
            bodyCap = encBodyBuf.byteLength;
          }
          writeInt6BE(encBodyBuf, bodyPos, val);
          bodyPos += 6;
        } else {
          encSerialTypes[i] = 6;
          stTotalLen += 1;
          if (bodyPos + 8 > bodyCap) {
            ensureEncBodyCapacity(bodyPos + 8);
            bodyCap = encBodyBuf.byteLength;
          }
          encBodyView.setBigInt64(bodyPos, BigInt(val), false);
          bodyPos += 8;
        }
      } else {
        encSerialTypes[i] = 7;
        stTotalLen += 1;
        if (bodyPos + 8 > bodyCap) {
          ensureEncBodyCapacity(bodyPos + 8);
          bodyCap = encBodyBuf.byteLength;
        }
        writeFloat64BE(encBodyBuf, bodyPos, val);
        bodyPos += 8;
      }
    } else if (typeof val === 'bigint') {
      encSerialTypes[i] = 6;
      stTotalLen += 1;
      if (bodyPos + 8 > bodyCap) {
        ensureEncBodyCapacity(bodyPos + 8);
        bodyCap = encBodyBuf.byteLength;
      }
      encBodyView.setBigInt64(bodyPos, BigInt.asIntN(64, val), false);
      bodyPos += 8;
    } else if (typeof val === 'string') {
      const sLen = val.length;
      if (sLen === 0) {
        encSerialTypes[i] = 13;
        stTotalLen += 1;
      } else {
        const maxBytes = sLen * 3;
        if (bodyPos + maxBytes > bodyCap) {
          ensureEncBodyCapacity(bodyPos + maxBytes);
          bodyCap = encBodyBuf.byteLength;
        }
        let or = 0;
        for (let j = 0; j < sLen; j++) {
          const code = val.charCodeAt(j);
          or |= code;
          encBodyBuf[bodyPos + j] = code;
        }
        let byteLen: number;
        if (or < 0x80) {
          byteLen = sLen;
          bodyPos += sLen;
        } else {
          const res = UTF8_ENCODER.encodeInto(
            val,
            encBodyBuf.subarray(bodyPos),
          );
          byteLen = res.written;
          bodyPos += byteLen;
        }
        const st = 13 + byteLen * 2;
        encSerialTypes[i] = st;
        stTotalLen += st < 0x80 ? 1 : varintByteLen(st);
      }
    } else if (val instanceof Uint8Array) {
      const byteLen = val.byteLength;
      if (bodyPos + byteLen > bodyCap) {
        ensureEncBodyCapacity(bodyPos + byteLen);
        bodyCap = encBodyBuf.byteLength;
      }
      encBodyBuf.set(val, bodyPos);
      bodyPos += byteLen;
      const st = 12 + byteLen * 2;
      encSerialTypes[i] = st;
      stTotalLen += st < 0x80 ? 1 : varintByteLen(st);
    } else {
      const encoded = UTF8_ENCODER.encode(String(val));
      const byteLen = encoded.byteLength;
      if (bodyPos + byteLen > bodyCap) {
        ensureEncBodyCapacity(bodyPos + byteLen);
        bodyCap = encBodyBuf.byteLength;
      }
      encBodyBuf.set(encoded, bodyPos);
      bodyPos += byteLen;
      const st = 13 + byteLen * 2;
      encSerialTypes[i] = st;
      stTotalLen += st < 0x80 ? 1 : varintByteLen(st);
    }
  }

  let headerSize = stTotalLen + 1;
  let hdrLenBytes = varintByteLen(headerSize);
  while (hdrLenBytes + stTotalLen !== headerSize) {
    headerSize = hdrLenBytes + stTotalLen;
    hdrLenBytes = varintByteLen(headerSize);
  }

  preparedHeaderSize = headerSize;
  preparedBodyPos = bodyPos;
  preparedColCount = n;
  return headerSize + bodyPos;
}

/**
 * Writes the record prepared by `prepareEncodedRecord` directly into `target` at `offset`.
 */
export function writePreparedRecordInto(
  target: Uint8Array,
  offset: number,
): number {
  let outPos = writeVarintInto(target, offset, preparedHeaderSize);
  const n = preparedColCount;
  for (let i = 0; i < n; i++) {
    outPos = writeVarintInto(target, outPos, encSerialTypes[i]);
  }
  const bodyPos = preparedBodyPos;
  if (bodyPos > 0) {
    if (bodyPos >= 32) {
      target.set(encBodyBuf.subarray(0, bodyPos), outPos);
    } else {
      for (let i = 0; i < bodyPos; i++) {
        target[outPos + i] = encBodyBuf[i];
      }
    }
    outPos += bodyPos;
  }
  return outPos;
}

/**
 * Encodes an array of CellValues into a reusable module-level scratch buffer.
 * Callers must consume or copy `buf.subarray(0, len)` before the next call.
 */
export function encodeRecordIntoScratch(
  values: CellValue[],
  rowidAliasIdx = -1,
): { buf: Uint8Array; len: number } {
  const totalLen = prepareEncodedRecord(values, rowidAliasIdx);
  ensureEncOutCapacity(totalLen);
  writePreparedRecordInto(encOutBuf, 0);
  return { buf: encOutBuf, len: totalLen };
}

/**
 * Encodes an array of CellValues into SQLite's binary record format.
 */
export function encodeRecord(values: CellValue[]): Uint8Array {
  const totalLen = prepareEncodedRecord(values);
  const out = new Uint8Array(totalLen);
  writePreparedRecordInto(out, 0);
  return out;
}
