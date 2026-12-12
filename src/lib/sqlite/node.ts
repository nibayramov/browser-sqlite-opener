import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { registerSyncFileHooks } from './engine/database';

registerSyncFileHooks({
  existsSync(path: string): boolean {
    return existsSync(path);
  },
  readFileSync(path: string): Uint8Array {
    const buf = readFileSync(path);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  },
  writeFileSync(path: string, bytes: Uint8Array): void {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
      writeFileSync(tmpPath, bytes);
      renameSync(tmpPath, path);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  },
});

export {
  NodeFileStorageAdapter,
  type NodeFileStorageOptions,
  openFileDatabase,
  openFileDatabaseSync,
  saveFileDatabaseSync,
} from './adapters/nodeFile';
export * from './index';
export { default } from './index';
