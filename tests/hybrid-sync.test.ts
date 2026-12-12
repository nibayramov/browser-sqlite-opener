import { afterEach, describe, expect, it } from 'bun:test';
import {
  ensureHandleWritePermission,
  writeBytesToFileHandle,
  type LocalFileHandleLike,
} from '../src/services/localFileSync';
import { OpfsSessionStorage } from '../src/workers/opfsStorage';

function createMockOpfsEnvironment() {
  let backing = new Uint8Array(0);
  let closed = false;
  let flushedCount = 0;

  const syncHandle = {
    getSize: () => backing.byteLength,
    read: (buffer: ArrayBufferView, options?: { at?: number }) => {
      const offset = options?.at ?? 0;
      const target = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const slice = backing.subarray(offset, offset + target.byteLength);
      target.set(slice);
      return slice.byteLength;
    },
    write: (buffer: ArrayBufferView, options?: { at?: number }) => {
      const offset = options?.at ?? 0;
      const src = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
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

  it('writes, flushes, reads back, and clears bytes in OpfsSessionStorage via SyncAccessHandle', async () => {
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
    const initial = new Uint8Array([1, 2, 3, 4, 5]);
    expect(await storage.writeAll(initial)).toBe(true);
    expect(mockOpfs.getFlushedCount()).toBe(1);
    expect(await storage.readAll()).toEqual(initial);

    // Truncate + overwrite with smaller payload
    const updated = new Uint8Array([9, 8]);
    expect(await storage.writeAll(updated)).toBe(true);
    expect(await storage.readAll()).toEqual(updated);
    expect(mockOpfs.getBacking().byteLength).toBe(2);

    await storage.clear();
    expect(mockOpfs.isClosed()).toBe(true);
    expect(await storage.readAll()).toBeNull();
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
            data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer())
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
