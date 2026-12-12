import type { MasterRow, SqliteHeader } from '../binary/types';
import type { CachedTableLayout } from '../binary/writer';
import type {
  CellValue,
  CollationName,
  ColumnInfo,
  CompiledExprFn,
  CompiledSource,
  QueryResult,
  RowScope,
  RowTuple,
  TableData,
} from '../core/types';
import type { SubqueryExecutor } from '../eval/expressions';
import type { TableConstraints } from '../schema/constraints';
import type { Expr, SelectStatement } from '../sql/ast';

export interface PkIndexEntry {
  colIdx: number;
  collation: CollationName;
  map: Map<CellValue, number>;
}

export interface SortedColumnSlice {
  rowIndices: Int32Array;
  numKeys: Float64Array | null;
  keys: CellValue[] | null;
  firstNonNull: number;
}

export interface SecondaryIndexEntry {
  name: string;
  colIndices: number[];
  dirs: (1 | -1)[];
  rowCount: number;
  col0Slice: SortedColumnSlice | null;
  prefixGroups: Map<CellValue, SortedColumnSlice> | null;
}

export interface DatabaseSnapshot {
  masterRows: MasterRow[];
  tableCache: Map<string, TableData>;
  autoIncSeq: Map<string, number>;
  dirtyTables: Set<string>;
  patchedTableRows: Map<string, Set<number>>;
  fullRebuildTables: Set<string>;
  tableBinaryRowids: Map<string, number[] | 'contiguous'>;
  schemaDirty: boolean;
  isDirty: boolean;
  tablePageLayouts: Map<string, CachedTableLayout>;
  rawBytes: Uint8Array;
  header: SqliteHeader;
}

export interface SavepointEntry {
  name: string;
  snapshot: DatabaseSnapshot;
}

export interface LazyViewPlan {
  columns: string[];
  tuples: RowTuple[];
  itemFns: CompiledExprFn[];
}

export interface StreamingJoinViewPlan {
  columns: string[];
  itemFns: CompiledExprFn[];
  itemKinds: ('left' | 'post' | 'factCol' | 'other')[];
  itemFactCols: number[];
  leftOnlyItemFns: CompiledExprFn[];
  postDimOnlyItemFns: CompiledExprFn[];
  factDirectCols: number[];
  factNumericFns: CompiledExprFn[];
  factOtherFns: CompiledExprFn[];
  totalSources: number;
  factSrcIdx: number;
  factRootPage: number;
  factColCount: number;
  factRowidAliasIdx: number;
  factColMask?: Uint8Array;
  factMaxNeededCol?: number;
  factKeyCol0: number;
  uniqueLeft: Map<CellValue, RowTuple>;
  postDim?: {
    srcIdx: number;
    factKeyCol: number;
    uniqueRight: Map<CellValue, CellValue[]>;
  };
  totalRows: number | null;
}

export interface ExternalKeyFilter {
  colIdx: number;
  colName: string;
  allowedKeys: Set<CellValue>;
}

export interface PreparedSelectTuples {
  sources: CompiledSource[];
  expandedItems: { expr: Expr; label: string }[];
  needsAggregation: boolean;
  tuples: RowTuple[];
  singleTableRows?: CellValue[][];
  streamSingleTable?: (onRow: (row: CellValue[]) => void) => void;
  streamTuples?: (onTuple: (tuple: RowTuple) => void) => void;
}

export interface ProjectedEntry {
  values: CellValue[];
  tuple: RowTuple;
  aggVals?: CellValue[];
  winVals?: CellValue[];
}

export interface EngineContext {
  rawBytes: Uint8Array;
  header: SqliteHeader;
  masterRows: MasterRow[];
  isDirty: boolean;
  dirtyTables: Set<string>;
  patchedTableRows: Map<string, Set<number>>;
  fullRebuildTables: Set<string>;
  tableBinaryRowids: Map<string, number[] | 'contiguous'>;
  schemaDirty: boolean;
  tablePageLayouts: Map<string, CachedTableLayout>;
  cteStack: Map<string, { columns: string[]; rows: CellValue[][] }>[];
  foreignKeysEnabled: boolean;
  userVersion: number;
  applicationId: number;
  lastInsertRowid: number;
  autoIncSeq: Map<string, number>;
  constraintsCache: Map<string, TableConstraints>;
  txBaseSnapshot: DatabaseSnapshot | null;
  savepoints: SavepointEntry[];
  tableCache: Map<string, TableData>;
  projectedTableCache: Map<
    string,
    { colMask: Uint8Array; rows: CellValue[][] }
  >;
  viewCache: Map<string, TableData>;
  lazyViewCache: Map<string, LazyViewPlan>;
  streamingJoinViewCache: Map<string, StreamingJoinViewPlan | null>;
  columnsCache: Map<string, ColumnInfo[]>;
  tableRowCountCache: Map<string, number>;
  tableIndexMap: Map<string, Map<string, number>> | null;
  pkIndexCache: Map<string, PkIndexEntry | null>;
  secondaryIndexCache: Map<string, Map<string, SecondaryIndexEntry>>;
  schemaVersion: number;
  onRowChange?: (
    op: 'insert' | 'update' | 'delete',
    tableName: string,
    rowid: number | bigint,
    schemaName: string,
  ) => void;

  markTableDirty(tableName: string, modifiedColIndices?: Set<number>): void;
  markTableRowsPatched(
    tableName: string,
    rowIndices: number[],
    modifiedColIndices: Set<number>,
  ): void;
  markSchemaDirty(): void;
  getTableColumns(name: string): ColumnInfo[];
  getSourceColumnNames(name: string): string[];
  getSourceColumnCollations(name: string): (CollationName | undefined)[];
  getActiveCte(
    name: string,
  ): { columns: string[]; rows: CellValue[][] } | undefined;
  getIndexRootPage(tableName: string, colName: string): number | null;
  getCachedRowCount(name: string, rootpage: number): number;
  readTableData(name: string): TableData;
  readTableRowsForQuery(name: string, neededCols?: Set<number>): CellValue[][];
  ensureMutableTable(tableName: string): {
    master: MasterRow;
    data: TableData;
    cols: ColumnInfo[];
  };
  execRaw(sql: string): QueryResult[];
  executeSelect(
    stmt: SelectStatement,
    start: number,
    outerScope?: RowScope,
  ): QueryResult;
  executeSelectCore(
    stmt: SelectStatement,
    start: number,
    skipOrderAndLimit: boolean,
    externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
    outerScope?: RowScope,
  ): QueryResult;
  prepareSelectTuples(
    stmt: SelectStatement,
    execSubquery: SubqueryExecutor,
    externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
    projectedOutputIndices?: Set<number>,
    outerScope?: RowScope,
  ): PreparedSelectTuples;
}
