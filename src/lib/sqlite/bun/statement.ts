import type { CellValue, QueryResult } from '../core/types';
import { UTF8_ENCODER } from '../core/values';
import type { SelectStatement, Statement as AstStatement } from '../sql/ast';
import { SqlParser } from '../sql/parser';
import { splitSqlStatements, tokenize } from '../sql/tokenizer';
import { defaultColumnLabel } from '../eval/expressions';
import { SQLiteError, wrapSQLiteError } from './error';
import { bindBunSqlParams, scanSqlParams, type ParsedSqlParams } from './params';
import type { Changes, ColumnTypeName, SQLQueryBindings } from './types';

export interface StatementHost {
  readonly isClosed: boolean;
  readonly isReadonly: boolean;
  readonly isStrict: boolean;
  readonly defaultSafeIntegers: boolean;
  assertUsable(): void;
  execSingleInternal(sql: string, isWrite: boolean): QueryResult;
  getLastInsertRowid(): number | bigint;
  getTableColumns(tableName: string): { name: string; type: string }[];
  getSourceColumnNames(name: string): string[];
}

function isWriteAst(ast: AstStatement | null): boolean {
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
}

function isReaderAst(ast: AstStatement | null): boolean {
  if (!ast) return false;
  switch (ast.kind) {
    case 'select':
      return true;
    case 'insert':
    case 'update':
    case 'delete':
      return Boolean(ast.returning && ast.returning.length > 0);
    case 'pragma':
      return ast.value === undefined;
    default:
      return false;
  }
}

function convertCellValue(val: CellValue, safeIntegers: boolean): string | bigint | number | Uint8Array | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array) return val;
  if (typeof val === 'bigint') {
    return safeIntegers ? val : Number(val);
  }
  if (typeof val === 'number') {
    if (safeIntegers && Number.isInteger(val) && !Object.is(val, -0)) {
      return BigInt(val);
    }
    return val;
  }
  return val;
}

function cellToRawBytes(val: CellValue): Uint8Array | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array) return val.slice();
  if (typeof val === 'string') return UTF8_ENCODER.encode(val);
  if (typeof val === 'bigint') {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setBigInt64(0, BigInt.asIntN(64, val), true);
    return new Uint8Array(buf);
  }
  if (typeof val === 'number') {
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    if (Number.isInteger(val) && !Object.is(val, -0) && val >= -9007199254740991 && val <= 9007199254740991) {
      view.setBigInt64(0, BigInt(val), true);
    } else {
      view.setFloat64(0, val, true);
    }
    return new Uint8Array(buf);
  }
  return UTF8_ENCODER.encode(String(val));
}

function inferRuntimeColumnType(val: CellValue): ColumnTypeName {
  if (val === null || val === undefined) return 'NULL';
  if (val instanceof Uint8Array) return 'BLOB';
  if (typeof val === 'bigint') return 'INTEGER';
  if (typeof val === 'number') {
    return Number.isInteger(val) && !Object.is(val, -0) ? 'INTEGER' : 'FLOAT';
  }
  if (typeof val === 'string') return 'TEXT';
  return null;
}

export class Statement<
  ReturnType = unknown,
  ParamsType extends SQLQueryBindings[] = any[],
> implements Disposable {
  private readonly host: StatementHost;
  private readonly sql: string;
  private readonly parsedParams: ParsedSqlParams;
  private readonly parsedAst: AstStatement | null;
  private readonly _reader: boolean;
  private readonly _readonly: boolean;
  private _finalized = false;
  private _closedByDb = false;
  private _safeIntegers: boolean;
  private _rowClass: (new (...args: any[]) => any) | null = null;
  private _lastParams: unknown[] = [];
  private _cursorGeneration = 0;

  readonly native: any;

  constructor(hostOrNative: StatementHost | any, sql?: string, initialParams?: unknown[]) {
    if (!hostOrNative || typeof hostOrNative.execSingleInternal !== 'function') {
      throw new TypeError('Statement constructor is internal; use Database.prepare() or Database.query()');
    }
    this.host = hostOrNative as StatementHost;
    const rawSql = sql ?? '';
    // bun:sqlite compiles only the first statement and ignores the rest
    const parts = splitSqlStatements(rawSql);
    this.sql = parts.length > 0 ? parts[0] : rawSql.trim();
    this.parsedParams = scanSqlParams(this.sql);
    this._safeIntegers = this.host.defaultSafeIntegers;

    let ast: AstStatement | null = null;
    if (this.sql.length > 0) {
      try {
        const probeSql = bindBunSqlParams(this.sql, this.parsedParams, [], {
          strict: false,
          safeIntegers: false,
        });
        const tokens = tokenize(probeSql);
        ast = new SqlParser(tokens, probeSql).parseSingle();
      } catch (err) {
        wrapSQLiteError(err);
      }
    }
    this.parsedAst = ast;
    this._reader = isReaderAst(ast);
    this._readonly = !isWriteAst(ast);

    if (initialParams && initialParams.length > 0) {
      this._lastParams = initialParams;
    }

    this.native = this;
  }

  /** @internal */
  _markFinalizedByClose(): void {
    this._finalized = true;
    this._closedByDb = true;
    this._cursorGeneration++;
  }

  private assertActive(): void {
    if (this._closedByDb) {
      throw new SQLiteError('Database has closed', 21, 'SQLITE_MISUSE');
    }
    if (this._finalized) {
      throw new SQLiteError('Statement has finalized', 21, 'SQLITE_MISUSE');
    }
    this.host.assertUsable();
  }

  private resolveParams(params: unknown[]): unknown[] {
    if (params.length > 0) {
      this._lastParams = params;
      return params;
    }
    return this._lastParams;
  }

  private executeInternal(params: unknown[]): QueryResult {
    this.assertActive();
    this._cursorGeneration++;
    const effectiveParams = this.resolveParams(params);
    if (!this._readonly && this.host.isReadonly) {
      throw new SQLiteError('attempt to write a readonly database', 8, 'SQLITE_READONLY');
    }
    const boundSql = bindBunSqlParams(this.sql, this.parsedParams, effectiveParams, {
      strict: this.host.isStrict,
      safeIntegers: this._safeIntegers,
    });
    return this.host.execSingleInternal(boundSql, !this._readonly);
  }

  private buildRowObject(columns: string[], row: CellValue[]): ReturnType {
    const obj: Record<string, unknown> = this._rowClass
      ? Object.create(this._rowClass.prototype)
      : {};
    for (let c = 0; c < columns.length; c++) {
      obj[columns[c]] = convertCellValue(row[c], this._safeIntegers);
    }
    return obj as ReturnType;
  }

  all(...params: ParamsType): ReturnType[] {
    const res = this.executeInternal(params);
    const cols = res.columns;
    const rows = res.values;
    const out = new Array<ReturnType>(rows.length);
    for (let r = 0; r < rows.length; r++) {
      out[r] = this.buildRowObject(cols, rows[r]);
    }
    return out;
  }

  get(...params: ParamsType): ReturnType | null {
    const res = this.executeInternal(params);
    if (res.values.length === 0) return null;
    return this.buildRowObject(res.columns, res.values[0]);
  }

  values(...params: ParamsType): Array<Array<string | bigint | number | Uint8Array | null>> {
    const res = this.executeInternal(params);
    const rows = res.values;
    const out = new Array<Array<string | bigint | number | Uint8Array | null>>(rows.length);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const converted = new Array<string | bigint | number | Uint8Array | null>(row.length);
      for (let c = 0; c < row.length; c++) {
        converted[c] = convertCellValue(row[c], this._safeIntegers);
      }
      out[r] = converted;
    }
    return out;
  }

  raw(...params: ParamsType): Array<Array<Uint8Array | null>> {
    const res = this.executeInternal(params);
    const rows = res.values;
    const out = new Array<Array<Uint8Array | null>>(rows.length);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const rawRow = new Array<Uint8Array | null>(row.length);
      for (let c = 0; c < row.length; c++) {
        rawRow[c] = cellToRawBytes(row[c]);
      }
      out[r] = rawRow;
    }
    return out;
  }

  run(...params: ParamsType): Changes {
    const res = this.executeInternal(params);
    const rawRowid = this.host.getLastInsertRowid();
    const lastInsertRowid = this._safeIntegers
      ? typeof rawRowid === 'bigint'
        ? rawRowid
        : BigInt(Math.trunc(rawRowid))
      : typeof rawRowid === 'bigint'
        ? Number(rawRowid)
        : rawRowid;
    return {
      changes: res.rowsAffected ?? 0,
      lastInsertRowid,
    };
  }

  iterate(...params: ParamsType): IterableIterator<ReturnType> {
    const res = this.executeInternal(params);
    const myGen = this._cursorGeneration;
    const cols = res.columns;
    const rows = res.values;
    let idx = 0;
    const self = this;

    const iterator: IterableIterator<ReturnType> = {
      [Symbol.iterator]() {
        return iterator;
      },
      next(): IteratorResult<ReturnType> {
        if (self._finalized) {
          throw new SQLiteError(
            self._closedByDb ? 'Database has closed' : 'Statement has finalized',
            21,
            'SQLITE_MISUSE'
          );
        }
        if (self._cursorGeneration !== myGen) {
          throw new SQLiteError(
            'Statement iterator was invalidated by another query on the same Statement',
            21,
            'SQLITE_MISUSE'
          );
        }
        if (idx >= rows.length) {
          return { done: true, value: undefined };
        }
        return { done: false, value: self.buildRowObject(cols, rows[idx++]) };
      },
      return(): IteratorResult<ReturnType> {
        idx = rows.length;
        return { done: true, value: undefined };
      },
    };
    return iterator;
  }

  [Symbol.iterator](): IterableIterator<ReturnType> {
    return this.iterate(...([] as unknown as ParamsType));
  }

  private resolveSelectMetadata(): { names: string[]; declared: Array<string | null> } | null {
    const ast = this.parsedAst;
    if (!ast) return { names: [], declared: [] };

    if (ast.kind === 'select') {
      return this.resolveSelectAstMetadata(ast);
    }

    if (
      (ast.kind === 'insert' || ast.kind === 'update' || ast.kind === 'delete') &&
      ast.returning &&
      ast.returning.length > 0
    ) {
      const tableCols = this.host.getTableColumns(ast.table);
      const colTypeMap = new Map<string, string>();
      for (const c of tableCols) colTypeMap.set(c.name.toLowerCase(), c.type || '');
      const names: string[] = [];
      const declared: Array<string | null> = [];
      for (let i = 0; i < ast.returning.length; i++) {
        const it = ast.returning[i];
        if (it.expr.kind === 'star') {
          for (const c of tableCols) {
            names.push(c.name);
            declared.push(c.type || null);
          }
        } else {
          names.push(it.alias ?? defaultColumnLabel(it.expr, i));
          if (it.expr.kind === 'column') {
            const dt = colTypeMap.get(it.expr.name.toLowerCase());
            declared.push(dt && dt.length > 0 ? dt : null);
          } else {
            declared.push(null);
          }
        }
      }
      return { names, declared };
    }

    return null;
  }

  private resolveSelectAstMetadata(ast: SelectStatement): { names: string[]; declared: Array<string | null> } {
    const sourceTables: { alias: string; tableName: string; cols: { name: string; type: string }[] }[] = [];
    const addSource = (ref: SelectStatement['from']) => {
      if (!ref) return;
      const alias = (ref.alias ?? ref.name).toLowerCase();
      if (ref.subquery) {
        const sub = this.resolveSelectAstMetadata(ref.subquery);
        sourceTables.push({
          alias,
          tableName: ref.name.toLowerCase(),
          cols: sub.names.map((n, i) => ({ name: n, type: sub.declared[i] ?? '' })),
        });
      } else {
        const tableCols = this.host.getTableColumns(ref.name);
        if (tableCols.length > 0) {
          sourceTables.push({ alias, tableName: ref.name.toLowerCase(), cols: tableCols });
        } else {
          try {
            const colNames = this.host.getSourceColumnNames(ref.name);
            sourceTables.push({
              alias,
              tableName: ref.name.toLowerCase(),
              cols: colNames.map((n) => ({ name: n, type: '' })),
            });
          } catch {
            // CTE or unresolved source
          }
        }
      }
    };

    addSource(ast.from);
    for (const j of ast.joins) addSource(j.table);

    const names: string[] = [];
    const declared: Array<string | null> = [];

    for (let i = 0; i < ast.items.length; i++) {
      const it = ast.items[i];
      if (it.expr.kind === 'star') {
        const tblFilter = it.expr.table?.toLowerCase();
        const seenNaturalCols = new Set<string>();
        for (let sIdx = 0; sIdx < sourceTables.length; sIdx++) {
          const src = sourceTables[sIdx];
          if (tblFilter && src.alias !== tblFilter && src.tableName !== tblFilter) continue;
          const joinClause = sIdx > 0 ? ast.joins[sIdx - 1] : undefined;
          const skipCols = new Set<string>();
          if (!tblFilter && joinClause) {
            if (joinClause.using && joinClause.using.length > 0) {
              for (const u of joinClause.using) skipCols.add(u.toLowerCase());
            } else if (joinClause.natural) {
              for (const prevCol of seenNaturalCols) skipCols.add(prevCol);
            }
          }
          for (const c of src.cols) {
            const cLower = c.name.toLowerCase();
            if (skipCols.has(cLower)) continue;
            seenNaturalCols.add(cLower);
            names.push(c.name);
            declared.push(c.type && c.type.length > 0 ? c.type : null);
          }
        }
      } else {
        names.push(it.alias ?? defaultColumnLabel(it.expr, i));
        if (it.expr.kind === 'column') {
          const colLower = it.expr.name.toLowerCase();
          const tblFilter = it.expr.table?.toLowerCase();
          let foundType: string | null = null;
          for (const src of sourceTables) {
            if (tblFilter && src.alias !== tblFilter && src.tableName !== tblFilter) continue;
            const hit = src.cols.find((c) => c.name.toLowerCase() === colLower);
            if (hit) {
              foundType = hit.type && hit.type.length > 0 ? hit.type : null;
              break;
            }
          }
          declared.push(foundType);
        } else {
          declared.push(null);
        }
      }
    }

    return { names, declared };
  }

  get columnNames(): string[] {
    this.assertActive();
    if (!this._reader) return [];
    const meta = this.resolveSelectMetadata();
    if (meta && meta.names.length > 0) return meta.names;
    // Fallback for PRAGMA or CTE queries where static resolution needs execution
    const boundSql = bindBunSqlParams(this.sql, this.parsedParams, this._lastParams, {
      strict: false,
      safeIntegers: this._safeIntegers,
    });
    const res = this.host.execSingleInternal(boundSql, false);
    return res.columns.slice();
  }

  get paramsCount(): number {
    this.assertActive();
    return this.parsedParams.paramsCount;
  }

  get reader(): boolean {
    this.assertActive();
    return this._reader;
  }

  get readonly(): boolean {
    this.assertActive();
    return this._readonly;
  }

  get isFinalized(): boolean {
    return this._finalized;
  }

  get columnTypes(): Array<ColumnTypeName> {
    this.assertActive();
    if (!this._readonly) {
      throw new SQLiteError(
        'columnTypes is only available for read-only statements',
        21,
        'SQLITE_MISUSE'
      );
    }
    if (!this._reader) return [];
    const boundSql = bindBunSqlParams(this.sql, this.parsedParams, this._lastParams, {
      strict: false,
      safeIntegers: this._safeIntegers,
    });
    const res = this.host.execSingleInternal(boundSql, false);
    if (res.values.length === 0) {
      return res.columns.map(() => 'NULL');
    }
    const firstRow = res.values[0];
    return firstRow.map(inferRuntimeColumnType);
  }

  get declaredTypes(): Array<string | null> {
    this.assertActive();
    if (!this._reader) return [];
    const meta = this.resolveSelectMetadata();
    if (meta) return meta.declared;
    return this.columnNames.map(() => null);
  }

  safeIntegers(enabled: boolean): this;
  safeIntegers(): boolean;
  safeIntegers(enabled?: boolean): this | boolean {
    this.assertActive();
    if (enabled === undefined) {
      return this._safeIntegers;
    }
    this._safeIntegers = Boolean(enabled);
    return this;
  }

  as<T = unknown>(Class: new (...args: any[]) => T): Statement<T, ParamsType> {
    this.assertActive();
    if (typeof Class !== 'function') {
      throw new TypeError('Statement.as() expects a class constructor');
    }
    this._rowClass = Class;
    return this as unknown as Statement<T, ParamsType>;
  }

  finalize(): void {
    this._finalized = true;
    this._cursorGeneration++;
  }

  [Symbol.dispose](): void {
    this.finalize();
  }

  toString(): string {
    if (this._finalized) return '';
    try {
      return bindBunSqlParams(this.sql, this.parsedParams, this._lastParams, {
        strict: false,
        safeIntegers: this._safeIntegers,
      });
    } catch {
      return this.sql;
    }
  }

  toJSON(): { sql: string; isFinalized: boolean; paramsCount: number; columnNames: string[] } {
    if (this._finalized) {
      return {
        sql: '',
        isFinalized: true,
        paramsCount: this.parsedParams.paramsCount,
        columnNames: [],
      };
    }
    return {
      sql: this.toString(),
      isFinalized: this._finalized,
      paramsCount: this.parsedParams.paramsCount,
      columnNames: this.columnNames,
    };
  }
}
