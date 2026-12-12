import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  access,
  mkdir,
  open as openFile,
  readFile,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import { Database } from '../engine/database';
import { PersistentSqliteDatabase } from './persistentDatabase';
import type {
  OpenPersistentOptions,
  PageWrite,
  SqliteStorageAdapter,
} from './types';

function isErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === code
  );
}

function makeTempPath(filePath: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface NodeFileStorageOptions {
  /** Max time in ms to wait when acquiring the advisory `.lock` file. Default: 5000. */
  lockTimeoutMs?: number;
  /** Age in ms after which a leftover `.lock` file is considered stale and cleared. Default: 30000. */
  staleLockMs?: number;
}

/**
 * Server-side filesystem adapter for Node.js, Bun, and Deno.
 * Supports atomic full-file writes (temp + fsync + rename), true random-access 4 KB page-level
 * writes (`savePages`) for sub-millisecond incremental saves, and exclusive advisory file locking.
 */
export class NodeFileStorageAdapter implements SqliteStorageAdapter {
  readonly filePath: string;
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  constructor(filePath: string, options: NodeFileStorageOptions = {}) {
    this.filePath = filePath;
    this.lockPath = `${filePath}.lock`;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
    this.staleLockMs = options.staleLockMs ?? 30_000;
  }

  async load(): Promise<Uint8Array | null> {
    try {
      const buf = await readFile(this.filePath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err) {
      if (isErrorCode(err, 'ENOENT')) return null;
      throw err;
    }
  }

  async save(bytes: Uint8Array): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = makeTempPath(this.filePath);
    let fh: Awaited<ReturnType<typeof openFile>> | null = null;
    try {
      fh = await openFile(tmpPath, 'w');
      await fh.writeFile(bytes);
      await fh.sync();
      await fh.close();
      fh = null;
      await rename(tmpPath, this.filePath);
    } catch (err) {
      if (fh) {
        try {
          await fh.close();
        } catch {
          // ignore close error during cleanup
        }
      }
      try {
        await unlink(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  /**
   * Random-access 4 KB page-level write (`pwrite` + `fsync`) without rewriting the entire file.
   * Throws if the file does not exist or its size no longer matches `expectedTotalBytes`,
   * allowing callers to fall back cleanly to an atomic full `save()`.
   */
  async savePages(
    writes: PageWrite[],
    expectedTotalBytes: number,
  ): Promise<void> {
    let fh: Awaited<ReturnType<typeof openFile>> | null = null;
    try {
      fh = await openFile(this.filePath, 'r+');
      const info = await fh.stat();
      if (info.size !== expectedTotalBytes) {
        throw new Error(
          `Page-level save size mismatch: disk=${info.size}, expected=${expectedTotalBytes}`,
        );
      }
      for (let i = 0; i < writes.length; i++) {
        const w = writes[i];
        let written = 0;
        while (written < w.bytes.byteLength) {
          const res = await fh.write(
            w.bytes,
            written,
            w.bytes.byteLength - written,
            w.offset + written,
          );
          if (res.bytesWritten <= 0) {
            throw new Error(`Short page write at offset ${w.offset + written}`);
          }
          written += res.bytesWritten;
        }
      }
      await fh.sync();
    } finally {
      if (fh) {
        await fh.close();
      }
    }
  }

  /**
   * Acquires an exclusive advisory lock file (`<db>.lock`) around `fn` to coordinate
   * concurrent writers across processes or instances.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const dir = dirname(this.lockPath);
    await mkdir(dir, { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;
    let delay = 5;
    let lockHandle: Awaited<ReturnType<typeof openFile>> | null = null;

    while (!lockHandle) {
      try {
        lockHandle = await openFile(this.lockPath, 'wx');
        await lockHandle.writeFile(`${process.pid}:${Date.now()}\n`);
      } catch (err) {
        if (!isErrorCode(err, 'EEXIST')) throw err;
        try {
          const st = await stat(this.lockPath);
          if (Date.now() - st.mtimeMs > this.staleLockMs) {
            await unlink(this.lockPath).catch(() => undefined);
            continue;
          }
        } catch {
          // Lock was released concurrently; retry immediately
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for SQLite lock file: ${this.lockPath}`,
          );
        }
        await sleep(delay);
        delay = Math.min(delay * 2, 50);
      }
    }

    try {
      return await fn();
    } finally {
      try {
        await lockHandle.close();
      } catch {
        // ignore close error
      }
      try {
        await unlink(this.lockPath);
      } catch {
        // ignore unlink error
      }
    }
  }

  async exists(): Promise<boolean> {
    try {
      await access(this.filePath);
      return true;
    } catch (err) {
      if (isErrorCode(err, 'ENOENT')) return false;
      throw err;
    }
  }

  async remove(): Promise<void> {
    try {
      await unlink(this.filePath);
    } catch (err) {
      if (!isErrorCode(err, 'ENOENT')) throw err;
    }
  }
}

/**
 * Open a SQLite database backed by a local file on the server (Node.js / Bun / Deno).
 */
export async function openFileDatabase(
  filePath: string,
  options?: OpenPersistentOptions & NodeFileStorageOptions,
): Promise<PersistentSqliteDatabase> {
  return PersistentSqliteDatabase.open(
    new NodeFileStorageAdapter(filePath, options),
    options,
  );
}

/**
 * Synchronously open a SQLite database from a local file on the server.
 */
export function openFileDatabaseSync(
  filePath: string,
  options: { create?: boolean } = {},
): Database {
  const create = options.create ?? true;
  if (existsSync(filePath)) {
    const buf = readFileSync(filePath);
    if (buf.byteLength > 0) {
      return new Database(
        new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      );
    }
  }
  if (!create) {
    throw new Error(`SQLite database file not found: ${filePath}`);
  }
  return Database.createEmpty();
}

/**
 * Synchronously persist a Database to disk via atomic temp-file + rename.
 */
export function saveFileDatabaseSync(
  db: Database,
  filePath: string,
  forceFullRebuild = false,
): Uint8Array {
  const bytes = db.exportBytes(forceFullRebuild);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = makeTempPath(filePath);
  try {
    writeFileSync(tmpPath, bytes);
    renameSync(tmpPath, filePath);
    return bytes;
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}
