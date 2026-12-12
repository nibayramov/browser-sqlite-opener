/**
 * SQLite error class matching `bun:sqlite`'s `SQLiteError`.
 */
export class SQLiteError extends Error {
  override readonly name = 'SQLiteError' as const;
  errno: number;
  code?: string;
  readonly byteOffset: number;

  constructor(message: string, errno = 1, code?: string, byteOffset = -1) {
    super(message);
    this.errno = errno;
    if (code !== undefined) {
      this.code = code;
    }
    this.byteOffset = byteOffset;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Map an internal engine Error to a `SQLiteError` with accurate SQLite extended
 * error code and `code` string. Leaves `SQLiteError`, `TypeError`, `RangeError`,
 * and non-Error values untouched.
 */
export function wrapSQLiteError(err: unknown, byteOffset = -1): never {
  if (err instanceof SQLiteError) throw err;
  if (err instanceof TypeError || err instanceof RangeError) throw err;
  if (!(err instanceof Error)) throw err;

  const msg = err.message;
  if (/UNIQUE constraint failed/i.test(msg)) {
    throw new SQLiteError(msg, 2067, 'SQLITE_CONSTRAINT_UNIQUE', byteOffset);
  }
  if (/PRIMARY KEY constraint failed/i.test(msg)) {
    throw new SQLiteError(
      msg,
      1555,
      'SQLITE_CONSTRAINT_PRIMARYKEY',
      byteOffset,
    );
  }
  if (/NOT NULL constraint failed/i.test(msg)) {
    throw new SQLiteError(msg, 1299, 'SQLITE_CONSTRAINT_NOTNULL', byteOffset);
  }
  if (/CHECK constraint failed/i.test(msg)) {
    throw new SQLiteError(msg, 275, 'SQLITE_CONSTRAINT_CHECK', byteOffset);
  }
  if (/FOREIGN KEY constraint failed/i.test(msg)) {
    throw new SQLiteError(msg, 787, 'SQLITE_CONSTRAINT_FOREIGNKEY', byteOffset);
  }
  if (/readonly database/i.test(msg)) {
    throw new SQLiteError(msg, 8, 'SQLITE_READONLY', byteOffset);
  }
  if (/unable to open|not found|ENOENT/i.test(msg)) {
    throw new SQLiteError(msg, 14, 'SQLITE_CANTOPEN', byteOffset);
  }
  if (/datatype mismatch/i.test(msg)) {
    throw new SQLiteError(msg, 20, 'SQLITE_MISMATCH', byteOffset);
  }
  if (/too many|out of range/i.test(msg)) {
    throw new SQLiteError(msg, 25, 'SQLITE_RANGE', byteOffset);
  }
  throw new SQLiteError(msg, 1, 'SQLITE_ERROR', byteOffset);
}
