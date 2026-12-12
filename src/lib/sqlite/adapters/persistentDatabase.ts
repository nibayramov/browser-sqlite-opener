import type {
  Changes,
  QueryResult,
  SchemaItem,
  SQLQueryBindings,
} from '../core/types';
import { Database } from '../engine/database';
import type { Statement } from '../engine/statement';
import type { OpenPersistentOptions, SqliteStorageAdapter } from './types';

export class PersistentSqliteDatabase {
  private _db: Database;
  readonly adapter: SqliteStorageAdapter;
  readonly readonly: boolean;
  private readonly autoSave: boolean;
  private readonly autoSaveDebounceMs: number;
  private persistedByteLength: number | null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightSave: Promise<boolean> | null = null;
  private pendingResave = false;
  private closed = false;

  private constructor(
    db: Database,
    adapter: SqliteStorageAdapter,
    options: OpenPersistentOptions,
    persistedByteLength: number | null,
  ) {
    this._db = db;
    this.adapter = adapter;
    this.readonly = options.readonly ?? false;
    this.autoSave = options.autoSave ?? false;
    this.autoSaveDebounceMs = Math.max(0, options.autoSaveDebounceMs ?? 0);
    this.persistedByteLength = persistedByteLength;
  }

  static async open(
    adapter: SqliteStorageAdapter,
    options: OpenPersistentOptions = {},
  ): Promise<PersistentSqliteDatabase> {
    const create = options.create ?? true;
    const existing = await adapter.load();

    let db: Database;
    let persistedByteLength: number | null = null;
    if (existing && existing.byteLength > 0) {
      db = new Database(existing);
      persistedByteLength = existing.byteLength;
    } else if (create) {
      db = Database.createEmpty();
    } else {
      throw new Error('SQLite database does not exist and create is false.');
    }

    return new PersistentSqliteDatabase(
      db,
      adapter,
      options,
      persistedByteLength,
    );
  }

  get db(): Database {
    return this._db;
  }

  get isDirty(): boolean {
    return this._db.isDirty;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('Database is closed.');
    }
  }

  exec(sql: string): QueryResult[] {
    this.assertOpen();
    const res = this._db.execRaw(sql);
    if (
      this.autoSave &&
      !this.readonly &&
      this._db.isDirty &&
      this._db.txBaseSnapshot === null
    ) {
      this.scheduleSave();
    }
    return res;
  }

  run<ParamsType extends SQLQueryBindings[]>(
    sql: string,
    ...params: ParamsType
  ): Changes {
    this.assertOpen();
    const res = this._db.run(sql, ...params);
    if (
      this.autoSave &&
      !this.readonly &&
      this._db.isDirty &&
      this._db.txBaseSnapshot === null
    ) {
      this.scheduleSave();
    }
    return res;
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
    return this._db.prepare(sql, params);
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
    return this._db.query(sql);
  }

  transaction<T extends (...args: never[]) => unknown>(fn: T): T {
    this.assertOpen();
    const wrapped = this._db.transaction(fn);
    const self = this;
    return function (this: unknown, ...args: Parameters<T>): ReturnType<T> {
      const result = wrapped.apply(this, args);
      if (
        self.autoSave &&
        !self.readonly &&
        self._db.isDirty &&
        self._db.txBaseSnapshot === null
      ) {
        self.scheduleSave();
      }
      return result as ReturnType<T>;
    } as T;
  }

  getSchema(): SchemaItem[] {
    this.assertOpen();
    return this._db.getSchema();
  }

  serialize(): Uint8Array {
    this.assertOpen();
    return this._db.serialize();
  }

  exportBytes(forceFullRebuild = false): Uint8Array {
    this.assertOpen();
    return this._db.exportBytes(forceFullRebuild);
  }

  /**
   * Persist dirty changes to the backing adapter.
   * Uses random-access 4 KB page-level writes (`adapter.savePages`) when possible,
   * wraps writes in `adapter.withLock` when supported, and coalesces concurrent calls.
   * Returns true if bytes were written, false if skipped because DB was clean.
   */
  async save(force = false): Promise<boolean> {
    this.assertOpen();
    if (this.readonly) {
      throw new Error('Cannot save a read-only database.');
    }
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    if (this.inFlightSave) {
      if (force || this._db.isDirty) {
        this.pendingResave = true;
      }
      await this.inFlightSave;
      if (this.pendingResave && !this.closed) {
        this.pendingResave = false;
        return this.save(force);
      }
      return false;
    }

    if (!force && !this._db.isDirty) {
      return false;
    }

    const doSave = async (): Promise<boolean> => {
      const delta = this._db.exportDelta(false);
      const writeOp = async (): Promise<void> => {
        if (
          delta.kind === 'pages' &&
          delta.writes &&
          delta.writes.length > 0 &&
          typeof this.adapter.savePages === 'function' &&
          this.persistedByteLength === delta.totalBytes
        ) {
          try {
            await this.adapter.savePages(delta.writes, delta.totalBytes);
            return;
          } catch {
            // Fall back to full atomic save if underlying file was removed or resized externally
          }
        }
        await this.adapter.save(delta.bytes);
        this.persistedByteLength = delta.totalBytes;
      };

      if (typeof this.adapter.withLock === 'function') {
        await this.adapter.withLock(writeOp);
      } else {
        await writeOp();
      }
      return true;
    };

    this.inFlightSave = doSave();
    try {
      const wrote = await this.inFlightSave;
      this.inFlightSave = null;
      if (this.pendingResave && !this.closed) {
        this.pendingResave = false;
        await this.save(false);
      }
      return wrote;
    } catch (err) {
      this.inFlightSave = null;
      this.pendingResave = false;
      throw err;
    }
  }

  /**
   * Schedule a debounced background save (no-op in readonly mode).
   */
  scheduleSave(): void {
    if (this.closed || this.readonly) return;
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.closed) {
        void this.save(false);
      }
    }, this.autoSaveDebounceMs);
  }

  /**
   * Discard unsaved in-memory edits and reload the database from storage.
   */
  async reload(): Promise<void> {
    this.assertOpen();
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.inFlightSave) {
      await this.inFlightSave;
    }
    const bytes = await this.adapter.load();
    this._db.close();
    if (bytes && bytes.byteLength > 0) {
      this._db = new Database(bytes);
      this.persistedByteLength = bytes.byteLength;
    } else {
      this._db = Database.createEmpty();
      this.persistedByteLength = null;
    }
  }

  /**
   * Close the database, optionally flushing dirty changes to storage first.
   */
  async close(options: { save?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const shouldSave = options.save ?? (this.autoSave && !this.readonly);
    if (shouldSave && !this.readonly && this._db.isDirty) {
      await this.save(false);
    } else if (this.inFlightSave) {
      await this.inFlightSave;
    }
    this.closed = true;
    this._db.close();
  }
}
