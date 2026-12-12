import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from '../src/lib/sqlite';
import {
  ensureHandleWritePermission,
  type LocalFileHandleLike,
  writeBytesToFileHandle,
} from '../src/services/localFileSync';
import { OpfsSessionStorage } from '../src/workers/opfsStorage';

function createMockOpfsEnvironment() {
  let backing = new Uint8Array(0);
  let closed = false;
  let flushedCount = 0;
  let truncateCount = 0;
  const writeOffsets: number[] = [];

  const syncHandle = {
    getSize: () => backing.byteLength,
    read: (buffer: ArrayBufferView, options?: { at?: number }) => {
      const offset = options?.at ?? 0;
      const target = new Uint8Array(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength,
      );
      const slice = backing.subarray(offset, offset + target.byteLength);
      target.set(slice);
      return slice.byteLength;
    },
    write: (buffer: ArrayBufferView, options?: { at?: number }) => {
      const offset = options?.at ?? 0;
      writeOffsets.push(offset);
      const src = new Uint8Array(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength,
      );
      const needed = offset + src.byteLength;
      if (needed > backing.byteLength) {
        const grown = new Uint8Array(needed);
        grown.set(backing);
        backing = grown;
      }
      backing.set(src, offset);
      return src.byteLength;
    },
    truncate: (newSize: number) => {
      truncateCount += 1;
      const resized = new Uint8Array(newSize);
      resized.set(backing.subarray(0, Math.min(newSize, backing.byteLength)));
      backing = resized;
    },
    flush: () => {
      flushedCount += 1;
    },
    close: () => {
      closed = true;
    },
  };

  const fileHandle = {
    createSyncAccessHandle: async () => {
      closed = false;
      return syncHandle;
    },
  };

  const dirHandle = {
    getDirectoryHandle: async () => dirHandle,
    getFileHandle: async () => fileHandle,
    removeEntry: async () => {
      backing = new Uint8Array(0);
    },
  };

  return {
    getDirectory: async () => dirHandle,
    getBacking: () => backing,
    isClosed: () => closed,
    getFlushedCount: () => flushedCount,
    getTruncateCount: () => truncateCount,
    getWriteOffsets: () => writeOffsets,
  };
}

describe('Hybrid OPFS + File System Access sync helpers', () => {
  const originalNavigator = globalThis.navigator;

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
    });
  });

  it('writes, applies in-place page patches without truncating, seeds in chunks, and clears in OpfsSessionStorage', async () => {
    const mockOpfs = createMockOpfsEnvironment();
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        storage: {
          getDirectory: mockOpfs.getDirectory,
        },
      },
      configurable: true,
    });

    const storage = new OpfsSessionStorage();
    const initial = new Uint8Array(8192);
    initial.set([1, 2, 3, 4], 0);
    initial.set([10, 20, 30, 40], 4096);

    expect(await storage.writeAllChunked(initial, () => false, 4096)).toBe(
      true,
    );
    expect(mockOpfs.getTruncateCount()).toBe(1);
    expect(mockOpfs.getWriteOffsets()).toEqual([0, 4096]);
    expect(await storage.readAll()).toEqual(initial);

    // Apply targeted delta patch at offset 4096 and header offset 0 without truncating
    const patched = await storage.writePatches(
      [
        { offset: 4096, bytes: new Uint8Array([99, 88, 77, 66]) },
        { offset: 0, bytes: new Uint8Array([5, 6, 7, 8]) },
      ],
      8192,
    );
    expect(patched).toBe(true);
    expect(mockOpfs.getTruncateCount()).toBe(1); // No truncate on page delta!

    const afterPatch = await storage.readAll();
    expect(afterPatch?.subarray(0, 4)).toEqual(new Uint8Array([5, 6, 7, 8]));
    expect(afterPatch?.subarray(4096, 4100)).toEqual(
      new Uint8Array([99, 88, 77, 66]),
    );

    // Size mismatch cleanly returns false so caller can fall back to writeAll
    expect(
      await storage.writePatches(
        [{ offset: 0, bytes: new Uint8Array([1]) }],
        12288,
      ),
    ).toBe(false);

    await storage.clear();
    expect(mockOpfs.isClosed()).toBe(true);
    expect(await storage.readAll()).toBeNull();
  });

  it('appends, reads back, and clears 4 KB dirty-page patches in active.patchlog without copying base file', async () => {
    const files = new Map<string, Uint8Array>();
    const makeHandle = (name: string) => ({
      createSyncAccessHandle: async () => ({
        getSize: () => files.get(name)?.byteLength ?? 0,
        read: (buffer: ArrayBufferView, options?: { at?: number }) => {
          const offset = options?.at ?? 0;
          const src = files.get(name) ?? new Uint8Array(0);
          const dst = new Uint8Array(
            buffer.buffer,
            buffer.byteOffset,
            buffer.byteLength,
          );
          const slice = src.subarray(offset, offset + dst.byteLength);
          dst.set(slice);
          return slice.byteLength;
        },
        write: (buffer: ArrayBufferView, options?: { at?: number }) => {
          const offset = options?.at ?? 0;
          const src = new Uint8Array(
            buffer.buffer,
            buffer.byteOffset,
            buffer.byteLength,
          );
          const cur = files.get(name) ?? new Uint8Array(0);
          const needed = offset + src.byteLength;
          let next = cur;
          if (needed > cur.byteLength) {
            next = new Uint8Array(needed);
            next.set(cur);
          }
          next.set(src, offset);
          files.set(name, next);
          return src.byteLength;
        },
        truncate: (newSize: number) => {
          const cur = files.get(name) ?? new Uint8Array(0);
          const next = new Uint8Array(newSize);
          next.set(cur.subarray(0, Math.min(newSize, cur.byteLength)));
          files.set(name, next);
        },
        flush: () => undefined,
        close: () => undefined,
      }),
    });

    const dirHandle = {
      getDirectoryHandle: async () => dirHandle,
      getFileHandle: async (name: string) => makeHandle(name),
      removeEntry: async (name: string) => {
        files.delete(name);
      },
    };

    Object.defineProperty(globalThis, 'navigator', {
      value: { storage: { getDirectory: async () => dirHandle } },
      configurable: true,
    });

    const storage = new OpfsSessionStorage();
    const baseSize = 727_199_744; // ~693.5 MB
    const pagePatch = new Uint8Array([42, 43, 44, 45]);
    const headerPatch = new Uint8Array([1, 2, 3, 4]);

    expect(
      await storage.appendPatchLog(baseSize, [
        { offset: 40960, bytes: pagePatch },
        { offset: 0, bytes: headerPatch },
      ]),
    ).toBe(true);

    // Base `active.sqlite` was never created!
    expect(files.has('active.sqlite')).toBe(false);
    expect(files.has('active.patchlog')).toBe(true);

    const decoded = await storage.readPatchLog();
    expect(decoded?.baseTotalBytes).toBe(baseSize);
    expect(decoded?.patches).toEqual([
      { offset: 40960, bytes: pagePatch },
      { offset: 0, bytes: headerPatch },
    ]);

    await storage.clearPatchLog();
    expect(await storage.readPatchLog()).toBeNull();
  });

  it('patches Database.rawBytes in place via exportDelta({ mutateInPlace: true }) without cloning the full buffer', () => {
    const seed = new Database(':memory:');
    seed.run('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
    seed.run("INSERT INTO items (id, label) VALUES (1, 'alpha'), (2, 'beta')");
    const bytes = new Uint8Array(seed.serialize());
    seed.close();

    const db = Database.deserialize(bytes);
    const originalBuffer = db.rawBytes.buffer;

    db.run("UPDATE items SET label = 'gamma' WHERE id = 2");
    const delta = db.exportDelta({ mutateInPlace: true });

    expect(delta.kind).toBe('pages');
    expect(delta.bytes.buffer).toBe(originalBuffer); // Zero full-buffer clone!
    expect(delta.writes?.length).toBeGreaterThanOrEqual(2);

    // Verify the patched bytes deserialize cleanly with the updated row
    const reopened = Database.deserialize(delta.bytes);
    const rows = reopened
      .query('SELECT id, label FROM items ORDER BY id')
      .all();
    expect(rows).toEqual([
      { id: 1, label: 'alpha' },
      { id: 2, label: 'gamma' },
    ]);
    reopened.close();
    db.close();
  });

  it('verifies permissions and writes bytes atomically to a LocalFileHandleLike', async () => {
    let permission: PermissionState = 'prompt';
    const writtenChunks: Uint8Array[] = [];
    let writableClosed = false;

    const handle: LocalFileHandleLike = {
      kind: 'file',
      name: 'demo.sqlite',
      getFile: async () => new File([], 'demo.sqlite'),
      queryPermission: async () => permission,
      requestPermission: async () => {
        permission = 'granted';
        return permission;
      },
      createWritable: async () => ({
        write: async (data) => {
          writtenChunks.push(
            data instanceof Uint8Array
              ? data
              : new Uint8Array(await data.arrayBuffer()),
          );
        },
        close: async () => {
          writableClosed = true;
        },
      }),
    };

    expect(await ensureHandleWritePermission(handle, false)).toBe(false);
    expect(await ensureHandleWritePermission(handle, true)).toBe(true);

    const payload = new Uint8Array([83, 81, 76, 105, 116, 101]);
    await writeBytesToFileHandle(handle, payload, false);
    expect(writtenChunks).toEqual([payload]);
    expect(writableClosed).toBe(true);
  });
});
