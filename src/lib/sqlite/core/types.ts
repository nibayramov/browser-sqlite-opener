import type { Database } from '../engine/database';

export type SchemaObjectType = 'table' | 'view' | 'index' | 'trigger';

export type CollationName = 'BINARY' | 'NOCASE' | 'RTRIM';

export interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: boolean;
  dflt_value: string | null;
  pk: boolean;
  collation?: CollationName;
  autoincrement?: boolean;
  generatedExpr?: string;
  generatedStored?: boolean;
}

export interface NewColumnDraft {
  name: string;
  type: string;
  pk: boolean;
  notnull: boolean;
  dflt_value: string;
}

export interface IndexColumnInfo {
  name: string;
  order?: 'ASC' | 'DESC';
  collation?: string;
  isExpression?: boolean;
}

export interface SchemaItem {
  name: string;
  type: SchemaObjectType;
  sql: string | null;
  tableName?: string;
  unique?: boolean;
  partialWhere?: string;
  indexColumns?: IndexColumnInfo[];
  rowCount?: number;
  columns?: ColumnInfo[];
}

export type CellValue = string | number | bigint | Uint8Array | null;

export interface QueryResult {
  columns: string[];
  values: CellValue[][];
  rowIndices?: number[];
  executionTimeMs: number;
  rowsAffected?: number;
  freshRows?: boolean;
}

export interface TableData {
  columns: string[];
  rows: CellValue[][];
}

export type RowScope = Record<string, CellValue>;

export type RowTuple = (CellValue[] | null)[];

export interface CompiledSource {
  alias: string;
  tableName: string;
  columns: string[];
  colMap: Map<string, number>;
  collations?: (CollationName | undefined)[];
}

export type CompiledExprFn = (
  tuple: RowTuple,
  outVals?: CellValue[],
  aggVals?: CellValue[],
  winVals?: CellValue[],
) => CellValue;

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
  | undefined;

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

export type BivariantCallback<Args extends unknown[], R> = {
  bivarianceHack(...args: Args): R;
}['bivarianceHack'];

export interface AggregateOptions<T = unknown> extends FunctionOptions {
  start?: T | (() => T) | undefined;
  step: BivariantCallback<[accumulator: T, ...args: unknown[]], T | undefined>;
  inverse?:
    | BivariantCallback<[accumulator: T, ...args: unknown[]], T | undefined>
    | null
    | undefined;
  result?:
    | BivariantCallback<[accumulator: T], SQLFunctionResult>
    | null
    | undefined;
}

export type UpdateHook = (
  this: Database,
  database: Database,
  tableName: string,
  rowid: number | bigint,
  schemaName: string,
) => void;

export type ColumnTypeName =
  | 'INTEGER'
  | 'FLOAT'
  | 'TEXT'
  | 'BLOB'
  | 'NULL'
  | null;
