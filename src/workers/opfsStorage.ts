/**
 * Worker-side Origin Private File System (OPFS) storage helper.
 * Supports:
 * - Full-file persistence (`active.sqlite`) with in-place 4 KB delta writes (`writePatches`)
 * - Lightweight append-only 4 KB patch log (`active.patchlog`) for large (>= 50 MB)
 *   linked local files so opening and editing never copy hundreds of MB into OPFS.
 */

export interface BytePatch {
  offset: number;
  bytes: Uint8Array;
}

export interface PatchLogData {
  baseTotalBytes: number;
  patches: BytePatch[];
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
    options?: { create?: boolean },
  ): Promise<OpfsDirectoryHandleLike>;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

const OPFS_DIR_NAME = 'sqlite-lens';
const ACTIVE_OPFS_FILE = 'active.sqlite';
const ACTIVE_PATCH_LOG_FILE = 'active.patchlog';
const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB chunks

// Patch log header: "SLPG" (4) + version u32 (4) + baseTotalBytes f64 (8) = 16 bytes
const PATCH_LOG_MAGIC = 0x534c5047; // 'SLPG'
const PATCH_LOG_VERSION = 1;
const PATCH_LOG_HEADER_BYTES = 16;

export class OpfsSessionStorage {
  private syncHandle: SyncAccessHandleLike | null = null;
  private fileHandle: OpfsFileHandleLike | null = null;
  private patchSyncHandle: SyncAccessHandleLike | null = null;
  private patchFileHandle: OpfsFileHandleLike | null = null;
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
      const root =
        (await navigator.storage.getDirectory()) as unknown as OpfsDirectoryHandleLike;
      const dir = await root.getDirectoryHandle(OPFS_DIR_NAME, {
        create: true,
      });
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

  private async openPatchLog(): Promise<boolean> {
    if (this.patchSyncHandle || this.patchFileHandle) return true;
    const dir = await this.getDirectory();
    if (!dir) return false;

    try {
      const fh = await dir.getFileHandle(ACTIVE_PATCH_LOG_FILE, {
        create: true,
      });
      this.patchFileHandle = fh;
      if (typeof fh.createSyncAccessHandle === 'function') {
        this.patchSyncHandle = await fh.createSyncAccessHandle();
      }
      return true;
    } catch {
      this.closePatchLog();
      return false;
    }
  }

  /**
   * Checks whether OPFS is available in this worker context without allocating a full DB copy.
   */
  async isAvailable(): Promise<boolean> {
    return (await this.getDirectory()) !== null;
  }

  /**
   * Appends 4 KB dirty-page + header patches to `active.patchlog` in < 1 ms.
   * Avoids copying a 500+ MB base database into OPFS when a local OS file handle is linked.
   */
  async appendPatchLog(
    baseTotalBytes: number,
    writes: BytePatch[],
  ): Promise<boolean> {
    if (writes.length === 0) return true;
    const ready = await this.openPatchLog();
    if (!ready || !this.patchSyncHandle) return false;

    let cursor = this.patchSyncHandle.getSize();
    if (cursor === 0) {
      const header = new Uint8Array(PATCH_LOG_HEADER_BYTES);
      const hv = new DataView(header.buffer);
      hv.setUint32(0, PATCH_LOG_MAGIC, false);
      hv.setUint32(4, PATCH_LOG_VERSION, false);
      hv.setFloat64(8, baseTotalBytes, false);
      this.patchSyncHandle.write(header, { at: 0 });
      cursor = PATCH_LOG_HEADER_BYTES;
    }

    let payloadSize = 0;
    for (let i = 0; i < writes.length; i++) {
      payloadSize += 12 + writes[i].bytes.byteLength;
    }

    const batch = new Uint8Array(payloadSize);
    const bv = new DataView(batch.buffer);
    let pos = 0;
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      bv.setFloat64(pos, w.offset, false);
      bv.setUint32(pos + 8, w.bytes.byteLength, false);
      pos += 12;
      batch.set(w.bytes, pos);
      pos += w.bytes.byteLength;
    }

    this.patchSyncHandle.write(batch, { at: cursor });
    this.patchSyncHandle.flush();
    return true;
  }

  /**
   * Reads and decodes any persisted dirty-page patches from `active.patchlog`.
   */
  async readPatchLog(): Promise<PatchLogData | null> {
    const ready = await this.openPatchLog();
    if (!ready) return null;

    let raw: Uint8Array | null = null;
    if (this.patchSyncHandle) {
      const size = this.patchSyncHandle.getSize();
      if (size < PATCH_LOG_HEADER_BYTES) return null;
      raw = new Uint8Array(size);
      this.patchSyncHandle.read(raw, { at: 0 });
    } else if (this.patchFileHandle?.getFile) {
      const file = await this.patchFileHandle.getFile();
      if (file.size < PATCH_LOG_HEADER_BYTES) return null;
      raw = new Uint8Array(await file.arrayBuffer());
    }

    if (!raw || raw.byteLength < PATCH_LOG_HEADER_BYTES) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    if (view.getUint32(0, false) !== PATCH_LOG_MAGIC) return null;
    if (view.getUint32(4, false) !== PATCH_LOG_VERSION) return null;
    const baseTotalBytes = view.getFloat64(8, false);

    const patches: BytePatch[] = [];
    let pos = PATCH_LOG_HEADER_BYTES;
    while (pos + 12 <= raw.byteLength) {
      const offset = view.getFloat64(pos, false);
      const length = view.getUint32(pos + 8, false);
      pos += 12;
      if (pos + length > raw.byteLength) break;
      patches.push({ offset, bytes: raw.slice(pos, pos + length) });
      pos += length;
    }

    return patches.length > 0 ? { baseTotalBytes, patches } : null;
  }

  async clearPatchLog(): Promise<void> {
    if (this.patchSyncHandle) {
      try {
        this.patchSyncHandle.truncate(0);
        this.patchSyncHandle.flush();
        return;
      } catch {
        this.closePatchLog();
      }
    } else {
      this.closePatchLog();
    }

    const dir = await this.getDirectory();
    if (!dir) return;
    try {
      await dir.removeEntry(ACTIVE_PATCH_LOG_FILE);
    } catch {
      // Entry may not exist
    }
  }

  /**
   * Applies targeted 4 KB dirty-page + header patches in place via SyncAccessHandle
   * without truncating or rewriting the full database file.
   * Returns false if SyncAccessHandle is unavailable or file size does not match.
   */
  async writePatches(
    writes: BytePatch[],
    totalBytes: number,
  ): Promise<boolean> {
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
    chunkBytes = DEFAULT_CHUNK_BYTES,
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
    try {
      await dir.removeEntry(ACTIVE_PATCH_LOG_FILE);
    } catch {
      // Entry may not exist
    }
  }

  private closePatchLog(): void {
    if (this.patchSyncHandle) {
      try {
        this.patchSyncHandle.close();
      } catch {
        // Ignore close errors
      }
      this.patchSyncHandle = null;
    }
    this.patchFileHandle = null;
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
    this.closePatchLog();
  }
}
