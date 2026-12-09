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

export interface SchemaItem {
  name: string;
  type: SchemaObjectType;
  sql: string | null;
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
  winVals?: CellValue[]
) => CellValue;
