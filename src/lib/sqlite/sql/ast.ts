import type { CellValue, CollationName } from '../core/types';

export type Expr =
  | { kind: 'literal'; value: CellValue }
  | { kind: 'column'; table?: string; name: string }
  | { kind: 'star'; table?: string }
  | { kind: 'unary'; op: string; expr: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr; escape?: Expr }
  | { kind: 'between'; expr: Expr; low: Expr; high: Expr; negated: boolean }
  | { kind: 'isNull'; expr: Expr; negated: boolean }
  | { kind: 'inList'; expr: Expr; list: Expr[]; negated: boolean }
  | { kind: 'inSubquery'; expr: Expr; query: SelectStatement; negated: boolean }
  | { kind: 'subquery'; query: SelectStatement }
  | { kind: 'exists'; query: SelectStatement }
  | {
      kind: 'func';
      name: string;
      args: Expr[];
      distinct?: boolean;
      filter?: Expr;
      over?: WindowSpec;
    }
  | { kind: 'cast'; expr: Expr; targetType: string }
  | {
      kind: 'case';
      baseExpr?: Expr;
      whens: { cond: Expr; then: Expr }[];
      elseExpr?: Expr;
    }
  | { kind: 'rowValue'; items: Expr[] }
  | { kind: 'collate'; expr: Expr; collation: CollationName };

export type WindowFrameBound =
  | { type: 'UNBOUNDED_PRECEDING' }
  | { type: 'UNBOUNDED_FOLLOWING' }
  | { type: 'CURRENT_ROW' }
  | { type: 'PRECEDING'; offset: number }
  | { type: 'FOLLOWING'; offset: number };

export interface WindowSpec {
  refName?: string;
  partitionBy: Expr[];
  orderBy: OrderByItem[];
  frame?: {
    mode: 'ROWS' | 'RANGE';
    start: WindowFrameBound;
    end: WindowFrameBound;
  };
}

export interface CteDef {
  name: string;
  columns?: string[];
  query: SelectStatement;
}

export type CompoundOp = 'UNION' | 'UNION ALL' | 'INTERSECT' | 'EXCEPT';

export interface SelectItem {
  expr: Expr;
  alias?: string;
}

export interface TableRef {
  name: string;
  alias?: string;
  subquery?: SelectStatement;
  columnAliases?: string[];
}

export interface JoinClause {
  type: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS';
  table: TableRef;
  on?: Expr;
  using?: string[];
  natural?: boolean;
}

export interface OrderByItem {
  expr: Expr;
  direction: 'ASC' | 'DESC';
  nocase?: boolean;
  collation?: CollationName;
}

export interface SelectStatement {
  kind: 'select';
  distinct: boolean;
  items: SelectItem[];
  from?: TableRef;
  joins: JoinClause[];
  where?: Expr;
  groupBy: Expr[];
  having?: Expr;
  windows?: Map<string, WindowSpec>;
  unions?: { all: boolean; query: SelectStatement }[];
  compounds?: { op: CompoundOp; query: SelectStatement }[];
  ctes?: { recursive: boolean; defs: CteDef[] };
  valuesRows?: Expr[][];
  orderBy: OrderByItem[];
  limit?: number;
  offset?: number;
}

export type ConflictAction =
  | 'ABORT'
  | 'IGNORE'
  | 'REPLACE'
  | 'FAIL'
  | 'ROLLBACK';

export interface PragmaStatement {
  kind: 'pragma';
  name: string;
  arg?: string;
  value?: string;
}

export interface InsertStatement {
  kind: 'insert';
  table: string;
  columns?: string[];
  rows: Expr[][];
  literalRows?: CellValue[][];
  select?: SelectStatement;
  defaultValues?: boolean;
  orAction?: ConflictAction;
  onConflict?: {
    targetCols?: string[];
    action: 'NOTHING' | 'UPDATE';
    assignments?: { column: string; value: Expr }[];
    where?: Expr;
  };
  returning?: SelectItem[];
}

export interface UpdateStatement {
  kind: 'update';
  table: string;
  alias?: string;
  orAction?: ConflictAction;
  assignments: { column: string; value: Expr }[];
  from?: TableRef;
  joins?: JoinClause[];
  where?: Expr;
  orderBy?: OrderByItem[];
  limit?: number;
  offset?: number;
  returning?: SelectItem[];
}

export interface DeleteStatement {
  kind: 'delete';
  table: string;
  alias?: string;
  where?: Expr;
  orderBy?: OrderByItem[];
  limit?: number;
  offset?: number;
  returning?: SelectItem[];
}

export type TransactionStatement =
  | { kind: 'begin' }
  | { kind: 'commit' }
  | { kind: 'rollback'; savepoint?: string }
  | { kind: 'savepoint'; name: string }
  | { kind: 'release'; name: string };

export interface CreateTableStatement {
  kind: 'createTable';
  ifNotExists: boolean;
  table: string;
  rawSql: string;
}

export interface DropTableStatement {
  kind: 'dropTable';
  ifExists: boolean;
  table: string;
}

export interface CreateViewStatement {
  kind: 'createView';
  ifNotExists: boolean;
  view: string;
  selectSql: string;
  rawSql: string;
}

export interface DropViewStatement {
  kind: 'dropView';
  ifExists: boolean;
  view: string;
}

export interface AlterAddColumnStatement {
  kind: 'alterAddColumn';
  table: string;
  columnDefSql: string;
}

export interface AlterRenameTableStatement {
  kind: 'alterRenameTable';
  table: string;
  newName: string;
}

export interface AlterRenameColumnStatement {
  kind: 'alterRenameColumn';
  table: string;
  oldCol: string;
  newCol: string;
}

export interface AlterDropColumnStatement {
  kind: 'alterDropColumn';
  table: string;
  column: string;
}

export interface CreateIndexStatement {
  kind: 'createIndex';
  unique: boolean;
  ifNotExists: boolean;
  name: string;
  table: string;
  columns: string[];
  rawSql: string;
}

export interface DropIndexStatement {
  kind: 'dropIndex';
  ifExists: boolean;
  name: string;
}

export interface CreateTriggerStatement {
  kind: 'createTrigger';
  ifNotExists: boolean;
  name: string;
  table: string;
  rawSql: string;
}

export interface DropTriggerStatement {
  kind: 'dropTrigger';
  ifExists: boolean;
  name: string;
}

export interface VacuumStatement {
  kind: 'vacuum';
}

export interface ReindexStatement {
  kind: 'reindex';
}

export interface AnalyzeStatement {
  kind: 'analyze';
}

export type Statement =
  | SelectStatement
  | PragmaStatement
  | InsertStatement
  | UpdateStatement
  | DeleteStatement
  | TransactionStatement
  | CreateTableStatement
  | DropTableStatement
  | CreateViewStatement
  | DropViewStatement
  | AlterAddColumnStatement
  | AlterRenameTableStatement
  | AlterRenameColumnStatement
  | AlterDropColumnStatement
  | CreateIndexStatement
  | DropIndexStatement
  | CreateTriggerStatement
  | DropTriggerStatement
  | VacuumStatement
  | ReindexStatement
  | AnalyzeStatement;
