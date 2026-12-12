import { PersistentSqliteDatabase } from './persistentDatabase';
import type {
  OpenPersistentOptions,
  PageWrite,
  SqliteStorageAdapter,
} from './types';

interface OpfsWritableStreamLike {
  write(data: BufferSource): Promise<void>;
  close(): Promise<void>;
}

export interface OpfsSyncAccessHandleLike {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface OpfsFileHandleLike {
  getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
  createWritable(): Promise<OpfsWritableStreamLike>;
  createSyncAccessHandle?(): Promise<OpfsSyncAccessHandleLike>;
}

export interface OpfsDirectoryHandleLike {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

interface WebLockManagerLike {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
}

function getWebLocks(): WebLockManagerLike | null {
  const nav = globalThis.navigator as
    | { locks?: WebLockManagerLike }
    | undefined;
  return nav?.locks && typeof nav.locks.request === 'function'
    ? nav.locks
    : null;
}

function withWebLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  const locks = getWebLocks();
  if (!locks) return fn();
  return locks.request(lockName, fn);
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    ((err as { name?: string }).name === 'NotFoundError' ||
      (err as { code?: number }).code === 8)
  );
}

function defaultOpfsRoot(): Promise<OpfsDirectoryHandleLike> {
  const nav = globalThis.navigator as
    | { storage?: { getDirectory?: () => Promise<OpfsDirectoryHandleLike> } }
    | undefined;
  if (!nav?.storage?.getDirectory) {
    return Promise.reject(
      new Error(
        'Origin Private File System (OPFS) is not available in this runtime.',
      ),
    );
  }
  return nav.storage.getDirectory();
}

/**
 * Browser Origin Private File System (OPFS) adapter for fast binary SQLite persistence
 * on the main thread (uses `createWritable()` + Web Locks across tabs).
 */
export class OpfsStorageAdapter implements SqliteStorageAdapter {
  readonly fileName: string;
  private readonly getRoot: () => Promise<OpfsDirectoryHandleLike>;

  constructor(
    fileName: string,
    getRoot?: () => Promise<OpfsDirectoryHandleLike>,
  ) {
    this.fileName = fileName;
    this.getRoot = getRoot ?? defaultOpfsRoot;
  }

  async load(): Promise<Uint8Array | null> {
    const root = await this.getRoot();
    try {
      const handle = await root.getFileHandle(this.fileName, { create: false });
      const file = await handle.getFile();
      const buf = await file.arrayBuffer();
      return buf.byteLength > 0 ? new Uint8Array(buf) : null;
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async save(bytes: Uint8Array): Promise<void> {
    const root = await this.getRoot();
    const handle = await root.getFileHandle(this.fileName, { create: true });
    const writable = await handle.createWritable();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await writable.write(copy);
    await writable.close();
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withWebLock(`browsersqlite:opfs:${this.fileName}`, fn);
  }

  async exists(): Promise<boolean> {
    const root = await this.getRoot();
    try {
      await root.getFileHandle(this.fileName, { create: false });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) return false;
      throw err;
    }
  }

  async remove(): Promise<void> {
    const root = await this.getRoot();
    try {
      await root.removeEntry(this.fileName);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }
}

/**
 * High-performance browser Web Worker OPFS adapter backed by `FileSystemSyncAccessHandle`.
 * Supports true random-access 4 KB page-level writes (`savePages`) with sub-millisecond flushes.
 */
export class OpfsSyncStorageAdapter implements SqliteStorageAdapter {
  readonly fileName: string;
  private readonly getRoot: () => Promise<OpfsDirectoryHandleLike>;

  constructor(
    fileName: string,
    getRoot?: () => Promise<OpfsDirectoryHandleLike>,
  ) {
    this.fileName = fileName;
    this.getRoot = getRoot ?? defaultOpfsRoot;
  }

  private async openSyncHandle(
    create: boolean,
  ): Promise<OpfsSyncAccessHandleLike | null> {
    const root = await this.getRoot();
    try {
      const handle = await root.getFileHandle(this.fileName, { create });
      if (typeof handle.createSyncAccessHandle !== 'function') {
        throw new Error(
          'FileSystemSyncAccessHandle is only available inside a Dedicated Web Worker.',
        );
      }
      return await handle.createSyncAccessHandle();
    } catch (err) {
      if (!create && isNotFoundError(err)) return null;
      throw err;
    }
  }

  async load(): Promise<Uint8Array | null> {
    const access = await this.openSyncHandle(false);
    if (!access) return null;
    try {
      const size = access.getSize();
      if (size <= 0) return null;
      const out = new Uint8Array(size);
      access.read(out, { at: 0 });
      return out;
    } finally {
      access.close();
    }
  }

  async save(bytes: Uint8Array): Promise<void> {
    const access = await this.openSyncHandle(true);
    if (!access) {
      throw new Error(
        `Failed to open OPFS sync access handle: ${this.fileName}`,
      );
    }
    try {
      access.truncate(bytes.byteLength);
      access.write(bytes, { at: 0 });
      access.flush();
    } finally {
      access.close();
    }
  }

  async savePages(
    writes: PageWrite[],
    expectedTotalBytes: number,
  ): Promise<void> {
    const access = await this.openSyncHandle(false);
    if (!access) {
      throw new Error(
        `OPFS file does not exist for page-level write: ${this.fileName}`,
      );
    }
    try {
      const size = access.getSize();
      if (size !== expectedTotalBytes) {
        throw new Error(
          `OPFS page-level save size mismatch: disk=${size}, expected=${expectedTotalBytes}`,
        );
      }
      for (let i = 0; i < writes.length; i++) {
        const w = writes[i];
        access.write(w.bytes, { at: w.offset });
      }
      access.flush();
    } finally {
      access.close();
    }
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withWebLock(`browsersqlite:opfs:${this.fileName}`, fn);
  }

  async exists(): Promise<boolean> {
    const root = await this.getRoot();
    try {
      await root.getFileHandle(this.fileName, { create: false });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) return false;
      throw err;
    }
  }

  async remove(): Promise<void> {
    const root = await this.getRoot();
    try {
      await root.removeEntry(this.fileName);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }
}

export interface IndexedDbStorageOptions {
  dbName?: string;
  storeName?: string;
  idb?: IDBFactory;
}

/**
 * Browser IndexedDB adapter for universal SQLite persistence across all browsers.
 */
export class IndexedDbStorageAdapter implements SqliteStorageAdapter {
  readonly key: string;
  readonly dbName: string;
  readonly storeName: string;
  private readonly idbFactory: IDBFactory | undefined;

  constructor(key: string, options: IndexedDbStorageOptions = {}) {
    this.key = key;
    this.dbName = options.dbName ?? 'browsersqlite_storage';
    this.storeName = options.storeName ?? 'databases';
    this.idbFactory = options.idb;
  }

  private getIdb(): IDBFactory {
    const factory = this.idbFactory ?? globalThis.indexedDB;
    if (!factory) {
      throw new Error('IndexedDB is not available in this runtime.');
    }
    return factory;
  }

  private openIdb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = this.getIdb().open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () =>
        reject(req.error ?? new Error('Failed to open IndexedDB.'));
    });
  }

  async load(): Promise<Uint8Array | null> {
    const db = await this.openIdb();
    try {
      return await new Promise<Uint8Array | null>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readonly');
        const store = tx.objectStore(this.storeName);
        const req = store.get(this.key);
        req.onsuccess = () => {
          const val = req.result;
          if (val instanceof Uint8Array) {
            resolve(val.byteLength > 0 ? val : null);
          } else if (val instanceof ArrayBuffer) {
            resolve(val.byteLength > 0 ? new Uint8Array(val) : null);
          } else {
            resolve(null);
          }
        };
        req.onerror = () =>
          reject(req.error ?? new Error('Failed to read from IndexedDB.'));
      });
    } finally {
      db.close();
    }
  }

  async save(bytes: Uint8Array): Promise<void> {
    const db = await this.openIdb();
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        const store = tx.objectStore(this.storeName);
        const req = store.put(copy, this.key);
        req.onerror = () =>
          reject(req.error ?? new Error('Failed to write to IndexedDB.'));
        tx.oncomplete = () => resolve();
        tx.onerror = () =>
          reject(tx.error ?? new Error('IndexedDB transaction failed.'));
      });
    } finally {
      db.close();
    }
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withWebLock(`browsersqlite:idb:${this.dbName}:${this.key}`, fn);
  }

  async exists(): Promise<boolean> {
    const data = await this.load();
    return data !== null;
  }

  async remove(): Promise<void> {
    const db = await this.openIdb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        const store = tx.objectStore(this.storeName);
        const req = store.delete(this.key);
        req.onerror = () =>
          reject(req.error ?? new Error('Failed to delete from IndexedDB.'));
        tx.oncomplete = () => resolve();
        tx.onerror = () =>
          reject(tx.error ?? new Error('IndexedDB delete transaction failed.'));
      });
    } finally {
      db.close();
    }
  }
}

export interface BrowserStorageOptions extends IndexedDbStorageOptions {
  prefer?: 'opfs' | 'opfs-sync' | 'indexeddb';
  opfsRoot?: () => Promise<OpfsDirectoryHandleLike>;
}

export function isOpfsAvailable(): boolean {
  const nav = globalThis.navigator as
    | { storage?: { getDirectory?: unknown } }
    | undefined;
  return typeof nav?.storage?.getDirectory === 'function';
}

/**
 * Create a browser persistence adapter, preferring OPFS when available and
 * falling back seamlessly to IndexedDB.
 */
export function createBrowserStorageAdapter(
  name: string,
  options: BrowserStorageOptions = {},
): SqliteStorageAdapter {
  const prefer = options.prefer ?? 'opfs';
  if (prefer === 'opfs-sync' && (options.opfsRoot || isOpfsAvailable())) {
    return new OpfsSyncStorageAdapter(name, options.opfsRoot);
  }
  if (prefer === 'opfs' && (options.opfsRoot || isOpfsAvailable())) {
    return new OpfsStorageAdapter(name, options.opfsRoot);
  }
  return new IndexedDbStorageAdapter(name, options);
}

/**
 * Open a SQLite database persisted in browser storage (OPFS / Worker SyncAccessHandle / IndexedDB).
 */
export async function openBrowserDatabase(
  name: string,
  options: OpenPersistentOptions & BrowserStorageOptions = {},
): Promise<PersistentSqliteDatabase> {
  const adapter = createBrowserStorageAdapter(name, options);
  return PersistentSqliteDatabase.open(adapter, options);
}
