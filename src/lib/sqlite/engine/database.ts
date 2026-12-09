import type {
  CellValue,
  CollationName,
  ColumnInfo,
  NewColumnDraft,
  QueryResult,
  SchemaItem,
} from '../core/types';
import { parseSqliteHeader } from '../binary/header';
import { countTableBTreeRows, findTableRowidExtreme, readSqliteMaster } from '../binary/tableBTree';
import { readTableRowsDirect } from '../binary/tableScanner';
import type { MasterRow, SqliteHeader } from '../binary/types';
import {
  serializeSqliteDatabase,
  serializeSqliteDatabaseWithMetadata,
  type CachedTableLayout,
  type ReusableTableSource,
  type SerializableTable,
} from '../binary/writer';
import type { RowScope, TableData } from '../core/types';
import { getRowidAliasIndex, type TableConstraints } from '../schema/constraints';
import { parseCreateTableColumns, parseIndexLeadingColumn } from '../schema/ddlParser';
import { formatColumnDefSql } from '../schema/sqlFormat';
import type { SelectStatement } from '../sql/ast';
import { bindSqlParams } from '../sql/params';
import { SqlParser } from '../sql/parser';
import { splitSqlStatements, tokenize } from '../sql/tokenizer';
import { parseDefaultLiteral, type SubqueryExecutor } from '../eval/expressions';
import {
  addColumnFromSql,
  createTable as ddlCreateTable,
  createView as ddlCreateView,
  dropColumn as ddlDropColumn,
  dropTable as ddlDropTable,
  dropView as ddlDropView,
  executeCreateIndex,
  executeCreateTable,
  executeCreateTrigger,
  executeCreateView,
  executeDropIndex,
  executeDropTable,
  executeDropTrigger,
  executeDropView,
  renameColumn as ddlRenameColumn,
  renameTable as ddlRenameTable,
  updateView as ddlUpdateView,
} from './ddlExecutor';
import { executeDelete, executeInsert, executeUpdate } from './dmlExecutor';
import {
  readTablePageFast as fastReadTablePage,
  searchTablePageFast as fastSearchTablePage,
  sortTablePageFast as fastSortTablePage,
  type FastPageResult,
} from './fastPagination';
import { executePragma } from './pragmaExecutor';
import {
  executeSelect as runSelect,
  executeSelectCore as runSelectCore,
} from './selectExecutor';
import { prepareSelectTuples as planSelectTuples } from './selectPlanner';
import { CustomSqliteStatement } from './statement';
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
  StreamingJoinViewPlan,
} from './types';
import { getViewColumnNames } from './viewPlanner';

export class CustomSqliteDatabase implements EngineContext {
  rawBytes: Uint8Array;
  header: SqliteHeader;
  masterRows: MasterRow[];
  private _isDirty = false;
  dirtyTables = new Set<string>();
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
  projectedTableCache = new Map<string, { colMask: Uint8Array; rows: CellValue[][] }>();
  viewCache = new Map<string, TableData>();
  lazyViewCache = new Map<string, LazyViewPlan>();
  streamingJoinViewCache = new Map<string, StreamingJoinViewPlan | null>();
  columnsCache = new Map<string, ColumnInfo[]>();
  tableRowCountCache = new Map<string, number>();
  tableIndexMap: Map<string, Map<string, number>> | null = null;
  pkIndexCache = new Map<string, PkIndexEntry | null>();
  schemaVersion = 0;

  get isDirty(): boolean {
    return this._isDirty;
  }
  set isDirty(value: boolean) {
    this._isDirty = value;
    if (value) {
      if (this.viewCache.size > 0) this.viewCache.clear();
      if (this.lazyViewCache.size > 0) this.lazyViewCache.clear();
      if (this.streamingJoinViewCache.size > 0) this.streamingJoinViewCache.clear();
      if (this.tableRowCountCache.size > 0) this.tableRowCountCache.clear();
      if (this.projectedTableCache.size > 0) this.projectedTableCache.clear();
      this.tableIndexMap = null;
    }
  }

  markTableDirty(tableName: string): void {
    const key = tableName.toLowerCase();
    this.dirtyTables.add(key);
    this.tablePageLayouts.delete(key);
    this._isDirty = true;
    if (this.viewCache.size > 0) this.viewCache.clear();
    if (this.lazyViewCache.size > 0) this.lazyViewCache.clear();
    if (this.streamingJoinViewCache.size > 0) this.streamingJoinViewCache.clear();
    if (this.tableRowCountCache.size > 0) this.tableRowCountCache.clear();
    if (this.projectedTableCache.size > 0) this.projectedTableCache.clear();
    this.tableIndexMap = null;
  }

  markSchemaDirty(): void {
    this.schemaDirty = true;
    this.isDirty = true;
  }

  constructor(bytes: Uint8Array) {
    this.rawBytes = bytes;
    this.header = parseSqliteHeader(bytes);
    this.masterRows = readSqliteMaster(bytes, this.header);
    this.userVersion = this.header.userVersion;
    this.applicationId = this.header.applicationId;
  }

  static createEmpty(): CustomSqliteDatabase {
    const emptyBytes = serializeSqliteDatabase({ tables: [], views: [], triggers: [] });
    return new CustomSqliteDatabase(emptyBytes);
  }

  // --------------------------------------------------------------------------
  // Internal EngineContext Helpers
  // --------------------------------------------------------------------------

  getActiveCte(name: string): { columns: string[]; rows: CellValue[][] } | undefined {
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
          (m) => m.type === 'table' && m.name.toLowerCase() === tblKey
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
    return this.tableIndexMap.get(tableName.toLowerCase())?.get(colName.toLowerCase()) ?? null;
  }

  getCachedRowCount(name: string, rootpage: number): number {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached.rows.length;
    const cnt = this.tableRowCountCache.get(key);
    if (cnt !== undefined) return cnt;
    const computed = rootpage > 0 ? countTableBTreeRows(this.rawBytes, this.header, rootpage) : 0;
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
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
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
      (r) => r.type === 'table' && r.name.toLowerCase() === key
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
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master || master.type !== 'table' || master.rootpage <= 0) {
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
      maxNeededCol
    );
    this.projectedTableCache.set(key, { colMask, rows });
    return rows;
  }

  ensureMutableTable(tableName: string): { master: MasterRow; data: TableData; cols: ColumnInfo[] } {
    const key = tableName.toLowerCase();
    const master = this.masterRows.find((r) => r.type === 'table' && r.name.toLowerCase() === key);
    if (!master) {
      throw new Error(`Table "${tableName}" does not exist (views are read-only).`);
    }
    const data = this.readTableData(master.name);
    const cols = this.getTableColumns(master.name);
    return { master, data, cols };
  }

  executeSelect(stmt: SelectStatement, start: number, outerScope?: RowScope): QueryResult {
    return runSelect(this, stmt, start, outerScope);
  }

  executeSelectCore(
    stmt: SelectStatement,
    start: number,
    skipOrderAndLimit: boolean,
    externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
    outerScope?: RowScope
  ): QueryResult {
    return runSelectCore(this, stmt, start, skipOrderAndLimit, externalKeyFilters, outerScope);
  }

  prepareSelectTuples(
    stmt: SelectStatement,
    execSubquery: SubqueryExecutor,
    externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
    projectedOutputIndices?: Set<number>,
    outerScope?: RowScope
  ): PreparedSelectTuples {
    return planSelectTuples(
      this,
      stmt,
      execSubquery,
      externalKeyFilters,
      projectedOutputIndices,
      outerScope
    );
  }

  // --------------------------------------------------------------------------
  // Schema & Read Methods
  // --------------------------------------------------------------------------

  getSchema(): SchemaItem[] {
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
        item.columns = [];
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
        { cid: 0, name: 'type', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
        { cid: 1, name: 'name', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
        { cid: 2, name: 'tbl_name', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
        { cid: 3, name: 'rootpage', type: 'INTEGER', notnull: false, dflt_value: null, pk: false },
        { cid: 4, name: 'sql', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
      ];
    }

    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master) return [];

    if (master.type === 'view') {
      const colNames = getViewColumnNames(this, master.name, master.sql);
      const cols: ColumnInfo[] = colNames.map((c, cid) => ({
        cid,
        name: c,
        type: 'ANY',
        notnull: false,
        dflt_value: null,
        pk: false,
      }));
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
    needTotalRows = true
  ): FastPageResult | null {
    return fastReadTablePage(this, name, offset, limit, needTotalRows);
  }

  searchTablePageFast(
    name: string,
    searchTerm: string,
    offset: number,
    limit: number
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
    allowIndexOrder = false
  ): FastPageResult | null {
    return fastSortTablePage(
      this,
      name,
      sortColumn,
      sortDirection,
      offset,
      limit,
      searchTerm,
      allowIndexOrder
    );
  }

  readTableData(name: string): TableData {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached;

    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return {
        columns: ['type', 'name', 'tbl_name', 'rootpage', 'sql'],
        rows: this.masterRows.map((r) => [r.type, r.name, r.tbl_name, r.rootpage, r.sql]),
      };
    }

    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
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
      const results = this.exec(asMatch[1]);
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
    const rows: CellValue[][] =
      master.rootpage > 0
        ? readTableRowsDirect(this.rawBytes, this.header, master.rootpage, colInfos.length, rowidAliasIdx)
        : [];

    const colNames =
      colInfos.length > 0
        ? colInfos.map((c) => c.name)
        : rows[0]?.map((_, i) => `col_${i + 1}`) ?? [];

    const tableData: TableData = { columns: colNames, rows };
    this.tableCache.set(key, tableData);
    this.projectedTableCache.delete(key);
    return tableData;
  }

  // --------------------------------------------------------------------------
  // Direct UI Mutation APIs
  // --------------------------------------------------------------------------

  updateCell(tableName: string, rowIndex: number, colIndex: number, newValue: CellValue): void {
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
    this.markTableDirty(tableName);
  }

  insertRow(tableName: string, values: CellValue[]): void {
    const { data, cols } = this.ensureMutableTable(tableName);
    const rowidIdx = getRowidAliasIndex(cols);

    const row: CellValue[] = cols.map((col, idx) => {
      const val = idx < values.length ? values[idx] : undefined;
      if (val !== undefined) return val;
      return parseDefaultLiteral(col.dflt_value);
    });

    if (rowidIdx >= 0 && (row[rowidIdx] === null || row[rowidIdx] === undefined)) {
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
  // SQL Execution
  // --------------------------------------------------------------------------

  exec(sql: string): QueryResult[] {
    const rawParts = splitSqlStatements(sql);
    const results: QueryResult[] = [];

    for (const part of rawParts) {
      const start = performance.now();
      const tokens = tokenize(part);
      const parser = new SqlParser(tokens, part);
      const stmt = parser.parseSingle();
      if (!stmt) continue;

      switch (stmt.kind) {
        case 'pragma':
          results.push(executePragma(this, stmt, start));
          break;
        case 'select':
          results.push(runSelect(this, stmt, start));
          break;
        case 'insert':
          results.push(executeInsert(this, stmt, start));
          break;
        case 'update':
          results.push(executeUpdate(this, stmt, start));
          break;
        case 'delete':
          results.push(executeDelete(this, stmt, start));
          break;
        case 'begin':
          beginTransaction(this);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'commit':
          commitTransaction(this);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'rollback':
          rollbackTransaction(this, stmt.savepoint);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'savepoint':
          createSavepoint(this, stmt.name);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'release':
          releaseSavepoint(this, stmt.name);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'createTable':
          results.push(executeCreateTable(this, stmt, start));
          break;
        case 'dropTable':
          results.push(executeDropTable(this, stmt, start));
          break;
        case 'createView':
          results.push(executeCreateView(this, stmt, start));
          break;
        case 'dropView':
          results.push(executeDropView(this, stmt, start));
          break;
        case 'alterAddColumn':
          addColumnFromSql(this, stmt.table, stmt.columnDefSql);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'alterRenameTable':
          ddlRenameTable(this, stmt.table, stmt.newName);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'alterRenameColumn':
          ddlRenameColumn(this, stmt.table, stmt.oldCol, stmt.newCol);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'alterDropColumn':
          ddlDropColumn(this, stmt.table, stmt.column);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'createIndex':
          executeCreateIndex(this, stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'dropIndex':
          executeDropIndex(this, stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'createTrigger':
          executeCreateTrigger(this, stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'dropTrigger':
          executeDropTrigger(this, stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'vacuum':
          this.exportBytes(true);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'reindex':
        case 'analyze':
          this.tableIndexMap = null;
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
      }
    }

    return results;
  }

  // --------------------------------------------------------------------------
  // Serialization, Prepared Statements & Lifecycle
  // --------------------------------------------------------------------------

  exportBytes(forceFullRebuild = false): Uint8Array {
    if (!this.isDirty && !forceFullRebuild) {
      return this.rawBytes;
    }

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
          (r) => r.type === 'table' && r.name.toLowerCase() === 'sqlite_sequence' && r.rootpage >= 2
        );
        if (seqMaster) {
          const seqRows = readTableRowsDirect(this.rawBytes, this.header, seqMaster.rootpage, 2, -1);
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

    for (const row of this.masterRows) {
      if (row.name.startsWith('sqlite_')) continue;
      if (row.type === 'table' && row.sql) {
        const key = row.name.toLowerCase();
        tableNameByKey.set(key, row.name);
        if (canReuseBinaryPages && !this.dirtyTables.has(key) && row.rootpage >= 2) {
          const autoIndexEntries: { name: string; rootPage: number }[] = [];
          for (let i = 0; i < this.masterRows.length; i++) {
            const m = this.masterRows[i];
            if (
              m.type === 'index' &&
              m.sql === null &&
              m.rootpage >= 2 &&
              m.tbl_name.toLowerCase() === key
            ) {
              autoIndexEntries.push({ name: m.name, rootPage: m.rootpage });
            }
          }

          let autoIncSeq: number | undefined;
          if (/\bAUTOINCREMENT\b/i.test(row.sql)) {
            const tracked = this.autoIncSeq.get(key) ?? 0;
            const fromSeqTable = getExistingSeq(row.name);
            const extreme = findTableRowidExtreme(this.rawBytes, this.header, row.rootpage, true) ?? 0;
            const seqVal = Math.max(tracked, fromSeqTable, extreme);
            if (seqVal > 0) autoIncSeq = seqVal;
          }

          reusableTables.push({
            name: row.name,
            sql: row.sql,
            rootPage: row.rootpage,
            layout: this.tablePageLayouts.get(key),
            autoIndexEntries,
            autoIncSeq,
          });
        } else {
          const data = this.readTableData(row.name);
          const cols = this.getTableColumns(row.name);
          tables.push({
            name: row.name,
            sql: row.sql,
            columns: cols,
            rows: data.rows,
          });
          rebuiltTableKeys.add(key);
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

    // Sync masterRows rootpages so subsequent lazy reads and incremental exports stay consistent
    if (rebuiltTableKeys.size > 0) {
      this.masterRows = this.masterRows.filter(
        (r) => !(r.type === 'index' && r.sql === null && rebuiltTableKeys.has(r.tbl_name.toLowerCase()))
      );
    }
    const existingAutoIndexKeys = new Set<string>();
    for (let i = 0; i < this.masterRows.length; i++) {
      const r = this.masterRows[i];
      if (r.type === 'table') {
        const nextRoot = res.tableRootPages.get(r.name.toLowerCase());
        if (nextRoot !== undefined) r.rootpage = nextRoot;
      } else if (r.type === 'index' && r.sql === null) {
        const aiKey = r.name.toLowerCase();
        const nextRoot = res.autoIndexRootPages.get(aiKey);
        if (nextRoot !== undefined) {
          r.rootpage = nextRoot;
          existingAutoIndexKeys.add(aiKey);
        }
      }
    }
    for (const [tblKey, tblLayout] of res.tableLayouts.entries()) {
      const tblName = tableNameByKey.get(tblKey) ?? tblKey;
      for (let i = 0; i < tblLayout.autoIndexLayouts.length; i++) {
        const ai = tblLayout.autoIndexLayouts[i];
        const aiKey = ai.name.toLowerCase();
        if (!existingAutoIndexKeys.has(aiKey)) {
          this.masterRows.push({
            type: 'index',
            name: ai.name,
            tbl_name: tblName,
            rootpage: ai.layout.rootPage,
            sql: null,
          });
          existingAutoIndexKeys.add(aiKey);
        }
      }
    }

    this.tableIndexMap = null;
    this.dirtyTables.clear();
    this.schemaDirty = false;
    this.isDirty = false;
    return res.bytes;
  }

  serialize(): Uint8Array {
    return this.exportBytes();
  }

  prepare(sql: string): CustomSqliteStatement {
    return new CustomSqliteStatement(this, sql);
  }

  query(sql: string): CustomSqliteStatement {
    return new CustomSqliteStatement(this, sql);
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const bound = params.length > 0 ? bindSqlParams(sql, params) : sql;
    const results = this.exec(bound);
    let changes = 0;
    for (const r of results) {
      if (r.rowsAffected !== undefined) changes += r.rowsAffected;
    }
    return { changes, lastInsertRowid: this.lastInsertRowid };
  }

  transaction<T extends (...args: any[]) => any>(fn: T): T {
    const db = this;
    const wrapped = function (this: unknown, ...args: Parameters<T>): ReturnType<T> {
      const nested = db.txBaseSnapshot !== null;
      const spName = nested ? `__tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : '';
      if (nested) {
        db.exec(`SAVEPOINT ${spName}`);
      } else {
        db.exec('BEGIN');
      }
      try {
        const res = fn.apply(this, args);
        if (nested) {
          db.exec(`RELEASE SAVEPOINT ${spName}`);
        } else {
          db.exec('COMMIT');
        }
        return res;
      } catch (err) {
        if (nested) {
          db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          db.exec(`RELEASE SAVEPOINT ${spName}`);
        } else {
          db.exec('ROLLBACK');
        }
        throw err;
      }
    };
    return wrapped as T;
  }

  close(): void {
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
    this.schemaVersion++;
  }
}
