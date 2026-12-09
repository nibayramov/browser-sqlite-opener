import type { SqliteHeader } from './types';

const MAGIC = 'SQLite format 3\0';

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
