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

export type CellValue = string | number | Uint8Array | null;

export interface QueryResult {
  columns: string[];
  values: CellValue[][];
  rowIndices?: number[];
  executionTimeMs: number;
  rowsAffected?: number;
}

export interface QueryHistoryEntry {
  id: string;
  sql: string;
  timestamp: number;
  durationMs: number;
  rowCount: number;
  error?: string;
}
