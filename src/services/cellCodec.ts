import type { CellValue, ColumnInfo } from '../lib/sqlite/core/types';

export type ValueEditType = 'TEXT' | 'INTEGER' | 'REAL' | 'BLOB' | 'NULL';

export const INLINE_HEX_EDIT_LIMIT = 16_384;
export const HEX_PREVIEW_BYTES = 512;
const CELL_PREVIEW_MAX_CHARS = 200;

export function bytesToSpacedHex(
  bytes: Uint8Array,
  maxBytes = INLINE_HEX_EDIT_LIMIT,
): string {
  const slice =
    bytes.byteLength > maxBytes ? bytes.subarray(0, maxBytes) : bytes;
  const parts = new Array<string>(slice.length);
  for (let i = 0; i < slice.length; i++) {
    parts[i] = slice[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return parts.join(' ');
}

export function parseHexInput(raw: string): Uint8Array {
  let trimmed = raw.trim();
  if (
    (trimmed.startsWith("X'") || trimmed.startsWith("x'")) &&
    trimmed.endsWith("'")
  ) {
    trimmed = trimmed.slice(2, -1);
  } else {
    trimmed = trimmed.replace(/^0x/i, '');
  }
  const clean = trimmed.replace(/[\s:_-]+/g, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Enter valid even-length hex bytes (e.g. 48 65 6C 6C 6F).');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function detectBlobImageInfo(
  bytes: Uint8Array,
): { mime: string; slice: Uint8Array } | null {
  if (bytes.byteLength < 8) return null;

  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { mime: 'image/png', slice: bytes };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', slice: bytes };
  }
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return { mime: 'image/gif', slice: bytes };
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', slice: bytes };
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mime: 'image/bmp', slice: bytes };
  }
  if (bytes.byteLength > 80 && bytes[78] === 0x42 && bytes[79] === 0x4d) {
    // Classic Access/Northwind OLE-wrapped BMP header (78-byte prefix)
    return { mime: 'image/bmp', slice: bytes.subarray(78) };
  }
  return null;
}

/** Fast zero-base64 object URL for BLOB image previews. Caller must revoke with URL.revokeObjectURL. */
export function createBlobImageObjectUrl(bytes: Uint8Array): string | null {
  const info = detectBlobImageInfo(bytes);
  if (
    !info ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return null;
  }
  const copy = new Uint8Array(info.slice.byteLength);
  copy.set(info.slice);
  return URL.createObjectURL(new Blob([copy], { type: info.mime }));
}

export function detectBlobImageDataUrl(bytes: Uint8Array): string | null {
  const info = detectBlobImageInfo(bytes);
  if (!info) return null;

  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < info.slice.length; i += chunk) {
    bin += String.fromCharCode(...info.slice.subarray(i, i + chunk));
  }
  return `data:${info.mime};base64,${btoa(bin)}`;
}

export function detectColumnEditType(
  colMeta?: ColumnInfo,
): Exclude<ValueEditType, 'NULL'> {
  const upper = colMeta?.type.toUpperCase() ?? '';
  if (upper.includes('BLOB')) return 'BLOB';
  if (upper.includes('INT')) return 'INTEGER';
  if (
    upper.includes('REAL') ||
    upper.includes('FLOAT') ||
    upper.includes('DOUBLE')
  )
    return 'REAL';
  return 'TEXT';
}

export function detectValueType(
  val: CellValue,
  colMeta?: ColumnInfo,
): ValueEditType {
  if (val === null) return 'NULL';
  if (val instanceof Uint8Array) return 'BLOB';
  if (typeof val === 'bigint') return 'INTEGER';
  if (typeof val === 'number')
    return Number.isInteger(val) ? 'INTEGER' : 'REAL';
  return detectColumnEditType(colMeta);
}

const NULL_PREVIEW = { text: 'NULL', kind: 'null' } as const;

export function formatCellPreview(val: CellValue): {
  text: string;
  kind: 'null' | 'blob' | 'number' | 'text';
} {
  if (val === null) return NULL_PREVIEW;
  if (val instanceof Uint8Array)
    return { text: `BLOB (${val.byteLength} B)`, kind: 'blob' };
  if (typeof val === 'number' || typeof val === 'bigint') {
    return { text: String(val), kind: 'number' };
  }
  if (val.length > CELL_PREVIEW_MAX_CHARS) {
    return { text: `${val.slice(0, CELL_PREVIEW_MAX_CHARS)}…`, kind: 'text' };
  }
  return { text: val, kind: 'text' };
}

export function looksLikeJson(val: string): boolean {
  const trimmed = val.trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

export function tryPrettyJson(val: string): string | null {
  const trimmed = val.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return null;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

export function coerceEditedCellValue(
  type: ValueEditType,
  draft: string,
  existingBlob?: Uint8Array | null,
  options?: { preserveBlobIfBlank?: boolean },
): CellValue {
  if (type === 'NULL') return null;

  if (type === 'BLOB') {
    const preserveIfBlank =
      options?.preserveBlobIfBlank ??
      (existingBlob ? existingBlob.byteLength > INLINE_HEX_EDIT_LIMIT : false);
    if (existingBlob && draft.trim() === '' && preserveIfBlank) {
      return existingBlob;
    }
    return parseHexInput(draft);
  }

  if (type === 'INTEGER') {
    const trimmed = draft.trim();
    const n = Number(trimmed);
    if (trimmed === '' || Number.isNaN(n) || !Number.isFinite(n)) {
      throw new Error('Enter a valid integer or switch type to NULL / TEXT.');
    }
    return Math.trunc(n);
  }

  if (type === 'REAL') {
    const trimmed = draft.trim();
    const n = Number(trimmed);
    if (trimmed === '' || Number.isNaN(n) || !Number.isFinite(n)) {
      throw new Error(
        'Enter a valid decimal number or switch type to NULL / TEXT.',
      );
    }
    return n;
  }

  return draft;
}

export function coerceInlineCellValue(
  raw: string,
  colMeta?: ColumnInfo,
): CellValue {
  const upperType = colMeta?.type.toUpperCase() ?? '';
  if (raw.toUpperCase() === 'NULL' && colMeta && !colMeta.notnull) {
    return null;
  }
  if (
    upperType.includes('INT') &&
    raw.trim() !== '' &&
    !Number.isNaN(Number(raw))
  ) {
    return Math.trunc(Number(raw));
  }
  if (
    (upperType.includes('REAL') || upperType.includes('FLOAT')) &&
    raw.trim() !== '' &&
    !Number.isNaN(Number(raw))
  ) {
    return Number(raw);
  }
  return raw;
}

export function coerceInsertFieldValue(
  raw: string,
  isNull: boolean,
  col: ColumnInfo,
): CellValue {
  if (isNull) return null;
  const upperType = col.type.toUpperCase();

  if (col.pk && upperType === 'INTEGER' && raw.trim() === '') {
    return null;
  }
  if (upperType.includes('INT')) {
    if (raw.trim() === '') return null;
    const n = Number(raw);
    if (Number.isNaN(n) || !Number.isFinite(n)) {
      throw new Error(`"${col.name}" expects an integer.`);
    }
    return Math.trunc(n);
  }
  if (
    upperType.includes('REAL') ||
    upperType.includes('FLOAT') ||
    upperType.includes('DOUBLE')
  ) {
    if (raw.trim() === '') return null;
    const n = Number(raw);
    if (Number.isNaN(n) || !Number.isFinite(n)) {
      throw new Error(`"${col.name}" expects a number.`);
    }
    return n;
  }
  if (upperType.includes('BLOB')) {
    if (raw.trim() === '') return new Uint8Array(0);
    try {
      return parseHexInput(raw);
    } catch {
      throw new Error(
        `"${col.name}" expects valid even-length hex bytes (e.g. 48 65 6C 6C 6F).`,
      );
    }
  }
  return raw;
}
