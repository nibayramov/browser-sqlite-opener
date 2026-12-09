import type { Database } from './database';

export type TypedArrayLike =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array
  | DataView;

export type SQLQueryBindingValue =
  | string
  | bigint
  | TypedArrayLike
  | ArrayBufferLike
  | number
  | boolean
  | null;

export type SQLQueryBindings =
  | SQLQueryBindingValue
  | Record<string, SQLQueryBindingValue>;

export type SQLFunctionResult =
  | string
  | bigint
  | TypedArrayLike
  | ArrayBufferLike
  | number
  | boolean
  | null
  | undefined
  | void;

export interface DatabaseOptions {
  readonly?: boolean | undefined;
  create?: boolean | undefined;
  readwrite?: boolean | undefined;
  safeIntegers?: boolean | undefined;
  strict?: boolean | undefined;
}

export interface Changes {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface FunctionOptions {
  varargs?: boolean | undefined;
  deterministic?: boolean | undefined;
  directOnly?: boolean | undefined;
  safeIntegers?: boolean | undefined;
}

export interface AggregateOptions<T = any> extends FunctionOptions {
  start?: T | (() => T) | undefined;
  step: (accumulator: T, ...args: any[]) => T | void;
  inverse?: ((accumulator: T, ...args: any[]) => T | void) | null | undefined;
  result?: ((accumulator: T) => SQLFunctionResult) | null | undefined;
}

export type UpdateHook = (
  this: Database,
  database: Database,
  tableName: string,
  rowid: number | bigint,
  schemaName: string
) => void;

export type ColumnTypeName = 'INTEGER' | 'FLOAT' | 'TEXT' | 'BLOB' | 'NULL' | null;
