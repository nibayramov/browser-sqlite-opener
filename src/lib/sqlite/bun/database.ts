import type { QueryResult } from '../core/types';
import { CustomSqliteDatabase } from '../engine/database';
import {
  popCustomRegistry,
  pushCustomRegistry,
  type CustomAggregateFunction,
  type CustomFunctionRegistry,
  type CustomScalarFunction,
} from '../eval/customFunctions';
import { SqlParser } from '../sql/parser';
import { splitSqlStatements, tokenize } from '../sql/tokenizer';
import { constants } from './constants';
import { SQLiteError, wrapSQLiteError } from './error';
import { bindBunSqlParams, scanSqlParams } from './params';
import { Statement, type StatementHost } from './statement';
import type {
  AggregateOptions,
  Changes,
  DatabaseOptions,
  FunctionOptions,
  SQLFunctionResult,
  SQLQueryBindings,
  UpdateHook,
} from './types';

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

const databaseInternals = new WeakMap<
  Database,
  { engine: CustomSqliteDatabase; assertOpen: () => void }
>();

/** @internal */
export function getDatabaseEngine(db: Database): CustomSqliteDatabase {
  const entry = databaseInternals.get(db);
  if (!entry) {
    throw new SQLiteError('Invalid database instance', 21, 'SQLITE_MISUSE');
  }
  entry.assertOpen();
  return entry.engine;
}

function isBinaryInput(val: unknown): val is ArrayBufferView | ArrayBufferLike {
  if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) return true;
  if (typeof SharedArrayBuffer !== 'undefined' && val instanceof SharedArrayBuffer) return true;
  return false;
}

function toUint8ArrayCopy(input: ArrayBufferView | ArrayBufferLike): Uint8Array {
  if (input instanceof Uint8Array) {
    return input.slice();
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice();
  }
  return new Uint8Array(input).slice();
}

interface ResolvedOpenOptions {
  readonly: boolean;
  create: boolean;
  safeIntegers: boolean;
  strict: boolean;
}

function resolveOpenOptions(options?: number | DatabaseOptions): ResolvedOpenOptions {
  if (options === undefined) {
    return { readonly: false, create: true, safeIntegers: false, strict: false };
  }
  if (typeof options === 'number') {
    const isRo = (options & constants.SQLITE_OPEN_READONLY) !== 0;
    const isRw = (options & constants.SQLITE_OPEN_READWRITE) !== 0;
    const isCreate = (options & constants.SQLITE_OPEN_CREATE) !== 0;
    if (isRo && (isRw || isCreate)) {
      throw new TypeError('Cannot combine SQLITE_OPEN_READONLY with SQLITE_OPEN_READWRITE or SQLITE_OPEN_CREATE');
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

  if (options.readonly === true && (options.create === true || options.readwrite === true)) {
    throw new TypeError('Cannot open database with readonly: true alongside create: true or readwrite: true');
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
      // bun:sqlite: readwrite: true without create: true does not create the file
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
    const probe = bindBunSqlParams(sql, parsed, [], { strict: false, safeIntegers: false });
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

export class Database implements Disposable {
  static MAX_QUERY_CACHE_SIZE = 20;

  readonly filename: string;
  readonly handle: number;

  private readonly engine: CustomSqliteDatabase;
  private readonly _readonly: boolean;
  private readonly _strict: boolean;
  private readonly _safeIntegers: boolean;
  private readonly _filePath: string | null;
  private _closed = false;
  private _busyDepth = 0;

  private readonly queryCache = new Map<string, Statement<any, any>>();
  private readonly openStatements = new Set<Statement<any, any>>();

  private readonly scalarFuncs = new Map<string, Map<number, CustomScalarFunction>>();
  private readonly aggFuncs = new Map<string, Map<number, CustomAggregateFunction>>();

  private _onInsert: UpdateHook | null = null;
  private _onUpdate: UpdateHook | null = null;
  private _onDelete: UpdateHook | null = null;

  private readonly funcRegistry: CustomFunctionRegistry;
  private readonly stmtHost: StatementHost;

  constructor(
    filename?: string | ArrayBufferView | ArrayBufferLike,
    options?: number | DatabaseOptions
  ) {
    this.handle = nextDatabaseHandle++;

    if (isBinaryInput(filename)) {
      const opts = resolveOpenOptions(options);
      this.filename = ':memory:';
      this._readonly = opts.readonly;
      this._strict = opts.strict;
      this._safeIntegers = opts.safeIntegers;
      this._filePath = null;
      const bytes = toUint8ArrayCopy(filename);
      try {
        this.engine = bytes.byteLength > 0 ? new CustomSqliteDatabase(bytes) : CustomSqliteDatabase.createEmpty();
      } catch (err) {
        wrapSQLiteError(err);
      }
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
        this.engine = CustomSqliteDatabase.createEmpty();
      } else {
        this._filePath = rawName;
        if (syncFileHooks) {
          if (syncFileHooks.existsSync(rawName)) {
            const bytes = syncFileHooks.readFileSync(rawName);
            this.engine =
              bytes.byteLength > 0
                ? new CustomSqliteDatabase(bytes)
                : CustomSqliteDatabase.createEmpty();
          } else if (opts.create && !opts.readonly) {
            this.engine = CustomSqliteDatabase.createEmpty();
            syncFileHooks.writeFileSync(rawName, this.engine.exportBytes());
          } else {
            throw new SQLiteError(
              `unable to open database file: ${rawName}`,
              14,
              'SQLITE_CANTOPEN'
            );
          }
        } else {
          // Browser / no sync fs: if create is false or readonly is true, we cannot open a missing disk file
          if (!opts.create || opts.readonly) {
            throw new SQLiteError(
              `unable to open database file: ${rawName}`,
              14,
              'SQLITE_CANTOPEN'
            );
          }
          this.engine = CustomSqliteDatabase.createEmpty();
        }
      }
    }

    const self = this;

    this.funcRegistry = {
      findScalar(name: string, argCount: number): CustomScalarFunction | undefined {
        const byArity = self.scalarFuncs.get(name.toLowerCase());
        if (!byArity) return undefined;
        return byArity.get(argCount) ?? byArity.get(-1);
      },
      findAggregate(name: string, argCount: number): CustomAggregateFunction | undefined {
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

    this.engine.onRowChange = (op, tableName, rowid, schemaName) => {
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
        // bun:sqlite: update hook cannot stop the statement; report asynchronously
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
      assertUsable() {
        self.assertNotBusy();
      },
      execSingleInternal(sql: string, isWrite: boolean): QueryResult {
        return self.execSingleWithContext(sql, isWrite);
      },
      getLastInsertRowid(): number | bigint {
        return self.engine.lastInsertRowid;
      },
      getTableColumns(tableName: string) {
        return self.engine.getTableColumns(tableName);
      },
      getSourceColumnNames(name: string) {
        return self.engine.getSourceColumnNames(name);
      },
    };

    databaseInternals.set(this, {
      engine: this.engine,
      assertOpen: () => this.assertOpen(),
    });
  }

  static open(filename?: string, options?: number | DatabaseOptions): Database {
    return new Database(filename, options);
  }

  static deserialize(
    serialized: ArrayBufferView | ArrayBufferLike,
    isReadOnly?: boolean
  ): Database;
  static deserialize(
    serialized: ArrayBufferView | ArrayBufferLike,
    options?: Pick<DatabaseOptions, 'readonly' | 'strict' | 'safeIntegers'>
  ): Database;
  static deserialize(
    serialized: ArrayBufferView | ArrayBufferLike,
    optionsOrReadOnly?: boolean | Pick<DatabaseOptions, 'readonly' | 'strict' | 'safeIntegers'>
  ): Database {
    const opts: DatabaseOptions =
      typeof optionsOrReadOnly === 'boolean'
        ? { readonly: optionsOrReadOnly }
        : (optionsOrReadOnly ?? {});
    return new Database(serialized, opts);
  }

  static setCustomSQLite(_path: string): boolean {
    return false;
  }

  private assertNotBusy(): void {
    if (this._busyDepth > 0) {
      throw new TypeError('This database connection is busy executing a query');
    }
  }

  private assertOpen(): void {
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
      this.engine.isDirty &&
      this.engine.txBaseSnapshot === null
    ) {
      syncFileHooks.writeFileSync(this._filePath, this.engine.exportBytes());
    }
  }

  private execSingleWithContext(sql: string, isWrite: boolean): QueryResult {
    this.assertNotBusy();
    if (isWrite && this._readonly) {
      throw new SQLiteError('attempt to write a readonly database', 8, 'SQLITE_READONLY');
    }
    pushCustomRegistry(this.funcRegistry);
    try {
      const results = this.engine.exec(sql);
      if (isWrite || this.engine.isDirty) {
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

  get inTransaction(): boolean {
    this.assertNotBusy();
    return this.engine.txBaseSnapshot !== null;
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

  run<ParamsType extends SQLQueryBindings[]>(sql: string, ...bindings: ParamsType): Changes {
    this.assertOpen();
    const parts = splitSqlStatements(sql);
    let totalChanges = 0;

    pushCustomRegistry(this.funcRegistry);
    try {
      for (let i = 0; i < parts.length; i++) {
        let partSql = parts[i];
        if (i === 0) {
          const parsed = scanSqlParams(partSql);
          if (parsed.tokens.length > 0) {
            partSql = bindBunSqlParams(partSql, parsed, bindings, {
              strict: this._strict,
              safeIntegers: this._safeIntegers,
            });
          }
        }
        if (this._readonly && isWriteSqlStatement(partSql)) {
          throw new SQLiteError('attempt to write a readonly database', 8, 'SQLITE_READONLY');
        }
        const results = this.engine.exec(partSql);
        for (let r = 0; r < results.length; r++) {
          if (results[r].rowsAffected !== undefined) {
            totalChanges += results[r].rowsAffected!;
          }
        }
      }
      this.flushFileIfNeeded();
    } catch (err) {
      wrapSQLiteError(err);
    } finally {
      popCustomRegistry();
    }

    const rawRowid = this.engine.lastInsertRowid;
    const lastInsertRowid = this._safeIntegers ? BigInt(Math.trunc(rawRowid)) : rawRowid;
    return { changes: totalChanges, lastInsertRowid };
  }

  exec<ParamsType extends SQLQueryBindings[]>(sql: string, ...bindings: ParamsType): Changes {
    return this.run(sql, ...bindings);
  }

  prepare<ReturnType = unknown, ParamsType extends SQLQueryBindings | SQLQueryBindings[] = any[]>(
    sql: string,
    params?: ParamsType
  ): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]> {
    this.assertOpen();
    const initialParams =
      params === undefined
        ? undefined
        : Array.isArray(params)
          ? [params]
          : [params];
    const stmt = new Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]>(
      this.stmtHost,
      sql,
      initialParams
    );
    this.openStatements.add(stmt);
    return stmt;
  }

  query<ReturnType = unknown, ParamsType extends SQLQueryBindings | SQLQueryBindings[] = any[]>(
    sql: string
  ): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]> {
    this.assertOpen();
    const cached = this.queryCache.get(sql);
    if (cached && !cached.isFinalized) {
      // Refresh LRU position
      this.queryCache.delete(sql);
      this.queryCache.set(sql, cached);
      return cached as Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]>;
    }

    const stmt = new Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]>(
      this.stmtHost,
      sql
    );

    const maxCache = Math.max(0, Database.MAX_QUERY_CACHE_SIZE);
    if (maxCache > 0 && sql.length <= MAX_CACHED_SQL_BYTES) {
      while (this.queryCache.size >= maxCache) {
        const oldestKey = this.queryCache.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = this.queryCache.get(oldestKey);
        this.queryCache.delete(oldestKey);
        evicted?.finalize();
      }
      this.queryCache.set(sql, stmt);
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

  transaction<A extends any[], T>(
    insideTransaction: (...args: A) => T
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

        // bun:sqlite: if callback returns an already-rejected Promise (e.g. async fn threw before first await),
        // roll back the transaction and return the rejected promise.
        if (result !== null && typeof result === 'object' && typeof (result as any).then === 'function') {
          let isSyncRejected = false;
          const inspect = (globalThis as any).Bun?.peek;
          if (typeof inspect === 'function') {
            const status = (globalThis as any).Bun.peek.status(result);
            if (status === 'rejected') {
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

  function(name: string, fn: (...args: any[]) => SQLFunctionResult): this;
  function(name: string, options: FunctionOptions, fn: (...args: any[]) => SQLFunctionResult): this;
  function(
    name: string,
    optionsOrFn: FunctionOptions | ((...args: any[]) => SQLFunctionResult),
    maybeFn?: (...args: any[]) => SQLFunctionResult
  ): this {
    this.assertOpen();
    let opts: FunctionOptions;
    let fn: (...args: any[]) => SQLFunctionResult;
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

  aggregate<T = any>(name: string, options: AggregateOptions<T>): this {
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

  serialize(_name?: string): Buffer {
    this.assertOpen();
    const bytes = this.engine.serialize();
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return bytes as unknown as Buffer;
  }

  fileControl(op: number, arg?: ArrayBufferView | number | null): number;
  fileControl(zDbName: string, op: number, arg?: ArrayBufferView | number | null): number;
  fileControl(
    _zDbNameOrOp: string | number,
    _opOrArg?: number | ArrayBufferView | null,
    _arg?: ArrayBufferView | number | null
  ): number {
    this.assertOpen();
    // 12 === SQLITE_NOTFOUND (matches bun:sqlite for in-memory / unsupported VFS ops)
    return 12;
  }

  loadExtension(extension: string, _entryPoint?: string): void {
    this.assertOpen();
    throw new SQLiteError(
      `SQLite extensions are not supported in pure-JS runtime (attempted to load "${extension}")`,
      1,
      'SQLITE_ERROR'
    );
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
      this.engine.close();
    } else {
      this._closed = true;
      // Keep engine usable for already-prepared statements until they are finalized,
      // matching sqlite3_close_v2 semantics in bun:sqlite.
      let hasLivePrepared = false;
      for (const stmt of this.openStatements) {
        if (!stmt.isFinalized) {
          hasLivePrepared = true;
          break;
        }
      }
      if (!hasLivePrepared) {
        this.openStatements.clear();
        this.engine.close();
      }
    }
  }

  [Symbol.dispose](): void {
    this.close(true);
  }
}

export default Database;
