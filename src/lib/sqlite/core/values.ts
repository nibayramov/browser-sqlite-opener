import type { CellValue, CollationName } from './types';

export const UTF8_ENCODER = new TextEncoder();
export const UTF8_DECODER = new TextDecoder('utf-8');

export type SqliteAffinity = 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC';

export function isTruthy(val: CellValue): boolean {
  if (val === null || val === 0 || val === 0n || val === '') return false;
  return true;
}

/**
 * Coerces a non-null CellValue to a number following SQLite arithmetic rules:
 * parses leading numeric prefix (like parseFloat), returning 0 for non-numeric text/Infinity.
 */
export function toSqliteNumber(v: CellValue): number {
  if (typeof v === 'number') return Number.isNaN(v) ? 0 : v;
  if (typeof v === 'bigint') return Number(v);
  if (v === null) return 0;
  const s = v instanceof Uint8Array ? UTF8_DECODER.decode(v) : String(v);
  const parsed = parseFloat(s);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Cleans IEEE 754 binary floating-point representation noise (e.g. 1261.3999999999999 -> 1261.4)
 * by normalizing finite non-integer numbers to 15 significant digits.
 */
export function cleanFloat(n: number): number {
  if (!Number.isFinite(n) || Number.isInteger(n)) return n === 0 ? 0 : n;
  return Number(n.toPrecision(15));
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string for BLOB.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

export function castSqliteValue(v: CellValue, targetType: string): CellValue {
  if (v === null) return null;
  const target = targetType.toUpperCase();
  if (target.includes('BLOB') || target === 'NONE') {
    if (v instanceof Uint8Array) return v;
    return UTF8_ENCODER.encode(String(v));
  }
  if (
    target.includes('TEXT') ||
    target.includes('CHAR') ||
    target.includes('CLOB')
  ) {
    return v instanceof Uint8Array ? UTF8_DECODER.decode(v) : String(v);
  }
  if (target.includes('INT')) {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number') return Math.trunc(v);
    const s = v instanceof Uint8Array ? UTF8_DECODER.decode(v) : String(v);
    const trimmed = s.trim();
    if (/^[+-]?\d{16,20}$/.test(trimmed)) {
      const bi = BigInt(trimmed);
      if (bi >= -9223372036854775808n && bi <= 9223372036854775807n) {
        return bi >= -9007199254740991n && bi <= 9007199254740991n
          ? Number(bi)
          : bi;
      }
    }
    const parsed = parseInt(s, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (
    target.includes('REAL') ||
    target.includes('FLOA') ||
    target.includes('DOUB')
  ) {
    if (typeof v === 'number') return v;
    if (typeof v === 'bigint') return Number(v);
    const s = v instanceof Uint8Array ? UTF8_DECODER.decode(v) : String(v);
    const parsed = parseFloat(s);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (
    target.includes('NUM') ||
    target.includes('DEC') ||
    target.includes('BOOL')
  ) {
    if (typeof v === 'number' || typeof v === 'bigint') return v;
    const s = v instanceof Uint8Array ? UTF8_DECODER.decode(v) : String(v);
    const parsed = parseFloat(s);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return v;
}

export function getColumnAffinity(declaredType: string): SqliteAffinity {
  const upper = declaredType.toUpperCase();
  if (!upper || upper === 'ANY' || upper.includes('BLOB')) return 'BLOB';
  if (upper.includes('INT')) return 'INTEGER';
  if (
    upper.includes('CHAR') ||
    upper.includes('CLOB') ||
    upper.includes('TEXT')
  )
    return 'TEXT';
  if (
    upper.includes('REAL') ||
    upper.includes('FLOA') ||
    upper.includes('DOUB')
  )
    return 'REAL';
  return 'NUMERIC';
}

const NUMERIC_STRING_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function coerceByAffinity(
  val: CellValue,
  affinity: SqliteAffinity,
): CellValue {
  if (val === null || val instanceof Uint8Array) return val;
  if (affinity === 'BLOB') return val;
  if (affinity === 'TEXT') {
    return typeof val === 'string' ? val : String(val);
  }
  if (affinity === 'INTEGER' || affinity === 'NUMERIC' || affinity === 'REAL') {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed !== '' && NUMERIC_STRING_RE.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) return num;
      }
    }
    return val;
  }
  return val;
}

export function coerceValueByAffinity(
  val: CellValue,
  declaredType: string,
): CellValue {
  if (val === null || val instanceof Uint8Array) return val;
  return coerceByAffinity(val, getColumnAffinity(declaredType));
}

export function toInt64(v: CellValue): bigint {
  if (typeof v === 'bigint') return BigInt.asIntN(64, v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 0n;
    return BigInt.asIntN(64, BigInt(Math.trunc(v)));
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return 0n;
  return BigInt.asIntN(64, BigInt(Math.trunc(n)));
}

export function fromInt64(b: bigint): number {
  return Number(BigInt.asIntN(64, b));
}

export function sqliteBitShiftLeft(a: CellValue, b: CellValue): number {
  const lhs = toInt64(a);
  const shift = toInt64(b);
  if (shift >= 64n || shift <= -64n) return 0;
  if (shift < 0n) return fromInt64(lhs >> -shift);
  return fromInt64(lhs << shift);
}

export function sqliteBitShiftRight(a: CellValue, b: CellValue): number {
  const lhs = toInt64(a);
  const shift = toInt64(b);
  if (shift >= 64n) return lhs < 0n ? -1 : 0;
  if (shift <= -64n) return 0;
  if (shift < 0n) return fromInt64(lhs << -shift);
  return fromInt64(lhs >> shift);
}

export function normalizeCollationKey(
  val: CellValue,
  collation?: CollationName,
): CellValue {
  if (typeof val !== 'string' || !collation || collation === 'BINARY')
    return val;
  if (collation === 'NOCASE')
    return val.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (collation === 'RTRIM') return val.replace(/ +$/, '');
  return val;
}

/**
 * SQLite expression & ORDER BY value comparator supporting BINARY, NOCASE, and RTRIM collations.
 */
export function compareValues(
  a: CellValue,
  b: CellValue,
  collation: boolean | CollationName = false,
): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const aIsBlob = a instanceof Uint8Array;
  const bIsBlob = b instanceof Uint8Array;
  if (aIsBlob && bIsBlob) {
    const minLen = Math.min(a.length, b.length);
    for (let i = 0; i < minLen; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  }
  if (aIsBlob) return 1;
  if (bIsBlob) return -1;
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    if (typeof a === 'bigint' && typeof b === 'bigint') {
      return a < b ? -1 : a > b ? 1 : 0;
    }
    if (typeof a === 'bigint' && typeof b === 'number') {
      if (Number.isInteger(b)) {
        const bi = BigInt(b);
        return a < bi ? -1 : a > bi ? 1 : 0;
      }
      const an = Number(a);
      return an < b ? -1 : an > b ? 1 : 0;
    }
    if (typeof a === 'number' && typeof b === 'bigint') {
      if (Number.isInteger(a)) {
        const ai = BigInt(a);
        return ai < b ? -1 : ai > b ? 1 : 0;
      }
      const bn = Number(b);
      return a < bn ? -1 : a > bn ? 1 : 0;
    }
  }
  const sa = String(a);
  const sb = String(b);
  const colMode: CollationName =
    collation === true ? 'NOCASE' : collation === false ? 'BINARY' : collation;
  if (colMode === 'NOCASE') {
    const la = sa.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const lb = sb.replace(/[A-Z]/g, (c) => c.toLowerCase());
    return la < lb ? -1 : la > lb ? 1 : 0;
  }
  if (colMode === 'RTRIM') {
    const ra = sa.replace(/ +$/, '');
    const rb = sb.replace(/ +$/, '');
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * Strict SQLite B-Tree storage-class comparator: NULL (0) < number/bigint (1) < string (2) < blob (3).
 * Used by binary index B-Tree readers and the SQLite binary writer.
 */
export function compareSqliteStorageOrder(a: CellValue, b: CellValue): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const aRank =
    typeof a === 'number' || typeof a === 'bigint'
      ? 1
      : typeof a === 'string'
        ? 2
        : 3;
  const bRank =
    typeof b === 'number' || typeof b === 'bigint'
      ? 1
      : typeof b === 'string'
        ? 2
        : 3;
  if (aRank !== bRank) return aRank < bRank ? -1 : 1;
  if (aRank === 1) {
    if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : 1;
    if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : 1;
    return compareValues(a, b);
  }
  if (aRank === 2) return (a as string) < (b as string) ? -1 : 1;
  const ab = a as Uint8Array;
  const bb = b as Uint8Array;
  const minLen = Math.min(ab.byteLength, bb.byteLength);
  for (let i = 0; i < minLen; i++) {
    if (ab[i] !== bb[i]) return ab[i] - bb[i];
  }
  return ab.byteLength - bb.byteLength;
}

/**
 * Fast cell comparator for paginated grid & Top-K sorting.
 */
export function compareCellForSort(
  va: CellValue,
  vb: CellValue,
  desc: boolean,
): number {
  if (va === vb) return 0;
  if (va === null) return desc ? 1 : -1;
  if (vb === null) return desc ? -1 : 1;
  let cmp = 0;
  if (typeof va === 'number' && typeof vb === 'number') {
    cmp = va < vb ? -1 : 1;
  } else if (typeof va === 'bigint' || typeof vb === 'bigint') {
    cmp = compareValues(va, vb);
  } else if (typeof va === 'string' && typeof vb === 'string') {
    cmp = va < vb ? -1 : 1;
  } else {
    const sa = String(va);
    const sb = String(vb);
    cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  return desc ? -cmp : cmp;
}

export function evalRowValueCompare(
  op: string,
  left: CellValue[],
  right: CellValue[],
  collations?: CollationName[],
): CellValue {
  if (left.length !== right.length) {
    throw new Error(
      `row value misused: ${left.length} vs ${right.length} columns`,
    );
  }
  if (op === 'IS' || op === 'IS NOT') {
    let allEq = true;
    for (let i = 0; i < left.length; i++) {
      const l = left[i];
      const r = right[i];
      const col = collations?.[i] ?? 'BINARY';
      const eq =
        (l === null && r === null) ||
        (l !== null && r !== null && compareValues(l, r, col) === 0);
      if (!eq) {
        allEq = false;
        break;
      }
    }
    return (op === 'IS' ? allEq : !allEq) ? 1 : 0;
  }
  if (op === '=' || op === '!=' || op === '<>') {
    let hasNull = false;
    for (let i = 0; i < left.length; i++) {
      const l = left[i];
      const r = right[i];
      if (l === null || r === null) {
        hasNull = true;
        continue;
      }
      const col = collations?.[i] ?? 'BINARY';
      if (compareValues(l, r, col) !== 0) {
        return op === '=' ? 0 : 1;
      }
    }
    if (hasNull) return null;
    return op === '=' ? 1 : 0;
  }
  for (let i = 0; i < left.length; i++) {
    const l = left[i];
    const r = right[i];
    if (l === null || r === null) return null;
    const col = collations?.[i] ?? 'BINARY';
    const cmp = compareValues(l, r, col);
    if (cmp !== 0) {
      if (op === '<') return cmp < 0 ? 1 : 0;
      if (op === '<=') return cmp <= 0 ? 1 : 0;
      if (op === '>') return cmp > 0 ? 1 : 0;
      if (op === '>=') return cmp >= 0 ? 1 : 0;
    }
  }
  return op === '<=' || op === '>=' ? 1 : 0;
}
