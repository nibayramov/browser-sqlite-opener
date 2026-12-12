import { parseSqliteHeader } from '../binary/header';
import {
  countTableBTreeRows,
  findTableRowidExtreme,
  readSqliteMaster,
} from '../binary/tableBTree';
import { type RowidTracker, readTableRowsDirect } from '../binary/tableScanner';
import type { MasterRow, SqliteHeader } from '../binary/types';
import {
  type CachedTableLayout,
  findAutoIndexColumnGroups,
  preparePatchedLeafPages,
  type ReusableTableSource,
  type SerializableTable,
  serializeSqliteDatabase,
  serializeSqliteDatabaseWithMetadata,
  type TablePatchSpec,
  tryPatchDatabaseInPlaceDetailed,
} from '../binary/writer';
import { constants } from '../core/constants';
import { SQLiteError, wrapSQLiteError } from '../core/error';
import type {
  AggregateOptions,
  BivariantCallback,
  CellValue,
  Changes,
  CollationName,
  ColumnInfo,
  DatabaseOptions,
  FunctionOptions,
  NewColumnDraft,
  QueryResult,
  RowScope,
  SchemaItem,
  SQLFunctionResult,
  SQLQueryBindings,
  TableData,
  UpdateHook,
} from '../core/types';
import {
  type CustomAggregateFunction,
  type CustomFunctionRegistry,
  type CustomScalarFunction,
  popCustomRegistry,
  pushCustomRegistry,
} from '../eval/customFunctions';
import {
  parseDefaultLiteral,
  type SubqueryExecutor,
} from '../eval/expressions';
import {
  getRowidAliasIndex,
  type TableConstraints,
} from '../schema/constraints';
import {
  parseCreateTableColumns,
  parseIndexDetails,
  parseIndexLeadingColumn,
} from '../schema/ddlParser';
import {
  formatColumnDefSql,
  splitTopLevelCommas,
  unquoteIdent,
} from '../schema/sqlFormat';
import type { Statement as AstStatement, SelectStatement } from '../sql/ast';
import { bindSqlParams, scanSqlParams } from '../sql/params';
import { SqlParser, tryParseFastLiteralInsert } from '../sql/parser';
import { splitSqlStatements, tokenize } from '../sql/tokenizer';
import {
  addColumnFromSql,
  createTable as ddlCreateTable,
  createView as ddlCreateView,
  dropColumn as ddlDropColumn,
  dropTable as ddlDropTable,
  dropView as ddlDropView,
  renameColumn as ddlRenameColumn,
  renameTable as ddlRenameTable,
  updateView as ddlUpdateView,
  executeCreateIndex,
  executeCreateTable,
  executeCreateTrigger,
  executeCreateView,
  executeDropIndex,
  executeDropTable,
  executeDropTrigger,
  executeDropView,
} from './ddlExecutor';
import { executeDelete, executeInsert, executeUpdate } from './dmlExecutor';
import {
  type FastPageResult,
  readTablePageFast as fastReadTablePage,
  searchTablePageFast as fastSearchTablePage,
  sortTablePageFast as fastSortTablePage,
} from './fastPagination';
import { executePragma } from './pragmaExecutor';
import {
  executeSelect as runSelect,
  executeSelectCore as runSelectCore,
} from './selectExecutor';
import { prepareSelectTuples as planSelectTuples } from './selectPlanner';
import { Statement, type StatementHost } from './statement';
import {
  beginTransaction,
  commitTransaction,
  createSavepoint,
  releaseSavepoint,
  rollbackTransaction,
} from './transactions';
import type {
  DatabaseSnapshot,
  EngineContext,
  ExternalKeyFilter,
  LazyViewPlan,
  PkIndexEntry,
  PreparedSelectTuples,
  SavepointEntry,
  SecondaryIndexEntry,
  StreamingJoinViewPlan,
} from './types';
import { getViewColumnInfos, getViewColumnNames } from './viewPlanner';

export interface SyncFileHooks {
  existsSync(path: string): boolean;
  readFileSync(path: string): Uint8Array;
  writeFileSync(path: string, bytes: Uint8Array): void;
}

let syncFileHooks: SyncFileHooks | null = null;

/**
 * Register synchronous filesystem hooks (called automatically by `./node`).
 * Enables `new Database("path/to/file.db")` to load and persist files synchronously.
 */
export function registerSyncFileHooks(hooks: SyncFileHooks): void {
  syncFileHooks = hooks;
}

let nextDatabaseHandle = 1;
const MAX_CACHED_SQL_BYTES = 64 * 1024;

function isBinaryInput(val: unknown): val is ArrayBufferView | ArrayBufferLike {
  if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) return true;
  if (
    typeof SharedArrayBuffer !== 'undefined' &&
    val instanceof SharedArrayBuffer
  )
    return true;
  return false;
}

function toUint8ArrayView(
  input: ArrayBufferView | ArrayBufferLike,
): Uint8Array {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

function createEmptyBytes(): Uint8Array {
  return serializeSqliteDatabase({ tables: [], views: [], triggers: [] });
}

interface ResolvedOpenOptions {
  readonly: boolean;
  create: boolean;
  safeIntegers: boolean;
  strict: boolean;
}

function resolveOpenOptions(
  options?: number | DatabaseOptions,
): ResolvedOpenOptions {
  if (options === undefined) {
    return {
      readonly: false,
      create: true,
      safeIntegers: false,
      strict: false,
    };
  }
  if (typeof options === 'number') {
    const isRo = (options & constants.SQLITE_OPEN_READONLY) !== 0;
    const isRw = (options & constants.SQLITE_OPEN_READWRITE) !== 0;
    const isCreate = (options & constants.SQLITE_OPEN_CREATE) !== 0;
    if (isRo && (isRw || isCreate)) {
      throw new TypeError(
        'Cannot combine SQLITE_OPEN_READONLY with SQLITE_OPEN_READWRITE or SQLITE_OPEN_CREATE',
      );
    }
    return {
      readonly: isRo,
      create: isCreate,
      safeIntegers: false,
      strict: false,
    };
  }

  const hasReadonly = options.readonly !== undefined;
  const hasReadwrite = options.readwrite !== undefined;
  const hasCreate = options.create !== undefined;

  if (
    options.readonly === true &&
    (options.create === true || options.readwrite === true)
  ) {
    throw new TypeError(
      'Cannot open database with readonly: true alongside create: true or readwrite: true',
    );
  }

  let readonly = false;
  let create = true;

  if (!hasReadonly && !hasReadwrite && !hasCreate) {
    readonly = false;
    create = true;
  } else if (options.readonly === true || options.readwrite === false) {
    readonly = true;
    create = false;
  } else {
    readonly = false;
    if (hasCreate) {
      create = Boolean(options.create);
    } else if (options.readwrite === true) {
      create = false;
    } else {
      create = true;
    }
  }

  return {
    readonly,
    create,
    safeIntegers: Boolean(options.safeIntegers),
    strict: Boolean(options.strict),
  };
}

function isWriteSqlStatement(sql: string): boolean {
  try {
    const parsed = scanSqlParams(sql);
    const probe = bindSqlParams(sql, parsed, [], {
      strict: false,
      safeIntegers: false,
    });
    const ast = new SqlParser(tokenize(probe), probe).parseSingle();
    if (!ast) return false;
    switch (ast.kind) {
      case 'select':
      case 'begin':
      case 'commit':
      case 'rollback':
      case 'savepoint':
      case 'release':
        return false;
      case 'pragma':
        return ast.value !== undefined;
      default:
        return true;
    }
  } catch {
    return false;
  }
}

export class Database implements EngineContext, Disposable {
  static MAX_QUERY_CACHE_SIZE = 20;

  readonly filename: string;
  readonly handle: number;

  // EngineContext state
  rawBytes: Uint8Array;
  header: SqliteHeader;
  masterRows: MasterRow[];
  private _isDirty = false;
  dirtyTables = new Set<string>();
  patchedTableRows = new Map<string, Set<number>>();
  fullRebuildTables = new Set<string>();
  tableBinaryRowids = new Map<string, number[] | 'contiguous'>();
  schemaDirty = false;
  tablePageLayouts = new Map<string, CachedTableLayout>();
  cteStack: Map<string, { columns: string[]; rows: CellValue[][] }>[] = [];
  foreignKeysEnabled = false;
  userVersion = 0;
  applicationId = 0;
  lastInsertRowid = 0;
  autoIncSeq = new Map<string, number>();
  constraintsCache = new Map<string, TableConstraints>();
  txBaseSnapshot: DatabaseSnapshot | null = null;
  savepoints: SavepointEntry[] = [];

  tableCache = new Map<string, TableData>();
  projectedTableCache = new Map<
    string,
    { colMask: Uint8Array; rows: CellValue[][] }
  >();
  viewCache = new Map<string, TableData>();
  lazyViewCache = new Map<string, LazyViewPlan>();
  streamingJoinViewCache = new Map<string, StreamingJoinViewPlan | null>();
  columnsCache = new Map<string, ColumnInfo[]>();
  tableRowCountCache = new Map<string, number>();
  tableIndexMap: Map<string, Map<string, number>> | null = null;
  pkIndexCache = new Map<string, PkIndexEntry | null>();
  secondaryIndexCache = new Map<string, Map<string, SecondaryIndexEntry>>();
  schemaVersion = 0;
  onRowChange?: (
    op: 'insert' | 'update' | 'delete',
    tableName: string,
    rowid: number | bigint,
    schemaName: string,
  ) => void;

  // bun:sqlite connection state
  private readonly _readonly: boolean;
  private readonly _strict: boolean;
  private readonly _safeIntegers: boolean;
  private readonly _filePath: string | null;
  private _closed = false;
  private _busyDepth = 0;

  private readonly queryCache = new Map<
    string,
    Statement<unknown, SQLQueryBindings[]>
  >();
  private readonly openStatements = new Set<
    Statement<unknown, SQLQueryBindings[]>
  >();

  private readonly scalarFuncs = new Map<
    string,
    Map<number, CustomScalarFunction>
  >();
  private readonly aggFuncs = new Map<
    string,
    Map<number, CustomAggregateFunction>
  >();

  private _onInsert: UpdateHook | null = null;
  private _onUpdate: UpdateHook | null = null;
  private _onDelete: UpdateHook | null = null;

  private readonly funcRegistry: CustomFunctionRegistry;
  private readonly stmtHost: StatementHost;

  constructor(
    filename?: string | ArrayBufferView | ArrayBufferLike,
    options?: number | DatabaseOptions,
  ) {
    this.handle = nextDatabaseHandle++;

    let initialBytes: Uint8Array;
    if (isBinaryInput(filename)) {
      const opts = resolveOpenOptions(options);
      this.filename = ':memory:';
      this._readonly = opts.readonly;
      this._strict = opts.strict;
      this._safeIntegers = opts.safeIntegers;
      this._filePath = null;
      const view = toUint8ArrayView(filename);
      initialBytes = view.byteLength > 0 ? view : createEmptyBytes();
    } else {
      const opts = resolveOpenOptions(options);
      const rawName = filename ?? ':memory:';
      this.filename = rawName === '' ? ':memory:' : rawName;
      this._readonly = opts.readonly;
      this._strict = opts.strict;
      this._safeIntegers = opts.safeIntegers;

      const isMemory =
        rawName === '' || rawName === ':memory:' || rawName === undefined;
      if (isMemory) {
        this._filePath = null;
        initialBytes = createEmptyBytes();
      } else {
        this._filePath = rawName;
        if (syncFileHooks) {
          if (syncFileHooks.existsSync(rawName)) {
            const diskBytes = syncFileHooks.readFileSync(rawName);
            initialBytes =
              diskBytes.byteLength > 0 ? diskBytes : createEmptyBytes();
          } else if (opts.create && !opts.readonly) {
            initialBytes = createEmptyBytes();
            syncFileHooks.writeFileSync(rawName, initialBytes);
          } else {
            throw new SQLiteError(
              `unable to open database file: ${rawName}`,
              14,
              'SQLITE_CANTOPEN',
            );
          }
        } else {
          if (!opts.create || opts.readonly) {
            throw new SQLiteError(
              `unable to open database file: ${rawName}`,
              14,
              'SQLITE_CANTOPEN',
            );
          }
          initialBytes = createEmptyBytes();
        }
      }
    }

    try {
      this.rawBytes = initialBytes;
      this.header = parseSqliteHeader(initialBytes);
      this.masterRows = readSqliteMaster(initialBytes, this.header);
      this.userVersion = this.header.userVersion;
      this.applicationId = this.header.applicationId;
    } catch (err) {
      wrapSQLiteError(err);
    }

    const self = this;

    this.funcRegistry = {
      findScalar(
        name: string,
        argCount: number,
      ): CustomScalarFunction | undefined {
        const byArity = self.scalarFuncs.get(name.toLowerCase());
        if (!byArity) return undefined;
        return byArity.get(argCount) ?? byArity.get(-1);
      },
      findAggregate(
        name: string,
        argCount: number,
      ): CustomAggregateFunction | undefined {
        const byArity = self.aggFuncs.get(name.toLowerCase());
        if (!byArity) return undefined;
        return byArity.get(argCount) ?? byArity.get(-1);
      },
      hasAggregateName(name: string): boolean {
        return self.aggFuncs.has(name.toLowerCase());
      },
      enterBusy(): void {
        self._busyDepth++;
      },
      exitBusy(): void {
        self._busyDepth--;
      },
    };

    this.onRowChange = (op, tableName, rowid, schemaName) => {
      const hook =
        op === 'insert'
          ? this._onInsert
          : op === 'update'
            ? this._onUpdate
            : this._onDelete;
      if (!hook) return;
      const formattedRowid = this._safeIntegers
        ? typeof rowid === 'bigint'
          ? rowid
          : BigInt(Math.trunc(rowid))
        : typeof rowid === 'bigint'
          ? Number(rowid)
          : rowid;
      this._busyDepth++;
      try {
        hook.call(this, this, tableName, formattedRowid, schemaName);
      } catch (err) {
        queueMicrotask(() => {
          throw err;
        });
      } finally {
        this._busyDepth--;
      }
    };

    this.stmtHost = {
      get isClosed() {
        return self._closed;
      },
      get isReadonly() {
        return self._readonly;
      },
      get isStrict() {
        return self._strict;
      },
      get defaultSafeIntegers() {
        return self._safeIntegers;
      },
      get hasRowHooks() {
        return (
          self._onInsert !== null ||
          self._onUpdate !== null ||
          self._onDelete !== null
        );
      },
      engineContext: self,
      assertUsable() {
        self.assertNotBusy();
      },
      execSingleInternal(sql: string, isWrite: boolean): QueryResult {
        return self.execSingleWithContext(sql, isWrite);
      },
      execAstInternal(ast: AstStatement, isWrite: boolean): QueryResult {
        return self.execAstWithContext(ast, isWrite);
      },
      afterDirectWrite() {
        self.flushFileIfNeeded();
      },
      getLastInsertRowid(): number | bigint {
        return self.lastInsertRowid;
      },
      getTableColumns(tableName: string) {
        return self.getTableColumns(tableName);
      },
      getSourceColumnNames(name: string) {
        return self.getSourceColumnNames(name);
      },
    };
  }

  static open(filename?: string, options?: number | DatabaseOptions): Database {
    return new Database(filename, options);
  }

  static deserialize(
    serialized: ArrayBufferView | ArrayBufferLike,
    isReadOnly?: boolean,
  ): Database;
  static deserialize(
    serialized: ArrayBufferView | ArrayBufferLike,
    options?: Pick<DatabaseOptions, 'readonly' | 'strict' | 'safeIntegers'>,
  ): Database;
  static deserialize(
    serialized: ArrayBufferView | ArrayBufferLike,
    optionsOrReadOnly?:
      | boolean
      | Pick<DatabaseOptions, 'readonly' | 'strict' | 'safeIntegers'>,
  ): Database {
    const opts: DatabaseOptions =
      typeof optionsOrReadOnly === 'boolean'
        ? { readonly: optionsOrReadOnly }
        : (optionsOrReadOnly ?? {});
    return new Database(serialized, opts);
  }

  static createEmpty(): Database {
    return new Database(':memory:');
  }

  static setCustomSQLite(_path: string): boolean {
    return false;
  }

  // --------------------------------------------------------------------------
  // Dirty Tracking & Cache Invalidation
  // --------------------------------------------------------------------------

  get isDirty(): boolean {
    return this._isDirty;
  }
  set isDirty(value: boolean) {
    this._isDirty = value;
    if (value) {
      this.invalidateDerivedCaches();
    }
  }

  private invalidateDerivedCaches(): void {
    if (this.viewCache.size > 0) this.viewCache.clear();
    if (this.lazyViewCache.size > 0) this.lazyViewCache.clear();
    if (this.streamingJoinViewCache.size > 0)
      this.streamingJoinViewCache.clear();
    if (this.tableRowCountCache.size > 0) this.tableRowCountCache.clear();
    if (this.projectedTableCache.size > 0) this.projectedTableCache.clear();
    this.tableIndexMap = null;
  }

  private getEffectiveRowidAliasIndex(
    cols: ColumnInfo[],
    tableSql: string,
  ): number {
    let aliasIdx = getRowidAliasIndex(cols);
    if (
      aliasIdx >= 0 &&
      (/\bPRIMARY\s+KEY\s+DESC\b/i.test(tableSql) ||
        /\bPRIMARY\s+KEY\s*\([^)]*\bDESC\b[^)]*\)/i.test(tableSql))
    ) {
      aliasIdx = -1;
    }
    return aliasIdx;
  }

  private getIndexedColumnsForTable(
    tableKey: string,
    tableSql: string,
    cols: ColumnInfo[],
    effectiveRowidAliasIdx: number,
  ): Set<number> | 'all' {
    const indexed = new Set<number>();
    if (effectiveRowidAliasIdx >= 0) indexed.add(effectiveRowidAliasIdx);

    const autoGroups = findAutoIndexColumnGroups(
      tableSql,
      cols,
      effectiveRowidAliasIdx,
    );
    for (let i = 0; i < autoGroups.length; i++) {
      const g = autoGroups[i];
      for (let j = 0; j < g.length; j++) indexed.add(g[j].colIdx);
    }

    let colByLower: Map<string, number> | null = null;
    for (let i = 0; i < this.masterRows.length; i++) {
      const m = this.masterRows[i];
      if (m.type !== 'index' || m.sql === null || m.rootpage < 2) continue;
      if (m.tbl_name.toLowerCase() !== tableKey) continue;
      if (/\bWHERE\b/i.test(m.sql)) return 'all';
      const match = m.sql.match(
        /\bON\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*\(([\s\S]+)\)\s*;?\s*$/i,
      );
      if (!match) return 'all';
      if (!colByLower) {
        colByLower = new Map<string, number>();
        for (let c = 0; c < cols.length; c++)
          colByLower.set(cols[c].name.toLowerCase(), cols[c].cid);
      }
      const items = splitTopLevelCommas(match[1]);
      for (let k = 0; k < items.length; k++) {
        const item = items[k].trim();
        if (!item || item.includes('(')) return 'all';
        const cm = item.match(/^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)/);
        if (!cm) return 'all';
        const cid = colByLower.get(unquoteIdent(cm[1]).toLowerCase());
        if (cid === undefined) return 'all';
        indexed.add(cid);
      }
    }
    return indexed;
  }

  private invalidateSecondaryIndexes(
    key: string,
    modifiedColIndices?: Set<number>,
  ): void {
    if (!modifiedColIndices) {
      this.secondaryIndexCache.delete(key);
      return;
    }
    const tblMap = this.secondaryIndexCache.get(key);
    if (!tblMap) return;
    for (const [idxName, entry] of tblMap.entries()) {
      for (let i = 0; i < entry.colIndices.length; i++) {
        if (modifiedColIndices.has(entry.colIndices[i])) {
          tblMap.delete(idxName);
          break;
        }
      }
    }
    if (tblMap.size === 0) this.secondaryIndexCache.delete(key);
  }

  markTableDirty(tableName: string, modifiedColIndices?: Set<number>): void {
    const key = tableName.toLowerCase();
    this.dirtyTables.add(key);
    this.fullRebuildTables.add(key);
    this.patchedTableRows.delete(key);
    this.tablePageLayouts.delete(key);
    this.invalidateSecondaryIndexes(key, modifiedColIndices);
    this._isDirty = true;
    this.invalidateDerivedCaches();
  }

  markTableRowsPatched(
    tableName: string,
    rowIndices: number[],
    modifiedColIndices: Set<number>,
  ): void {
    const key = tableName.toLowerCase();
    this.dirtyTables.add(key);
    this.invalidateSecondaryIndexes(key, modifiedColIndices);
    this._isDirty = true;
    this.invalidateDerivedCaches();

    if (this.fullRebuildTables.has(key)) return;

    const master = this.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === key,
    );
    if (!master || master.rootpage < 2 || !master.sql) {
      this.fullRebuildTables.add(key);
      this.patchedTableRows.delete(key);
      this.tablePageLayouts.delete(key);
      return;
    }

    const cols = this.getTableColumns(master.name);
    const effectiveAlias = this.getEffectiveRowidAliasIndex(cols, master.sql);
    const indexedCols = this.getIndexedColumnsForTable(
      key,
      master.sql,
      cols,
      effectiveAlias,
    );
    if (indexedCols === 'all') {
      this.fullRebuildTables.add(key);
      this.patchedTableRows.delete(key);
      this.tablePageLayouts.delete(key);
      return;
    }
    for (const colIdx of modifiedColIndices) {
      if (indexedCols.has(colIdx)) {
        this.fullRebuildTables.add(key);
        this.patchedTableRows.delete(key);
        this.tablePageLayouts.delete(key);
        return;
      }
    }

    let set = this.patchedTableRows.get(key);
    if (!set) {
      set = new Set<number>();
      this.patchedTableRows.set(key, set);
    }
    for (let i = 0; i < rowIndices.length; i++) {
      set.add(rowIndices[i]);
      if (set.size > 512) {
        this.fullRebuildTables.add(key);
        this.patchedTableRows.delete(key);
        this.tablePageLayouts.delete(key);
        return;
      }
    }
  }

  markSchemaDirty(): void {
    this.schemaDirty = true;
    this.secondaryIndexCache.clear();
    this.isDirty = true;
  }

  // --------------------------------------------------------------------------
  // Internal Guards & File Flush
  // --------------------------------------------------------------------------

  private assertNotBusy(): void {
    if (this._busyDepth > 0) {
      throw new TypeError('This database connection is busy executing a query');
    }
  }

  /** @internal */
  assertOpen(): void {
    this.assertNotBusy();
    if (this._closed) {
      throw new SQLiteError('Database has closed', 21, 'SQLITE_MISUSE');
    }
  }

  private flushFileIfNeeded(): void {
    if (
      this._filePath &&
      !this._readonly &&
      syncFileHooks &&
      this._isDirty &&
      this.txBaseSnapshot === null
    ) {
      syncFileHooks.writeFileSync(this._filePath, this.exportBytes());
    }
  }

  private execSingleWithContext(sql: string, isWrite: boolean): QueryResult {
    this.assertNotBusy();
    if (isWrite && this._readonly) {
      throw new SQLiteError(
        'attempt to write a readonly database',
        8,
        'SQLITE_READONLY',
      );
    }
    pushCustomRegistry(this.funcRegistry);
    try {
      const results = this.execRaw(sql);
      if (isWrite || this._isDirty) {
        this.flushFileIfNeeded();
      }
      return (
        results[0] ?? {
          columns: [],
          values: [],
          executionTimeMs: 0,
          rowsAffected: 0,
        }
      );
    } catch (err) {
      wrapSQLiteError(err);
    } finally {
      popCustomRegistry();
    }
  }

  private execAstWithContext(
    stmt: AstStatement,
    isWrite: boolean,
  ): QueryResult {
    this.assertNotBusy();
    if (isWrite && this._readonly) {
      throw new SQLiteError(
        'attempt to write a readonly database',
        8,
        'SQLITE_READONLY',
      );
    }
    pushCustomRegistry(this.funcRegistry);
    try {
      const start = performance.now();
      const res = this.execParsedStatement(stmt, start);
      if (isWrite || this._isDirty) {
        this.flushFileIfNeeded();
      }
      return res;
    } catch (err) {
      wrapSQLiteError(err);
    } finally {
      popCustomRegistry();
    }
  }

  // --------------------------------------------------------------------------
  // EngineContext Helpers
  // --------------------------------------------------------------------------

  getActiveCte(
    name: string,
  ): { columns: string[]; rows: CellValue[][] } | undefined {
    const key = name.toLowerCase();
    for (let i = this.cteStack.length - 1; i >= 0; i--) {
      const hit = this.cteStack[i].get(key);
      if (hit) return hit;
    }
    return undefined;
  }

  getIndexRootPage(tableName: string, colName: string): number | null {
    if (!this.tableIndexMap) {
      this.tableIndexMap = new Map<string, Map<string, number>>();
      for (const r of this.masterRows) {
        if (r.type !== 'index' || r.rootpage <= 0) continue;
        const tblKey = r.tbl_name.toLowerCase();
        const tblMaster = this.masterRows.find(
          (m) => m.type === 'table' && m.name.toLowerCase() === tblKey,
        );
        const leadCol = parseIndexLeadingColumn(r, tblMaster?.sql ?? null);
        if (!leadCol) continue;
        const colKey = leadCol.toLowerCase();
        let colMap = this.tableIndexMap.get(tblKey);
        if (!colMap) {
          colMap = new Map<string, number>();
          this.tableIndexMap.set(tblKey, colMap);
        }
        if (!colMap.has(colKey)) {
          colMap.set(colKey, r.rootpage);
        }
      }
    }
    return (
      this.tableIndexMap
        .get(tableName.toLowerCase())
        ?.get(colName.toLowerCase()) ?? null
    );
  }

  getCachedRowCount(name: string, rootpage: number): number {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached.rows.length;
    const cnt = this.tableRowCountCache.get(key);
    if (cnt !== undefined) return cnt;
    const computed =
      rootpage > 0
        ? countTableBTreeRows(this.rawBytes, this.header, rootpage)
        : 0;
    this.tableRowCountCache.set(key, computed);
    return computed;
  }

  getSourceColumnNames(name: string): string[] {
    const cte = this.getActiveCte(name);
    if (cte) return cte.columns;
    const key = name.toLowerCase();
    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return ['type', 'name', 'tbl_name', 'rootpage', 'sql'];
    }
    const master = this.masterRows.find(
      (r) =>
        (r.type === 'table' || r.type === 'view') &&
        r.name.toLowerCase() === key,
    );
    if (!master) {
      throw new Error(`No such table or view: "${name}"`);
    }
    if (master.type === 'table') {
      const cols = this.getTableColumns(master.name);
      if (cols.length > 0) return cols.map((c) => c.name);
    }
    if (master.type === 'view') {
      return getViewColumnNames(this, master.name, master.sql);
    }
    return this.readTableData(master.name).columns;
  }

  getSourceColumnCollations(name: string): (CollationName | undefined)[] {
    const key = name.toLowerCase();
    if (key === 'sqlite_master' || key === 'sqlite_schema') return [];
    const master = this.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === key,
    );
    if (!master) return [];
    return this.getTableColumns(master.name).map((c) => c.collation);
  }

  readTableRowsForQuery(name: string, neededCols?: Set<number>): CellValue[][] {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached.rows;

    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return this.readTableData(name).rows;
    }

    const master = this.masterRows.find(
      (r) =>
        (r.type === 'table' || r.type === 'view') &&
        r.name.toLowerCase() === key,
    );
    if (master?.type !== 'table' || master.rootpage <= 0) {
      return this.readTableData(name).rows;
    }

    const colInfos = this.getTableColumns(master.name);
    const colCount = colInfos.length;
    if (!neededCols || colCount === 0 || neededCols.size >= colCount) {
      return this.readTableData(name).rows;
    }

    const projCached = this.projectedTableCache.get(key);
    if (projCached) {
      let allCovered = true;
      for (const c of neededCols) {
        if (c >= projCached.colMask.length || projCached.colMask[c] === 0) {
          allCovered = false;
          break;
        }
      }
      if (allCovered) return projCached.rows;
    }

    const colMask = new Uint8Array(colCount);
    let maxNeededCol = -1;
    if (projCached) {
      for (let c = 0; c < projCached.colMask.length && c < colCount; c++) {
        if (projCached.colMask[c] === 1) {
          colMask[c] = 1;
          if (c > maxNeededCol) maxNeededCol = c;
        }
      }
    }
    for (const c of neededCols) {
      if (c >= 0 && c < colCount) {
        colMask[c] = 1;
        if (c > maxNeededCol) maxNeededCol = c;
      }
    }

    const rowidAliasIdx = getRowidAliasIndex(colInfos);
    const rows = readTableRowsDirect(
      this.rawBytes,
      this.header,
      master.rootpage,
      colCount,
      rowidAliasIdx,
      colMask,
      maxNeededCol,
    );
    this.projectedTableCache.set(key, { colMask, rows });
    return rows;
  }

  ensureMutableTable(tableName: string): {
    master: MasterRow;
    data: TableData;
    cols: ColumnInfo[];
  } {
    const key = tableName.toLowerCase();
    const master = this.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === key,
    );
    if (!master) {
      throw new Error(
        `Table "${tableName}" does not exist (views are read-only).`,
      );
    }
    const data = this.readTableData(master.name);
    const cols = this.getTableColumns(master.name);
    return { master, data, cols };
  }

  executeSelect(
    stmt: SelectStatement,
    start: number,
    outerScope?: RowScope,
  ): QueryResult {
    return runSelect(this, stmt, start, outerScope);
  }

  executeSelectCore(
    stmt: SelectStatement,
    start: number,
    skipOrderAndLimit: boolean,
    externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
    outerScope?: RowScope,
  ): QueryResult {
    return runSelectCore(
      this,
      stmt,
      start,
      skipOrderAndLimit,
      externalKeyFilters,
      outerScope,
    );
  }

  prepareSelectTuples(
    stmt: SelectStatement,
    execSubquery: SubqueryExecutor,
    externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
    projectedOutputIndices?: Set<number>,
    outerScope?: RowScope,
  ): PreparedSelectTuples {
    return planSelectTuples(
      this,
      stmt,
      execSubquery,
      externalKeyFilters,
      projectedOutputIndices,
      outerScope,
    );
  }

  // --------------------------------------------------------------------------
  // Schema & Fast Table/View Pagination Methods
  // --------------------------------------------------------------------------

  getSchema(): SchemaItem[] {
    this.assertOpen();
    const typeOrder: Record<string, number> = {
      table: 1,
      view: 2,
      index: 3,
      trigger: 4,
    };

    const sorted = this.masterRows
      .filter((r) => !r.name.startsWith('sqlite_'))
      .sort((a, b) => {
        const diff = (typeOrder[a.type] ?? 9) - (typeOrder[b.type] ?? 9);
        if (diff !== 0) return diff;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

    return sorted.map((row) => {
      const item: SchemaItem = {
        name: row.name,
        type: row.type,
        sql: row.sql,
      };

      if (row.type === 'table') {
        const cols = this.getTableColumns(row.name);
        item.columns = cols;
        item.rowCount = this.getCachedRowCount(row.name, row.rootpage);
      } else if (row.type === 'view') {
        try {
          item.columns = this.getTableColumns(row.name);
        } catch {
          item.columns = [];
        }
      } else if (row.type === 'index') {
        item.tableName = row.tbl_name;
        const details = parseIndexDetails(row.sql);
        item.unique = details.unique;
        item.indexColumns = details.columns;
        if (details.partialWhere) {
          item.partialWhere = details.partialWhere;
        }
      } else if (row.type === 'trigger') {
        item.tableName = row.tbl_name;
      }

      return item;
    });
  }

  getTableColumns(name: string): ColumnInfo[] {
    const key = name.toLowerCase();
    const cached = this.columnsCache.get(key);
    if (cached) return cached;

    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return [
        {
          cid: 0,
          name: 'type',
          type: 'TEXT',
          notnull: false,
          dflt_value: null,
          pk: false,
        },
        {
          cid: 1,
          name: 'name',
          type: 'TEXT',
          notnull: false,
          dflt_value: null,
          pk: false,
        },
        {
          cid: 2,
          name: 'tbl_name',
          type: 'TEXT',
          notnull: false,
          dflt_value: null,
          pk: false,
        },
        {
          cid: 3,
          name: 'rootpage',
          type: 'INTEGER',
          notnull: false,
          dflt_value: null,
          pk: false,
        },
        {
          cid: 4,
          name: 'sql',
          type: 'TEXT',
          notnull: false,
          dflt_value: null,
          pk: false,
        },
      ];
    }

    const master = this.masterRows.find(
      (r) =>
        (r.type === 'table' || r.type === 'view') &&
        r.name.toLowerCase() === key,
    );
    if (!master) return [];

    if (master.type === 'view') {
      const cols = getViewColumnInfos(this, master.name, master.sql);
      this.columnsCache.set(key, cols);
      return cols;
    }

    const cols = parseCreateTableColumns(master.sql);
    this.columnsCache.set(key, cols);
    return cols;
  }

  readTablePageFast(
    name: string,
    offset: number,
    limit: number,
    needTotalRows = true,
  ): FastPageResult | null {
    return fastReadTablePage(this, name, offset, limit, needTotalRows);
  }

  searchTablePageFast(
    name: string,
    searchTerm: string,
    offset: number,
    limit: number,
  ): FastPageResult | null {
    return fastSearchTablePage(this, name, searchTerm, offset, limit);
  }

  sortTablePageFast(
    name: string,
    sortColumn: string,
    sortDirection: 'ASC' | 'DESC',
    offset: number,
    limit: number,
    searchTerm?: string,
    allowIndexOrder = false,
  ): FastPageResult | null {
    return fastSortTablePage(
      this,
      name,
      sortColumn,
      sortDirection,
      offset,
      limit,
      searchTerm,
      allowIndexOrder,
    );
  }

  readTableData(name: string): TableData {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached;

    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return {
        columns: ['type', 'name', 'tbl_name', 'rootpage', 'sql'],
        rows: this.masterRows.map((r) => [
          r.type,
          r.name,
          r.tbl_name,
          r.rootpage,
          r.sql,
        ]),
      };
    }

    const master = this.masterRows.find(
      (r) =>
        (r.type === 'table' || r.type === 'view') &&
        r.name.toLowerCase() === key,
    );
    if (!master) {
      throw new Error(`No such table or view: "${name}"`);
    }

    if (master.type === 'view') {
      const cachedView = this.viewCache.get(key);
      if (cachedView) return cachedView;
      if (!master.sql) {
        throw new Error(`View "${name}" has no SQL definition.`);
      }
      const asMatch = master.sql.match(/\bAS\s+([\s\S]+)$/i);
      if (!asMatch) {
        throw new Error(`Could not parse view SQL for "${name}".`);
      }
      const results = this.execRaw(asMatch[1]);
      const first = results[0];
      const viewData: TableData = {
        columns: first?.columns ?? [],
        rows: first?.values ?? [],
      };
      this.viewCache.set(key, viewData);
      return viewData;
    }

    const colInfos = this.getTableColumns(master.name);
    const rowidAliasIdx = getRowidAliasIndex(colInfos);
    const effectiveAlias = master.sql
      ? this.getEffectiveRowidAliasIndex(colInfos, master.sql)
      : rowidAliasIdx;
    const rowidTracker: RowidTracker | undefined =
      master.rootpage > 0 && effectiveAlias < 0
        ? { contiguous: true, rowids: null }
        : undefined;
    const rows: CellValue[][] =
      master.rootpage > 0
        ? readTableRowsDirect(
            this.rawBytes,
            this.header,
            master.rootpage,
            colInfos.length,
            rowidAliasIdx,
            undefined,
            undefined,
            rowidTracker,
          )
        : [];
    if (rowidTracker) {
      this.tableBinaryRowids.set(
        key,
        rowidTracker.contiguous || !rowidTracker.rowids
          ? 'contiguous'
          : rowidTracker.rowids,
      );
    }

    const colNames =
      colInfos.length > 0
        ? colInfos.map((c) => c.name)
        : (rows[0]?.map((_, i) => `col_${i + 1}`) ?? []);

    const tableData: TableData = { columns: colNames, rows };
    this.tableCache.set(key, tableData);
    this.projectedTableCache.delete(key);
    return tableData;
  }

  // --------------------------------------------------------------------------
  // Direct UI Mutation Helpers
  // --------------------------------------------------------------------------

  updateCell(
    tableName: string,
    rowIndex: number,
    colIndex: number,
    newValue: CellValue,
  ): void {
    const { data } = this.ensureMutableTable(tableName);
    if (rowIndex < 0 || rowIndex >= data.rows.length) {
      throw new Error(`Row index ${rowIndex} out of range.`);
    }
    if (colIndex < 0 || colIndex >= data.columns.length) {
      throw new Error(`Column index ${colIndex} out of range.`);
    }
    const nextRow = data.rows[rowIndex].slice();
    nextRow[colIndex] = newValue;
    data.rows[rowIndex] = nextRow;
    this.pkIndexCache.delete(tableName.toLowerCase());
    this.markTableRowsPatched(tableName, [rowIndex], new Set([colIndex]));
  }

  insertRow(tableName: string, values: CellValue[]): void {
    const { data, cols } = this.ensureMutableTable(tableName);
    const rowidIdx = getRowidAliasIndex(cols);

    const row: CellValue[] = cols.map((col, idx) => {
      const val = idx < values.length ? values[idx] : undefined;
      if (val !== undefined) return val;
      return parseDefaultLiteral(col.dflt_value);
    });

    if (
      rowidIdx >= 0 &&
      (row[rowidIdx] === null || row[rowidIdx] === undefined)
    ) {
      let maxId = 0;
      for (const existing of data.rows) {
        const v = existing[rowidIdx];
        if (typeof v === 'number' && v > maxId) maxId = v;
      }
      row[rowidIdx] = maxId + 1;
    }

    data.rows.push(row);
    this.pkIndexCache.delete(tableName.toLowerCase());
    this.markTableDirty(tableName);
  }

  deleteRow(tableName: string, rowIndex: number): void {
    const { data } = this.ensureMutableTable(tableName);
    if (rowIndex < 0 || rowIndex >= data.rows.length) {
      throw new Error(`Row index ${rowIndex} out of range.`);
    }
    data.rows.splice(rowIndex, 1);
    this.pkIndexCache.delete(tableName.toLowerCase());
    this.markTableDirty(tableName);
  }

  createTable(name: string, drafts: NewColumnDraft[]): void {
    ddlCreateTable(this, name, drafts);
  }

  addColumn(tableName: string, draft: NewColumnDraft): void {
    addColumnFromSql(this, tableName, formatColumnDefSql(draft));
  }

  dropTable(tableName: string): void {
    ddlDropTable(this, tableName);
  }

  createView(name: string, selectSql: string): void {
    ddlCreateView(this, name, selectSql);
  }

  updateView(oldName: string, newName: string, selectSql: string): void {
    ddlUpdateView(this, oldName, newName, selectSql);
  }

  dropView(viewName: string): void {
    ddlDropView(this, viewName);
  }

  // --------------------------------------------------------------------------
  // Internal Raw SQL Execution
  // --------------------------------------------------------------------------

  execRaw(sql: string): QueryResult[] {
    const rawParts = splitSqlStatements(sql);
    const results: QueryResult[] = [];

    for (const part of rawParts) {
      const start = performance.now();
      const c0 = part.charCodeAt(0);
      let stmt: AstStatement | null =
        c0 === 73 || c0 === 105 ? tryParseFastLiteralInsert(part) : null;
      if (!stmt) {
        const tokens = tokenize(part);
        const parser = new SqlParser(tokens, part);
        stmt = parser.parseSingle();
      }
      if (!stmt) continue;
      results.push(this.execParsedStatement(stmt, start));
    }

    return results;
  }

  private execParsedStatement(stmt: AstStatement, start: number): QueryResult {
    switch (stmt.kind) {
      case 'pragma':
        return executePragma(this, stmt, start);
      case 'select':
        return runSelect(this, stmt, start);
      case 'insert':
        return executeInsert(this, stmt, start);
      case 'update':
        return executeUpdate(this, stmt, start);
      case 'delete':
        return executeDelete(this, stmt, start);
      case 'begin':
        beginTransaction(this);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'commit':
        commitTransaction(this);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'rollback':
        rollbackTransaction(this, stmt.savepoint);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'savepoint':
        createSavepoint(this, stmt.name);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'release':
        releaseSavepoint(this, stmt.name);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'createTable':
        return executeCreateTable(this, stmt, start);
      case 'dropTable':
        return executeDropTable(this, stmt, start);
      case 'createView':
        return executeCreateView(this, stmt, start);
      case 'dropView':
        return executeDropView(this, stmt, start);
      case 'alterAddColumn':
        addColumnFromSql(this, stmt.table, stmt.columnDefSql);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'alterRenameTable':
        ddlRenameTable(this, stmt.table, stmt.newName);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'alterRenameColumn':
        ddlRenameColumn(this, stmt.table, stmt.oldCol, stmt.newCol);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'alterDropColumn':
        ddlDropColumn(this, stmt.table, stmt.column);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'createIndex':
        executeCreateIndex(this, stmt);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'dropIndex':
        executeDropIndex(this, stmt);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'createTrigger':
        executeCreateTrigger(this, stmt);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'dropTrigger':
        executeDropTrigger(this, stmt);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'vacuum':
        this.exportBytes(true);
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
      case 'reindex':
      case 'analyze':
        this.tableIndexMap = null;
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
          rowsAffected: 0,
        };
    }
  }

  // --------------------------------------------------------------------------
  // bun:sqlite Public API
  // --------------------------------------------------------------------------

  get inTransaction(): boolean {
    this.assertNotBusy();
    return this.txBaseSnapshot !== null;
  }

  get onInsert(): UpdateHook | null {
    return this._onInsert;
  }
  set onInsert(hook: UpdateHook | null | undefined) {
    this._onInsert = hook ?? null;
  }

  get onUpdate(): UpdateHook | null {
    return this._onUpdate;
  }
  set onUpdate(hook: UpdateHook | null | undefined) {
    this._onUpdate = hook ?? null;
  }

  get onDelete(): UpdateHook | null {
    return this._onDelete;
  }
  set onDelete(hook: UpdateHook | null | undefined) {
    this._onDelete = hook ?? null;
  }

  run<ParamsType extends SQLQueryBindings[]>(
    sql: string,
    ...bindings: ParamsType
  ): Changes {
    this.assertOpen();
    const parts = splitSqlStatements(sql);
    let totalChanges = 0;

    pushCustomRegistry(this.funcRegistry);
    try {
      for (let i = 0; i < parts.length; i++) {
        let partSql = parts[i];
        if (
          i === 0 &&
          (bindings.length > 0 ||
            partSql.indexOf('?') !== -1 ||
            partSql.indexOf('$') !== -1 ||
            partSql.indexOf(':') !== -1 ||
            partSql.indexOf('@') !== -1)
        ) {
          const parsed = scanSqlParams(partSql);
          if (parsed.tokens.length > 0) {
            partSql = bindSqlParams(partSql, parsed, bindings, {
              strict: this._strict,
              safeIntegers: this._safeIntegers,
            });
          }
        }
        if (this._readonly && isWriteSqlStatement(partSql)) {
          throw new SQLiteError(
            'attempt to write a readonly database',
            8,
            'SQLITE_READONLY',
          );
        }
        const results = this.execRaw(partSql);
        for (let r = 0; r < results.length; r++) {
          const affected = results[r].rowsAffected;
          if (affected !== undefined) {
            totalChanges += affected;
          }
        }
      }
      this.flushFileIfNeeded();
    } catch (err) {
      wrapSQLiteError(err);
    } finally {
      popCustomRegistry();
    }

    const rawRowid = this.lastInsertRowid;
    const lastInsertRowid = this._safeIntegers
      ? BigInt(Math.trunc(rawRowid))
      : rawRowid;
    return { changes: totalChanges, lastInsertRowid };
  }

  exec<ParamsType extends SQLQueryBindings[]>(
    sql: string,
    ...bindings: ParamsType
  ): Changes {
    return this.run(sql, ...bindings);
  }

  prepare<
    ReturnType = unknown,
    ParamsType extends
      | SQLQueryBindings
      | SQLQueryBindings[] = SQLQueryBindings[],
  >(
    sql: string,
    params?: ParamsType,
  ): Statement<
    ReturnType,
    ParamsType extends SQLQueryBindings[] ? ParamsType : [ParamsType]
  > {
    this.assertOpen();
    const initialParams =
      params === undefined
        ? undefined
        : Array.isArray(params)
          ? [params]
          : [params];
    const stmt = new Statement<
      ReturnType,
      ParamsType extends SQLQueryBindings[] ? ParamsType : [ParamsType]
    >(this.stmtHost, sql, initialParams);
    this.openStatements.add(
      stmt as unknown as Statement<unknown, SQLQueryBindings[]>,
    );
    return stmt;
  }

  query<
    ReturnType = unknown,
    ParamsType extends
      | SQLQueryBindings
      | SQLQueryBindings[] = SQLQueryBindings[],
  >(
    sql: string,
  ): Statement<
    ReturnType,
    ParamsType extends SQLQueryBindings[] ? ParamsType : [ParamsType]
  > {
    this.assertOpen();
    const cached = this.queryCache.get(sql);
    if (cached && !cached.isFinalized) {
      this.queryCache.delete(sql);
      this.queryCache.set(sql, cached);
      return cached as unknown as Statement<
        ReturnType,
        ParamsType extends SQLQueryBindings[] ? ParamsType : [ParamsType]
      >;
    }

    const stmt = new Statement<
      ReturnType,
      ParamsType extends SQLQueryBindings[] ? ParamsType : [ParamsType]
    >(this.stmtHost, sql);

    const maxCache = Math.max(0, Database.MAX_QUERY_CACHE_SIZE);
    if (maxCache > 0 && sql.length <= MAX_CACHED_SQL_BYTES) {
      while (this.queryCache.size >= maxCache) {
        const oldestKey = this.queryCache.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = this.queryCache.get(oldestKey);
        this.queryCache.delete(oldestKey);
        evicted?.finalize();
      }
      this.queryCache.set(
        sql,
        stmt as unknown as Statement<unknown, SQLQueryBindings[]>,
      );
    }

    return stmt;
  }

  clearQueryCache(): void {
    this.assertNotBusy();
    for (const stmt of this.queryCache.values()) {
      stmt.finalize();
    }
    this.queryCache.clear();
  }

  transaction<A extends unknown[], T>(
    insideTransaction: (...args: A) => T,
  ): {
    (...args: A): T;
    deferred: (...args: A) => T;
    immediate: (...args: A) => T;
    exclusive: (...args: A) => T;
  } {
    if (typeof insideTransaction !== 'function') {
      throw new TypeError('Database.transaction() expects a function');
    }
    const db = this;

    const makeRunner = (beginSql: string) => {
      return function (this: unknown, ...args: A): T {
        db.assertOpen();
        const nested = db.inTransaction;
        const spName = nested
          ? `__bun_tx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
          : '';
        if (nested) {
          db.run(`SAVEPOINT ${spName}`);
        } else {
          db.run(beginSql);
        }

        const rollback = () => {
          if (nested) {
            db.run(`ROLLBACK TO SAVEPOINT ${spName}`);
            db.run(`RELEASE SAVEPOINT ${spName}`);
          } else {
            db.run('ROLLBACK');
          }
        };

        const commit = () => {
          if (nested) {
            db.run(`RELEASE SAVEPOINT ${spName}`);
          } else {
            db.run('COMMIT');
          }
        };

        let result: T;
        try {
          result = insideTransaction.apply(this, args);
        } catch (err) {
          rollback();
          throw err;
        }

        if (
          result !== null &&
          typeof result === 'object' &&
          'then' in result &&
          typeof (result as { then?: unknown }).then === 'function'
        ) {
          let isSyncRejected = false;
          const bunGlobal = (
            globalThis as {
              Bun?: { peek?: { status?: (v: unknown) => string } };
            }
          ).Bun;
          if (typeof bunGlobal?.peek?.status === 'function') {
            if (bunGlobal.peek.status(result) === 'rejected') {
              isSyncRejected = true;
            }
          }
          if (isSyncRejected) {
            rollback();
            return result;
          }
        }

        commit();
        return result;
      };
    };

    const fn = makeRunner('BEGIN') as {
      (...args: A): T;
      deferred: (...args: A) => T;
      immediate: (...args: A) => T;
      exclusive: (...args: A) => T;
    };
    fn.deferred = makeRunner('BEGIN DEFERRED');
    fn.immediate = makeRunner('BEGIN IMMEDIATE');
    fn.exclusive = makeRunner('BEGIN EXCLUSIVE');
    return fn;
  }

  function(
    name: string,
    fn: BivariantCallback<unknown[], SQLFunctionResult>,
  ): this;
  function(
    name: string,
    options: FunctionOptions,
    fn: BivariantCallback<unknown[], SQLFunctionResult>,
  ): this;
  function(
    name: string,
    optionsOrFn:
      | FunctionOptions
      | BivariantCallback<unknown[], SQLFunctionResult>,
    maybeFn?: BivariantCallback<unknown[], SQLFunctionResult>,
  ): this {
    this.assertOpen();
    let opts: FunctionOptions;
    let fn: BivariantCallback<unknown[], SQLFunctionResult>;
    if (typeof optionsOrFn === 'function') {
      opts = {};
      fn = optionsOrFn;
    } else {
      opts = optionsOrFn ?? {};
      if (typeof maybeFn !== 'function') {
        throw new TypeError('Database.function() requires a function callback');
      }
      fn = maybeFn;
    }

    const key = name.toLowerCase();
    const arity = opts.varargs ? -1 : fn.length;
    let byArity = this.scalarFuncs.get(key);
    if (!byArity) {
      byArity = new Map();
      this.scalarFuncs.set(key, byArity);
    }
    byArity.set(arity, {
      name,
      arity,
      deterministic: Boolean(opts.deterministic),
      directOnly: Boolean(opts.directOnly),
      safeIntegers: opts.safeIntegers ?? this._safeIntegers,
      fn,
    });
    return this;
  }

  aggregate<T = unknown>(name: string, options: AggregateOptions<T>): this {
    this.assertOpen();
    if (!options || typeof options.step !== 'function') {
      throw new TypeError('Database.aggregate() requires a step function');
    }
    const key = name.toLowerCase();
    const arity = options.varargs ? -1 : Math.max(0, options.step.length - 1);
    let byArity = this.aggFuncs.get(key);
    if (!byArity) {
      byArity = new Map();
      this.aggFuncs.set(key, byArity);
    }
    byArity.set(arity, {
      name,
      arity,
      deterministic: Boolean(options.deterministic),
      directOnly: Boolean(options.directOnly),
      safeIntegers: options.safeIntegers ?? this._safeIntegers,
      start: options.start,
      step: options.step,
      inverse: options.inverse ?? null,
      result: options.result ?? null,
    });
    return this;
  }

  fileControl(op: number, arg?: ArrayBufferView | number | null): number;
  fileControl(
    zDbName: string,
    op: number,
    arg?: ArrayBufferView | number | null,
  ): number;
  fileControl(
    _zDbNameOrOp: string | number,
    _opOrArg?: number | ArrayBufferView | null,
    _arg?: ArrayBufferView | number | null,
  ): number {
    this.assertOpen();
    return 12;
  }

  loadExtension(extension: string, _entryPoint?: string): void {
    this.assertOpen();
    throw new SQLiteError(
      `SQLite extensions are not supported in pure-JS runtime (attempted to load "${extension}")`,
      1,
      'SQLITE_ERROR',
    );
  }

  // --------------------------------------------------------------------------
  // Serialization & Incremental Export
  // --------------------------------------------------------------------------

  private buildTablePatchSpec(
    key: string,
    master: MasterRow,
  ): TablePatchSpec | null {
    if (master.rootpage < 2 || !master.sql) return null;
    if (this.fullRebuildTables.has(key)) return null;
    const patchedIndices = this.patchedTableRows.get(key);
    if (!patchedIndices || patchedIndices.size === 0) return null;
    const data = this.tableCache.get(key);
    if (!data) return null;

    const cols = this.getTableColumns(master.name);
    const effectiveAlias = this.getEffectiveRowidAliasIndex(cols, master.sql);
    const binaryRowids =
      effectiveAlias < 0 ? this.tableBinaryRowids.get(key) : undefined;
    if (effectiveAlias < 0 && !binaryRowids) return null;

    const patchRows: { rowid: number; values: CellValue[] }[] = [];
    for (const ri of patchedIndices) {
      if (ri < 0 || ri >= data.rows.length) return null;
      const row = data.rows[ri];
      let rowid: number;
      if (effectiveAlias >= 0) {
        const v = row[effectiveAlias];
        if (typeof v !== 'number' || !Number.isInteger(v)) return null;
        rowid = v;
      } else if (binaryRowids === 'contiguous') {
        rowid = ri + 1;
      } else {
        if (!binaryRowids || ri >= binaryRowids.length) return null;
        rowid = binaryRowids[ri];
      }
      patchRows.push({ rowid, values: row });
    }

    return {
      rootPage: master.rootpage,
      columns: cols,
      rowidAliasIdx: effectiveAlias,
      rows: patchRows,
    };
  }

  exportDelta(
    forceFullRebuildOrOptions:
      | boolean
      | { forceFullRebuild?: boolean; mutateInPlace?: boolean } = false,
  ): {
    kind: 'clean' | 'pages' | 'full';
    bytes: Uint8Array;
    totalBytes: number;
    writes?: { offset: number; bytes: Uint8Array }[];
  } {
    const forceFullRebuild =
      typeof forceFullRebuildOrOptions === 'boolean'
        ? forceFullRebuildOrOptions
        : Boolean(forceFullRebuildOrOptions.forceFullRebuild);
    const mutateInPlace =
      typeof forceFullRebuildOrOptions === 'object' &&
      forceFullRebuildOrOptions !== null
        ? Boolean(forceFullRebuildOrOptions.mutateInPlace)
        : false;

    if (!this.isDirty && !forceFullRebuild) {
      return {
        kind: 'clean',
        bytes: this.rawBytes,
        totalBytes: this.rawBytes.byteLength,
      };
    }

    const canReuseBinaryPages =
      !forceFullRebuild &&
      this.header.pageSize === 4096 &&
      this.header.reservedSpace === 0 &&
      this.header.textEncoding === 'UTF-8';

    if (
      canReuseBinaryPages &&
      !this.schemaDirty &&
      this.dirtyTables.size === 0
    ) {
      const out = mutateInPlace ? this.rawBytes : this.rawBytes.slice();
      const hv = new DataView(out.buffer, out.byteOffset, 100);
      const nextCounter = (hv.getUint32(24, false) + 1) >>> 0;
      hv.setUint32(24, nextCounter, false);
      hv.setUint32(60, this.userVersion >>> 0, false);
      hv.setUint32(68, this.applicationId >>> 0, false);
      hv.setUint32(92, nextCounter, false);
      this.rawBytes = out;
      this.header = parseSqliteHeader(out);
      this._isDirty = false;
      return {
        kind: 'pages',
        bytes: out,
        totalBytes: out.byteLength,
        writes: [{ offset: 0, bytes: out.slice(0, 100) }],
      };
    }

    if (
      canReuseBinaryPages &&
      !this.schemaDirty &&
      this.dirtyTables.size > 0 &&
      this.fullRebuildTables.size === 0
    ) {
      const patchSpecs: TablePatchSpec[] = [];
      let allPatchable = true;
      for (const dirtyKey of this.dirtyTables) {
        const master = this.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === dirtyKey,
        );
        const spec = master ? this.buildTablePatchSpec(dirtyKey, master) : null;
        if (!spec) {
          allPatchable = false;
          break;
        }
        patchSpecs.push(spec);
      }
      if (allPatchable && patchSpecs.length > 0) {
        const patched = tryPatchDatabaseInPlaceDetailed(
          this.rawBytes,
          patchSpecs,
          this.userVersion,
          this.applicationId,
          mutateInPlace,
        );
        if (patched !== null) {
          this.rawBytes = patched.bytes;
          this.header = parseSqliteHeader(patched.bytes);
          this.dirtyTables.clear();
          this.patchedTableRows.clear();
          this.fullRebuildTables.clear();
          this.schemaDirty = false;
          this._isDirty = false;
          return {
            kind: 'pages',
            bytes: patched.bytes,
            totalBytes: patched.bytes.byteLength,
            writes: patched.writes,
          };
        }
      }
    }

    const fullBytes = this.exportFullBytes(forceFullRebuild);
    return { kind: 'full', bytes: fullBytes, totalBytes: fullBytes.byteLength };
  }

  exportBytes(forceFullRebuild = false): Uint8Array {
    return this.exportDelta(forceFullRebuild).bytes;
  }

  private exportFullBytes(forceFullRebuild = false): Uint8Array {
    const canReuseBinaryPages =
      !forceFullRebuild &&
      this.header.pageSize === 4096 &&
      this.header.reservedSpace === 0 &&
      this.header.textEncoding === 'UTF-8';

    const tables: SerializableTable[] = [];
    const reusableTables: ReusableTableSource[] = [];
    const rebuiltTableKeys = new Set<string>();
    const tableNameByKey = new Map<string, string>();
    const views: MasterRow[] = [];
    const triggers: MasterRow[] = [];

    let existingSeqMap: Map<string, number> | null = null;
    const getExistingSeq = (tableName: string): number => {
      if (existingSeqMap === null) {
        existingSeqMap = new Map<string, number>();
        const seqMaster = this.masterRows.find(
          (r) =>
            r.type === 'table' &&
            r.name.toLowerCase() === 'sqlite_sequence' &&
            r.rootpage >= 2,
        );
        if (seqMaster) {
          const seqRows = readTableRowsDirect(
            this.rawBytes,
            this.header,
            seqMaster.rootpage,
            2,
            -1,
          );
          for (let i = 0; i < seqRows.length; i++) {
            const nm = seqRows[i][0];
            const sq = seqRows[i][1];
            if (typeof nm === 'string' && typeof sq === 'number') {
              existingSeqMap.set(nm.toLowerCase(), sq);
            }
          }
        }
      }
      return existingSeqMap.get(tableName.toLowerCase()) ?? 0;
    };

    const collectIndexEntries = (
      key: string,
    ): { name: string; rootPage: number; sql: string | null }[] => {
      const indexEntries: {
        name: string;
        rootPage: number;
        sql: string | null;
      }[] = [];
      for (let i = 0; i < this.masterRows.length; i++) {
        const m = this.masterRows[i];
        if (
          m.type === 'index' &&
          m.rootpage >= 2 &&
          m.tbl_name.toLowerCase() === key
        ) {
          indexEntries.push({ name: m.name, rootPage: m.rootpage, sql: m.sql });
        }
      }
      return indexEntries;
    };

    const hasUnserializedUserIndex = (key: string): boolean => {
      for (let i = 0; i < this.masterRows.length; i++) {
        const m = this.masterRows[i];
        if (
          m.type === 'index' &&
          m.sql !== null &&
          m.rootpage < 2 &&
          m.tbl_name.toLowerCase() === key
        ) {
          return true;
        }
      }
      return false;
    };

    const collectUserIndexes = (
      key: string,
    ): { name: string; sql: string }[] => {
      const result: { name: string; sql: string }[] = [];
      for (let i = 0; i < this.masterRows.length; i++) {
        const m = this.masterRows[i];
        if (
          m.type === 'index' &&
          m.sql !== null &&
          m.tbl_name.toLowerCase() === key
        ) {
          result.push({ name: m.name, sql: m.sql });
        }
      }
      return result;
    };

    const resolveAutoIncSeq = (
      key: string,
      row: MasterRow,
    ): number | undefined => {
      if (!row.sql || !/\bAUTOINCREMENT\b/i.test(row.sql)) return undefined;
      const tracked = this.autoIncSeq.get(key) ?? 0;
      const fromSeqTable = getExistingSeq(row.name);
      const extreme =
        findTableRowidExtreme(this.rawBytes, this.header, row.rootpage, true) ??
        0;
      const seqVal = Math.max(tracked, fromSeqTable, extreme);
      return seqVal > 0 ? seqVal : undefined;
    };

    for (const row of this.masterRows) {
      if (row.name.startsWith('sqlite_')) continue;
      if (row.type === 'table' && row.sql) {
        const key = row.name.toLowerCase();
        tableNameByKey.set(key, row.name);
        const pendingUserIdx = hasUnserializedUserIndex(key);
        if (
          canReuseBinaryPages &&
          !this.dirtyTables.has(key) &&
          !pendingUserIdx &&
          row.rootpage >= 2
        ) {
          reusableTables.push({
            name: row.name,
            sql: row.sql,
            rootPage: row.rootpage,
            layout: this.tablePageLayouts.get(key),
            autoIndexEntries: collectIndexEntries(key),
            autoIncSeq: resolveAutoIncSeq(key, row),
          });
        } else {
          const patchSpec =
            canReuseBinaryPages && !pendingUserIdx && row.rootpage >= 2
              ? this.buildTablePatchSpec(key, row)
              : null;
          const patchedLeafPages = patchSpec
            ? preparePatchedLeafPages(this.rawBytes, patchSpec)
            : null;
          if (patchedLeafPages !== null) {
            reusableTables.push({
              name: row.name,
              sql: row.sql,
              rootPage: row.rootpage,
              layout: this.tablePageLayouts.get(key),
              autoIndexEntries: collectIndexEntries(key),
              autoIncSeq: resolveAutoIncSeq(key, row),
              patchedLeafPages,
            });
          } else {
            const data = this.readTableData(row.name);
            const cols = this.getTableColumns(row.name);
            const userIndexes = collectUserIndexes(key);
            tables.push({
              name: row.name,
              sql: row.sql,
              columns: cols,
              rows: data.rows,
              userIndexes: userIndexes.length > 0 ? userIndexes : undefined,
            });
            rebuiltTableKeys.add(key);
          }
        }
      } else if (row.type === 'view') {
        views.push(row);
      } else if (row.type === 'trigger') {
        triggers.push(row);
      }
    }

    const res = serializeSqliteDatabaseWithMetadata({
      tables,
      reusableTables,
      sourceBytes: canReuseBinaryPages ? this.rawBytes : undefined,
      views,
      triggers,
      userVersion: this.userVersion,
      applicationId: this.applicationId,
    });

    this.rawBytes = res.bytes;
    this.header = parseSqliteHeader(res.bytes);
    this.tablePageLayouts = res.tableLayouts;

    if (rebuiltTableKeys.size > 0) {
      this.masterRows = this.masterRows.filter(
        (r) =>
          !(
            r.type === 'index' &&
            r.sql === null &&
            rebuiltTableKeys.has(r.tbl_name.toLowerCase())
          ),
      );
      for (const key of rebuiltTableKeys) {
        const master = this.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === key,
        );
        if (master?.sql) {
          const cols = this.getTableColumns(master.name);
          if (this.getEffectiveRowidAliasIndex(cols, master.sql) < 0) {
            this.tableBinaryRowids.set(key, 'contiguous');
          }
        }
      }
    }
    const existingIndexKeys = new Set<string>();
    for (let i = 0; i < this.masterRows.length; i++) {
      const r = this.masterRows[i];
      if (r.type === 'table') {
        const nextRoot = res.tableRootPages.get(r.name.toLowerCase());
        if (nextRoot !== undefined) r.rootpage = nextRoot;
      } else if (r.type === 'index') {
        const idxKey = r.name.toLowerCase();
        const nextRoot = res.autoIndexRootPages.get(idxKey);
        if (nextRoot !== undefined) {
          r.rootpage = nextRoot;
          existingIndexKeys.add(idxKey);
        }
      }
    }
    for (const [tblKey, tblLayout] of res.tableLayouts.entries()) {
      const tblName = tableNameByKey.get(tblKey) ?? tblKey;
      for (let i = 0; i < tblLayout.autoIndexLayouts.length; i++) {
        const ai = tblLayout.autoIndexLayouts[i];
        const aiKey = ai.name.toLowerCase();
        if (!existingIndexKeys.has(aiKey)) {
          this.masterRows.push({
            type: 'index',
            name: ai.name,
            tbl_name: tblName,
            rootpage: ai.layout.rootPage,
            sql: ai.sql ?? null,
          });
          existingIndexKeys.add(aiKey);
        }
      }
    }

    this.tableIndexMap = null;
    this.dirtyTables.clear();
    this.patchedTableRows.clear();
    this.fullRebuildTables.clear();
    this.schemaDirty = false;
    this.isDirty = false;
    return res.bytes;
  }

  serialize(_name?: string): Buffer {
    this.assertOpen();
    const bytes = this.exportBytes();
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return bytes as unknown as Buffer;
  }

  private clearEngineCaches(): void {
    this.tableCache.clear();
    this.projectedTableCache.clear();
    this.viewCache.clear();
    this.lazyViewCache.clear();
    this.streamingJoinViewCache.clear();
    this.columnsCache.clear();
    this.constraintsCache.clear();
    this.tableRowCountCache.clear();
    this.tableIndexMap = null;
    this.pkIndexCache.clear();
    this.secondaryIndexCache.clear();
    this.schemaVersion++;
  }

  close(throwOnError = false): void {
    this.assertNotBusy();
    if (this._closed) return;

    this.flushFileIfNeeded();

    for (const stmt of this.queryCache.values()) {
      stmt._markFinalizedByClose();
    }
    this.queryCache.clear();

    if (throwOnError) {
      for (const stmt of this.openStatements) {
        stmt._markFinalizedByClose();
      }
      this.openStatements.clear();
      this._closed = true;
      this.clearEngineCaches();
    } else {
      this._closed = true;
      let hasLivePrepared = false;
      for (const stmt of this.openStatements) {
        if (!stmt.isFinalized) {
          hasLivePrepared = true;
          break;
        }
      }
      if (!hasLivePrepared) {
        this.openStatements.clear();
        this.clearEngineCaches();
      }
    }
  }

  [Symbol.dispose](): void {
    this.close(true);
  }
}

export default Database;
