import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { access, mkdir, open as openFile, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CustomSqliteDatabase } from '../engine/database';
import { PersistentSqliteDatabase } from './persistentDatabase';
import type { OpenPersistentOptions, SqliteStorageAdapter } from './types';

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT';
}

function makeTempPath(filePath: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
}

/**
 * Server-side filesystem adapter for Node.js, Bun, and Deno.
 * Uses atomic write-to-temp + fsync + rename to avoid corrupting database files on crash.
 */
export class NodeFileStorageAdapter implements SqliteStorageAdapter {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<Uint8Array | null> {
    try {
      const buf = await readFile(this.filePath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err) {
      if (isEnoent(err)) return null;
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

  async exists(): Promise<boolean> {
    try {
      await access(this.filePath);
      return true;
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }

  async remove(): Promise<void> {
    try {
      await unlink(this.filePath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
  }
}

/**
 * Open a SQLite database backed by a local file on the server (Node.js / Bun / Deno).
 */
export async function openFileDatabase(
  filePath: string,
  options?: OpenPersistentOptions
): Promise<PersistentSqliteDatabase> {
  return PersistentSqliteDatabase.open(new NodeFileStorageAdapter(filePath), options);
}

/**
 * Synchronously open a SQLite database from a local file on the server.
 */
export function openFileDatabaseSync(
  filePath: string,
  options: { create?: boolean } = {}
): CustomSqliteDatabase {
  const create = options.create ?? true;
  if (existsSync(filePath)) {
    const buf = readFileSync(filePath);
    if (buf.byteLength > 0) {
      return new CustomSqliteDatabase(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    }
  }
  if (!create) {
    throw new Error(`SQLite database file not found: ${filePath}`);
  }
  return CustomSqliteDatabase.createEmpty();
}

/**
 * Synchronously persist a CustomSqliteDatabase to disk via atomic temp-file + rename.
 */
export function saveFileDatabaseSync(
  db: CustomSqliteDatabase,
  filePath: string,
  forceFullRebuild = false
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
