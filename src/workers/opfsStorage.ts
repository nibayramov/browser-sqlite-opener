/**
 * Worker-side Origin Private File System (OPFS) storage helper.
 * Uses FileSystemSyncAccessHandle for fast, in-place page-level delta writes
 * and chunked background seeding, with graceful fallback when OPFS is unavailable.
 */

export interface BytePatch {
  offset: number;
  bytes: Uint8Array;
}

interface SyncAccessHandleLike {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface OpfsFileHandleLike {
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
  getFile?: () => Promise<File>;
  createWritable?: () => Promise<{
    write: (data: Uint8Array) => Promise<void>;
    close: () => Promise<void>;
  }>;
}

interface OpfsDirectoryHandleLike {
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

const OPFS_DIR_NAME = 'sqlite-lens';
const ACTIVE_OPFS_FILE = 'active.sqlite';
const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB chunks

export class OpfsSessionStorage {
  private syncHandle: SyncAccessHandleLike | null = null;
  private fileHandle: OpfsFileHandleLike | null = null;
  private available: boolean | null = null;

  private async getDirectory(): Promise<OpfsDirectoryHandleLike | null> {
    if (this.available === false) return null;
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== 'function'
    ) {
      this.available = false;
      return null;
    }

    try {
      const root = (await navigator.storage.getDirectory()) as unknown as OpfsDirectoryHandleLike;
      const dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      this.available = true;
      return dir;
    } catch {
      this.available = false;
      return null;
    }
  }

  async open(): Promise<boolean> {
    if (this.syncHandle || this.fileHandle) return true;
    const dir = await this.getDirectory();
    if (!dir) return false;

    try {
      const fh = await dir.getFileHandle(ACTIVE_OPFS_FILE, { create: true });
      this.fileHandle = fh;
      if (typeof fh.createSyncAccessHandle === 'function') {
        this.syncHandle = await fh.createSyncAccessHandle();
      }
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  /**
   * Applies targeted 4 KB dirty-page + header patches in place via SyncAccessHandle
   * without truncating or rewriting the full database file.
   * Returns false if SyncAccessHandle is unavailable or file size does not match.
   */
  async writePatches(writes: BytePatch[], totalBytes: number): Promise<boolean> {
    const ready = await this.open();
    if (!ready || !this.syncHandle) return false;
    if (this.syncHandle.getSize() !== totalBytes) return false;

    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      if (w.bytes.byteLength > 0) {
        this.syncHandle.write(w.bytes, { at: w.offset });
      }
    }
    this.syncHandle.flush();
    return true;
  }

  /**
   * Writes the full database buffer to OPFS in place using SyncAccessHandle
   * (zero swap-file overhead) or falls back to WritableStream if unavailable.
   */
  async writeAll(bytes: Uint8Array): Promise<boolean> {
    const ready = await this.open();
    if (!ready) return false;

    if (this.syncHandle) {
      this.syncHandle.truncate(bytes.byteLength);
      if (bytes.byteLength > 0) {
        this.syncHandle.write(bytes, { at: 0 });
      }
      this.syncHandle.flush();
      return true;
    }

    if (this.fileHandle?.createWritable) {
      const writable = await this.fileHandle.createWritable();
      await writable.write(bytes);
      await writable.close();
      return true;
    }

    return false;
  }

  /**
   * Streams a large database into OPFS in chunks, yielding to the worker event loop
   * between chunks so UI queries stay responsive. Aborts cleanly if `shouldAbort()` returns true.
   */
  async writeAllChunked(
    bytes: Uint8Array,
    shouldAbort: () => boolean,
    chunkBytes = DEFAULT_CHUNK_BYTES
  ): Promise<boolean> {
    const ready = await this.open();
    if (!ready) return false;
    if (shouldAbort()) return false;

    if (this.syncHandle) {
      this.syncHandle.truncate(bytes.byteLength);
      for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
        if (shouldAbort()) return false;
        const end = Math.min(offset + chunkBytes, bytes.byteLength);
        this.syncHandle.write(bytes.subarray(offset, end), { at: offset });
        if (end < bytes.byteLength) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      if (shouldAbort()) return false;
      this.syncHandle.flush();
      return true;
    }

    return this.writeAll(bytes);
  }

  /**
   * Reads the persisted OPFS database file back into a Uint8Array.
   */
  async readAll(): Promise<Uint8Array | null> {
    const ready = await this.open();
    if (!ready) return null;

    if (this.syncHandle) {
      const size = this.syncHandle.getSize();
      if (size === 0) return null;
      const buffer = new Uint8Array(size);
      this.syncHandle.read(buffer, { at: 0 });
      return buffer;
    }

    if (this.fileHandle?.getFile) {
      const file = await this.fileHandle.getFile();
      if (file.size === 0) return null;
      return new Uint8Array(await file.arrayBuffer());
    }

    return null;
  }

  async clear(): Promise<void> {
    this.close();
    const dir = await this.getDirectory();
    if (!dir) return;
    try {
      await dir.removeEntry(ACTIVE_OPFS_FILE);
    } catch {
      // Entry may not exist
    }
  }

  close(): void {
    if (this.syncHandle) {
      try {
        this.syncHandle.close();
      } catch {
        // Ignore close errors
      }
      this.syncHandle = null;
    }
    this.fileHandle = null;
  }
}
