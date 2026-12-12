import { Database as NativeBunSqlite } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBrowserStorageAdapter,
  IndexedDbStorageAdapter,
  type OpfsDirectoryHandleLike,
  OpfsStorageAdapter,
  OpfsSyncStorageAdapter,
  openBrowserDatabase,
} from '../src/lib/sqlite/adapters/browserStorage';
import {
  NodeFileStorageAdapter,
  openFileDatabase,
  openFileDatabaseSync,
  saveFileDatabaseSync,
} from '../src/lib/sqlite/adapters/nodeFile';
import { PersistentSqliteDatabase } from '../src/lib/sqlite/adapters/persistentDatabase';
import type { SqliteStorageAdapter } from '../src/lib/sqlite/adapters/types';

function createMockOpfsRoot(): {
  root: OpfsDirectoryHandleLike;
  files: Map<string, Uint8Array>;
} {
  const files = new Map<string, Uint8Array>();
  const makeNotFound = () => {
    const err = new Error('File not found');
    err.name = 'NotFoundError';
    return err;
  };
  const root: OpfsDirectoryHandleLike = {
    async getFileHandle(name, options) {
      if (!files.has(name)) {
        if (!options?.create) throw makeNotFound();
        files.set(name, new Uint8Array(0));
      }
      return {
        async getFile() {
          const data = files.get(name) ?? new Uint8Array(0);
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          return {
            async arrayBuffer() {
              return copy.buffer;
            },
          };
        },
        async createWritable() {
          let pending = new Uint8Array(0);
          return {
            async write(chunk) {
              if (chunk instanceof ArrayBuffer) {
                pending = new Uint8Array(chunk.slice(0));
              } else {
                const view = new Uint8Array(
                  chunk.buffer,
                  chunk.byteOffset,
                  chunk.byteLength,
                );
                pending = new Uint8Array(view.byteLength);
                pending.set(view);
              }
            },
            async close() {
              files.set(name, pending);
            },
          };
        },
      };
    },
    async removeEntry(name) {
      if (!files.has(name)) throw makeNotFound();
      files.delete(name);
    },
  };
  return { root, files };
}

function createMockIdbFactory(): IDBFactory {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();

  const factory = {
    open(dbName: string) {
      const req: Record<string, unknown> = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      queueMicrotask(() => {
        let stores = dbs.get(dbName);
        const isNew = !stores;
        if (!stores) {
          stores = new Map();
          dbs.set(dbName, stores);
        }
        const dbStores = stores;

        const dbHandle = {
          objectStoreNames: {
            contains: (name: string) => dbStores.has(name),
          },
          createObjectStore: (name: string) => {
            if (!dbStores.has(name)) dbStores.set(name, new Map());
            return {};
          },
          transaction: (storeName: string) => {
            const storeMap = dbStores.get(storeName);
            if (!storeMap) throw new Error(`Missing store: ${storeName}`);
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onerror: null,
              objectStore: () => ({
                get(key: string) {
                  const getReq: Record<string, unknown> = {
                    result: undefined,
                    error: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    getReq.result = storeMap.get(key);
                    (getReq.onsuccess as (() => void) | null)?.();
                  });
                  return getReq;
                },
                put(value: unknown, key: string) {
                  const putReq: Record<string, unknown> = {
                    error: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    storeMap.set(key, value);
                    (putReq.onsuccess as (() => void) | null)?.();
                    (tx.oncomplete as (() => void) | null)?.();
                  });
                  return putReq;
                },
                delete(key: string) {
                  const delReq: Record<string, unknown> = {
                    error: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    storeMap.delete(key);
                    (delReq.onsuccess as (() => void) | null)?.();
                    (tx.oncomplete as (() => void) | null)?.();
                  });
                  return delReq;
                },
              }),
            };
            return tx;
          },
          close: () => {},
        };

        req.result = dbHandle;
        if (isNew) {
          (req.onupgradeneeded as (() => void) | null)?.();
        }
        (req.onsuccess as (() => void) | null)?.();
      });

      return req;
    },
  };

  return factory as unknown as IDBFactory;
}

describe('Server & Browser Persistence Adapters', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'browsersqlite-adapter-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('NodeFileStorageAdapter & openFileDatabase (server)', () => {
    test('creates, saves atomically, and round-trips with native bun:sqlite', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'nested', 'app.sqlite');

      const db = await openFileDatabase(dbPath);
      db.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL);
        INSERT INTO users (name, score) VALUES ('Alice', 95.5), ('Bob', 88.0);
      `);
      expect(db.isDirty).toBe(true);
      expect(await db.save()).toBe(true);
      expect(db.isDirty).toBe(false);
      // Saving again when clean is a no-op
      expect(await db.save()).toBe(false);
      await db.close();

      // Verify no leftover .tmp files
      const filesInDir = readdirSync(join(dir, 'nested'));
      expect(filesInDir).toEqual(['app.sqlite']);

      // Verify native bun:sqlite can open and verify integrity_check
      const native = new NativeBunSqlite(dbPath, { readonly: true });
      expect(native.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
      expect(
        native.query('SELECT id, name, score FROM users ORDER BY id').values(),
      ).toEqual([
        [1, 'Alice', 95.5],
        [2, 'Bob', 88],
      ]);
      native.close();

      // Reopen via openFileDatabase and mutate + close({ save: true })
      const reopened = await openFileDatabase(dbPath);
      reopened.run('UPDATE users SET score = ? WHERE name = ?', 99.5, 'Bob');
      await reopened.close({ save: true });

      const checkAgain = new NativeBunSqlite(dbPath, { readonly: true });
      expect(
        checkAgain.query("SELECT score FROM users WHERE name = 'Bob'").values(),
      ).toEqual([[99.5]]);
      checkAgain.close();
    });

    test('create: false throws on missing file, readonly rejects save, and reload restores disk state', async () => {
      const dir = makeTempDir();
      const missingPath = join(dir, 'missing.sqlite');
      await expect(
        openFileDatabase(missingPath, { create: false }),
      ).rejects.toThrow();

      const dbPath = join(dir, 'state.sqlite');
      const writer = await openFileDatabase(dbPath);
      writer.exec(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'v1');",
      );
      await writer.save();
      await writer.close();

      const ro = await openFileDatabase(dbPath, { readonly: true });
      expect(ro.query('SELECT label FROM items WHERE id = 1').values()).toEqual(
        [['v1']],
      );
      await expect(ro.save(true)).rejects.toThrow('read-only');
      await ro.close();

      const rw = await openFileDatabase(dbPath);
      rw.run("UPDATE items SET label = 'unsaved' WHERE id = 1");
      expect(rw.query('SELECT label FROM items WHERE id = 1').values()).toEqual(
        [['unsaved']],
      );
      await rw.reload();
      expect(rw.query('SELECT label FROM items WHERE id = 1').values()).toEqual(
        [['v1']],
      );
      await rw.close();
    });

    test('exists() and remove() manage file lifecycle cleanly', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'lifecycle.sqlite');
      const adapter = new NodeFileStorageAdapter(dbPath);

      expect(await adapter.exists()).toBe(false);
      expect(await adapter.load()).toBeNull();

      const db = await PersistentSqliteDatabase.open(adapter);
      db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (42);');
      await db.save();
      await db.close();

      expect(await adapter.exists()).toBe(true);
      await adapter.remove();
      expect(await adapter.exists()).toBe(false);
      // Removing a missing file is idempotent
      await adapter.remove();
    });

    test('coalesces concurrent save() calls without losing later mutations', async () => {
      let stored: Uint8Array | null = null;
      let saveCount = 0;
      const slowAdapter: SqliteStorageAdapter = {
        async load() {
          return stored;
        },
        async save(bytes) {
          saveCount++;
          await new Promise((r) => setTimeout(r, 15));
          stored = bytes.slice();
        },
      };

      const db = await PersistentSqliteDatabase.open(slowAdapter);
      db.exec('CREATE TABLE log (v INTEGER); INSERT INTO log VALUES (1);');
      const p1 = db.save();
      db.exec('INSERT INTO log VALUES (2);');
      const p2 = db.save();
      await Promise.all([p1, p2]);
      await db.close();

      expect(saveCount).toBe(2);
      if (!stored) throw new Error('expected stored bytes');
      const native = NativeBunSqlite.deserialize(stored);
      expect(native.query('SELECT v FROM log ORDER BY v').values()).toEqual([
        [1],
        [2],
      ]);
      native.close();
    });

    test('synchronous openFileDatabaseSync and saveFileDatabaseSync round-trip cleanly', () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'sync.sqlite');

      expect(() => openFileDatabaseSync(dbPath, { create: false })).toThrow();

      const db = openFileDatabaseSync(dbPath);
      db.exec(
        "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', '1');",
      );
      saveFileDatabaseSync(db, dbPath);
      db.close();

      const reopened = openFileDatabaseSync(dbPath, { create: false });
      expect(reopened.query("SELECT v FROM kv WHERE k = 'a'").values()).toEqual(
        [['1']],
      );
      reopened.close();

      const native = new NativeBunSqlite(dbPath, { readonly: true });
      expect(native.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
      native.close();
    });
  });

  describe('Browser storage adapters (OPFS & IndexedDB)', () => {
    test('OpfsStorageAdapter persists valid SQLite bytes and supports exists/remove', async () => {
      const { root } = createMockOpfsRoot();
      const adapter = new OpfsStorageAdapter('notes.sqlite', async () => root);

      expect(await adapter.exists()).toBe(false);
      expect(await adapter.load()).toBeNull();

      const db = await openBrowserDatabase('notes.sqlite', {
        prefer: 'opfs',
        opfsRoot: async () => root,
      });
      db.exec(
        "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'hello opfs');",
      );
      await db.save();
      await db.close();

      expect(await adapter.exists()).toBe(true);
      const raw = await adapter.load();
      expect(raw).not.toBeNull();
      if (!raw) throw new Error('expected raw bytes');

      const native = NativeBunSqlite.deserialize(raw);
      expect(native.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
      expect(native.query('SELECT body FROM notes').values()).toEqual([
        ['hello opfs'],
      ]);
      native.close();

      await adapter.remove();
      expect(await adapter.exists()).toBe(false);
    });

    test('IndexedDbStorageAdapter persists valid SQLite bytes and auto-selects when OPFS is absent', async () => {
      const idb = createMockIdbFactory();
      const adapter = createBrowserStorageAdapter('app.sqlite', { idb });
      expect(adapter).toBeInstanceOf(IndexedDbStorageAdapter);

      const db = await openBrowserDatabase('app.sqlite', {
        idb,
        autoSave: true,
        autoSaveDebounceMs: 5,
      });
      db.exec('CREATE TABLE todos (id INTEGER PRIMARY KEY, title TEXT);');
      db.run('INSERT INTO todos (title) VALUES (?)', 'ship browser adapter');
      await db.close(); // autoSave flushes on close

      const reloaded = await openBrowserDatabase('app.sqlite', {
        idb,
        create: false,
      });
      expect(reloaded.query('SELECT title FROM todos').values()).toEqual([
        ['ship browser adapter'],
      ]);
      const raw = reloaded.serialize();
      await reloaded.close();

      const native = NativeBunSqlite.deserialize(raw);
      expect(native.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
      native.close();

      await adapter.remove?.();
      expect(await adapter.exists?.()).toBe(false);
    });

    test('NodeFileStorageAdapter uses random-access savePages on in-place updates and enforces file locks', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'paged.sqlite');
      const adapter = new NodeFileStorageAdapter(dbPath, {
        lockTimeoutMs: 500,
        staleLockMs: 50,
      });

      let fullSaveCalls = 0;
      let pageSaveCalls = 0;
      const origSave = adapter.save.bind(adapter);
      const origSavePages = adapter.savePages.bind(adapter);
      adapter.save = async (bytes) => {
        fullSaveCalls++;
        return origSave(bytes);
      };
      adapter.savePages = async (writes, total) => {
        pageSaveCalls++;
        return origSavePages(writes, total);
      };

      const db = await PersistentSqliteDatabase.open(adapter);
      db.exec(
        'CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, val INTEGER);',
      );
      for (let i = 1; i <= 100; i++) {
        db.run('INSERT INTO items VALUES (?, ?, ?)', i, `item-${i}`, i * 10);
      }
      await db.save();
      expect(fullSaveCalls).toBe(1);
      expect(pageSaveCalls).toBe(0);

      // In-place UPDATE should use savePages (random-access pwrite) without a full file rewrite!
      db.run(
        'UPDATE items SET label = ?, val = ? WHERE id = 42',
        'patched-42',
        4242,
      );
      await db.save();
      expect(fullSaveCalls).toBe(1);
      expect(pageSaveCalls).toBe(1);
      await db.close();

      const native = new NativeBunSqlite(dbPath, { readonly: true });
      expect(native.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
      expect(
        native.query('SELECT label, val FROM items WHERE id = 42').values(),
      ).toEqual([['patched-42', 4242]]);
      native.close();

      // Verify stale .lock recovery
      const lockPath = `${dbPath}.lock`;
      writeFileSync(lockPath, 'stale');
      const past = new Date(Date.now() - 5000);
      utimesSync(lockPath, past, past);
      const res = await adapter.withLock(async () => 'acquired');
      expect(res).toBe('acquired');
    });

    test('OpfsSyncStorageAdapter supports random-access savePages in Dedicated Web Workers', async () => {
      const files = new Map<string, Uint8Array>();
      const makeNotFound = () => {
        const err = new Error('File not found');
        err.name = 'NotFoundError';
        return err;
      };
      const syncRoot: OpfsDirectoryHandleLike = {
        async getFileHandle(name, options) {
          if (!files.has(name)) {
            if (!options?.create) throw makeNotFound();
            files.set(name, new Uint8Array(0));
          }
          return {
            async getFile() {
              const data = files.get(name) ?? new Uint8Array(0);
              const copy = data.slice();
              return {
                async arrayBuffer() {
                  return copy.buffer;
                },
              };
            },
            async createWritable() {
              throw new Error(
                'createWritable should not be called by OpfsSyncStorageAdapter',
              );
            },
            async createSyncAccessHandle() {
              return {
                getSize() {
                  return (files.get(name) ?? new Uint8Array(0)).byteLength;
                },
                read(buffer, opts) {
                  const data = files.get(name) ?? new Uint8Array(0);
                  const at = opts?.at ?? 0;
                  const target = new Uint8Array(
                    buffer.buffer,
                    buffer.byteOffset,
                    buffer.byteLength,
                  );
                  const slice = data.subarray(at, at + target.byteLength);
                  target.set(slice, 0);
                  return slice.byteLength;
                },
                write(buffer, opts) {
                  const at = opts?.at ?? 0;
                  const src = new Uint8Array(
                    buffer.buffer,
                    buffer.byteOffset,
                    buffer.byteLength,
                  );
                  let data = files.get(name) ?? new Uint8Array(0);
                  if (at + src.byteLength > data.byteLength) {
                    const grown = new Uint8Array(at + src.byteLength);
                    grown.set(data);
                    data = grown;
                  }
                  data.set(src, at);
                  files.set(name, data);
                  return src.byteLength;
                },
                truncate(newSize) {
                  const data = files.get(name) ?? new Uint8Array(0);
                  const next = new Uint8Array(newSize);
                  next.set(
                    data.subarray(0, Math.min(data.byteLength, newSize)),
                  );
                  files.set(name, next);
                },
                flush() {},
                close() {},
              };
            },
          };
        },
        async removeEntry(name) {
          if (!files.has(name)) throw makeNotFound();
          files.delete(name);
        },
      };

      const adapter = new OpfsSyncStorageAdapter(
        'worker.sqlite',
        async () => syncRoot,
      );
      let pageWritesCount = 0;
      const origSavePages = adapter.savePages.bind(adapter);
      adapter.savePages = async (writes, total) => {
        pageWritesCount++;
        return origSavePages(writes, total);
      };

      const db = await PersistentSqliteDatabase.open(adapter);
      db.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT);');
      db.run('INSERT INTO logs VALUES (1, ?), (2, ?)', 'first', 'second');
      await db.save();
      expect(pageWritesCount).toBe(0);

      db.run('UPDATE logs SET msg = ? WHERE id = 2', 'updated-in-place');
      await db.save();
      expect(pageWritesCount).toBe(1);
      await db.close();

      const raw = await adapter.load();
      if (!raw) throw new Error('expected raw bytes');
      const native = NativeBunSqlite.deserialize(raw);
      expect(native.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
      expect(native.query('SELECT msg FROM logs ORDER BY id').values()).toEqual(
        [['first'], ['updated-in-place']],
      );
      native.close();
    });
  });
});
