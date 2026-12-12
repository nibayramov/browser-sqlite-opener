import type {
  CellValue,
  ColumnInfo,
  NewColumnDraft,
  QueryResult,
  SchemaItem,
} from '../lib/sqlite/core/types';
import type { LocalFileHandleLike } from '../services/localFileSync';

export interface TablePageQuery {
  tableName: string;
  limit: number;
  offset: number;
  sortColumn: string | null;
  sortDirection: 'ASC' | 'DESC';
  searchTerm: string;
  columns?: ColumnInfo[];
}

export type DeltaKind = 'clean' | 'pages' | 'full';

export type WorkerAction =
  | {
      type: 'openBytes';
      bytes: Uint8Array;
      localHandle?: LocalFileHandleLike | null;
    }
  | { type: 'openFromOpfs'; localHandle?: LocalFileHandleLike | null }
  | { type: 'clearOpfs' }
  | { type: 'createEmpty' }
  | { type: 'close'; clearOpfs?: boolean }
  | { type: 'setLocalHandle'; handle: LocalFileHandleLike | null }
  | { type: 'syncToLocal'; forceFull?: boolean }
  | { type: 'queryPage'; query: TablePageQuery }
  | { type: 'executeSql'; sql: string }
  | { type: 'createTable'; tableName: string; columns: NewColumnDraft[] }
  | { type: 'addColumn'; tableName: string; column: NewColumnDraft }
  | { type: 'dropObject'; kind: 'table' | 'view' | 'index'; name: string }
  | {
      type: 'saveView';
      mode: 'create' | 'edit';
      previousName?: string;
      name: string;
      selectSql: string;
    }
  | {
      type: 'editCell';
      tableName: string;
      columns: ColumnInfo[];
      row: CellValue[];
      colIndex: number;
      newValue: CellValue;
    }
  | {
      type: 'insertRow';
      tableName: string;
      columns: ColumnInfo[];
      values: CellValue[];
    }
  | {
      type: 'deleteRow';
      tableName: string;
      columns: ColumnInfo[];
      row: CellValue[];
    }
  | { type: 'serialize' };

export type WorkerRequest = WorkerAction & { id: number };

export interface MutationResult {
  schema: SchemaItem[];
  fileSize: number;
  opfsSaved: boolean;
  deltaKind: DeltaKind;
  pendingEditCount: number;
}

export interface SyncToLocalResult {
  fileSize: number;
  mode: 'clean' | 'delta' | 'full';
  bytesWritten: number;
  pendingEditCount: number;
}

export type WorkerResultMap = {
  openBytes: { schema: SchemaItem[]; fileSize: number; opfsSaved: boolean };
  openFromOpfs: {
    schema: SchemaItem[];
    fileSize: number;
    opfsSaved: boolean;
    pendingEditCount: number;
  };
  clearOpfs: undefined;
  createEmpty: { schema: SchemaItem[]; fileSize: number; opfsSaved: boolean };
  close: undefined;
  setLocalHandle: undefined;
  syncToLocal: SyncToLocalResult;
  queryPage: { result: QueryResult; totalRows: number };
  executeSql: {
    results: QueryResult[];
    mutated: boolean;
    schema: SchemaItem[];
    fileSize?: number;
    opfsSaved?: boolean;
    deltaKind?: DeltaKind;
    pendingEditCount?: number;
  };
  createTable: MutationResult;
  addColumn: MutationResult;
  dropObject: MutationResult;
  saveView: MutationResult;
  editCell: MutationResult;
  insertRow: MutationResult;
  deleteRow: MutationResult;
  serialize: { bytes: Uint8Array };
};

export type WorkerEvent =
  | {
      kind: 'event';
      type: 'syncProgress';
      percent: number;
      phase: 'delta' | 'full';
    }
  | { kind: 'event'; type: 'opfsSeeded'; ok: boolean };

export type WorkerResponse =
  | { id: number; ok: true; data: WorkerResultMap[keyof WorkerResultMap] }
  | { id: number; ok: false; error: string }
  | WorkerEvent;
