import {
  Database,
  queryTablePage,
  readSchema,
  type SQLQueryBindings,
} from '../lib/sqlite';
import type { LocalFileHandleLike } from '../services/localFileSync';
import {
  buildRowWhereClause,
  executeSqlStatements,
  formatColumnDef,
  quoteIdent,
} from '../services/sqlBuilder';
import { OpfsSessionStorage } from './opfsStorage';
import type {
  DeltaKind,
  SyncToLocalResult,
  WorkerEvent,
  WorkerRequest,
  WorkerResponse,
} from './protocol';

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse, transfer?: Transferable[]) => void;
}

const ctx = self as unknown as WorkerScope;
const STREAM_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB chunks for zero-copy streaming writes
const LARGE_PATCH_LOG_THRESHOLD_BYTES = 50 * 1024 * 1024; // 50 MB: use 4 KB OPFS patch log instead of copying base file

let db: Database | null = null;
let activeLocalHandle: LocalFileHandleLike | null = null;
const opfs = new OpfsSessionStorage();

type PendingDiskState =
  | { kind: 'clean' }
  | { kind: 'pages'; patches: Map<number, Uint8Array>; totalBytes: number }
  | { kind: 'full' };

let pendingDiskState: PendingDiskState = { kind: 'clean' };
let pendingEditCount = 0;

// When true, OPFS stores only an append-only 4 KB patch log (`active.patchlog`)
// on top of the linked visible OS file, avoiding any 500+ MB OPFS copy on open/edit.
let usePatchLogMode = false;

// Background OPFS seeding state (used only for unlinked > 16 MB files)
let opfsSeedVersion = 0;
let opfsSeeded = false;
let opfsSeedPromise: Promise<boolean> | null = null;

function emitEvent(event: WorkerEvent): void {
  ctx.postMessage(event);
}

function requireDb(): Database {
  if (!db) {
    throw new Error('No database is currently open.');
  }
  return db;
}

function cancelPendingOpfsSeed(): void {
  opfsSeedVersion += 1;
  opfsSeeded = false;
  opfsSeedPromise = null;
}

function startBackgroundOpfsSeed(bytes: Uint8Array): void {
  cancelPendingOpfsSeed();
  const version = opfsSeedVersion;
  opfsSeedPromise = opfs
    .writeAllChunked(bytes, () => version !== opfsSeedVersion)
    .then((ok) => {
      if (version === opfsSeedVersion) {
        opfsSeeded = ok;
        opfsSeedPromise = null;
        emitEvent({ kind: 'event', type: 'opfsSeeded', ok });
      }
      return ok;
    })
    .catch(() => {
      if (version === opfsSeedVersion) {
        opfsSeeded = false;
        opfsSeedPromise = null;
        emitEvent({ kind: 'event', type: 'opfsSeeded', ok: false });
      }
      return false;
    });
}

function closeCurrentDb(): void {
  cancelPendingOpfsSeed();
  activeLocalHandle = null;
  pendingDiskState = { kind: 'clean' };
  pendingEditCount = 0;
  usePatchLogMode = false;
  if (db) {
    db.close();
    db = null;
  }
}

function recordPendingDiskDelta(
  deltaKind: DeltaKind,
  totalBytes: number,
  writes?: { offset: number; bytes: Uint8Array }[],
): void {
  if (deltaKind === 'clean') return;
  pendingEditCount += 1;

  if (deltaKind === 'full' || !writes || writes.length === 0) {
    pendingDiskState = { kind: 'full' };
    return;
  }
  if (pendingDiskState.kind === 'full') return;
  if (pendingDiskState.kind === 'clean') {
    pendingDiskState = { kind: 'pages', patches: new Map(), totalBytes };
  }
  if (pendingDiskState.totalBytes !== totalBytes) {
    pendingDiskState = { kind: 'full' };
    return;
  }
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i];
    // Clone the small 4 KB page / 100-byte header so later in-place mutations never alias it
    pendingDiskState.patches.set(w.offset, w.bytes.slice());
  }
}

async function persistActiveDbToOpfs(activeDb: Database): Promise<{
  fileSize: number;
  opfsSaved: boolean;
  deltaKind: DeltaKind;
  pendingEditCount: number;
}> {
  const delta = activeDb.exportDelta({ mutateInPlace: true });
  recordPendingDiskDelta(delta.kind, delta.totalBytes, delta.writes);

  if (delta.kind === 'clean') {
    return {
      fileSize: delta.totalBytes,
      opfsSaved: usePatchLogMode || opfsSeeded,
      deltaKind: 'clean',
      pendingEditCount,
    };
  }

  // Fast path for large (>= 50 MB) linked local files: append only the 4 KB dirty pages
  // to `active.patchlog` in < 1 ms without ever copying the 500+ MB base file to OPFS!
  if (
    usePatchLogMode &&
    delta.kind === 'pages' &&
    delta.writes &&
    delta.writes.length > 0
  ) {
    const saved = await opfs.appendPatchLog(delta.totalBytes, delta.writes);
    if (saved) {
      return {
        fileSize: delta.totalBytes,
        opfsSaved: true,
        deltaKind: 'pages',
        pendingEditCount,
      };
    }
  }

  // If a full rebuild happened while in patch-log mode, drop patch-log mode and persist the
  // full rebuilt snapshot to OPFS so crash recovery remains intact.
  if (usePatchLogMode && delta.kind === 'full') {
    usePatchLogMode = false;
    await opfs.clearPatchLog();
  }

  // If background OPFS seeding is still in progress:
  // - for a full rebuild, abort the old seed and write the new buffer directly
  // - for a small page delta, let seeding finish first so OPFS has the base pages
  if (opfsSeedPromise) {
    if (delta.kind === 'full') {
      cancelPendingOpfsSeed();
    } else {
      await opfsSeedPromise;
    }
  }

  let opfsSaved = false;
  if (delta.kind === 'pages' && delta.writes && opfsSeeded) {
    opfsSaved = await opfs.writePatches(delta.writes, delta.totalBytes);
  }

  if (!opfsSaved) {
    opfsSaved = await opfs.writeAll(delta.bytes);
    opfsSeeded = opfsSaved;
  }

  return {
    fileSize: delta.totalBytes,
    opfsSaved,
    deltaKind: delta.kind,
    pendingEditCount,
  };
}

async function syncActiveDbToLocalHandle(
  forceFull = false,
): Promise<SyncToLocalResult> {
  const activeDb = requireDb();
  const handle = activeLocalHandle;
  if (!handle) {
    throw new Error('No local file handle is linked.');
  }

  // Flush any unserialized dirty state in place before syncing
  if (activeDb.isDirty) {
    const delta = activeDb.exportDelta({ mutateInPlace: true });
    recordPendingDiskDelta(delta.kind, delta.totalBytes, delta.writes);
  }

  const totalBytes = activeDb.rawBytes.byteLength;
  if (!forceFull && pendingDiskState.kind === 'clean') {
    return {
      fileSize: totalBytes,
      mode: 'clean',
      bytesWritten: 0,
      pendingEditCount: 0,
    };
  }

  // Fast path: patch only the dirty 4 KB pages + 100-byte header using keepExistingData
  if (
    !forceFull &&
    pendingDiskState.kind === 'pages' &&
    pendingDiskState.patches.size > 0
  ) {
    const patches = pendingDiskState.patches;
    try {
      emitEvent({
        kind: 'event',
        type: 'syncProgress',
        percent: 10,
        phase: 'delta',
      });
      const writable = await handle.createWritable({ keepExistingData: true });
      if (typeof writable.seek === 'function') {
        let bytesWritten = 0;
        let headerPatch: Uint8Array | null = null;
        const dataEntries: [number, Uint8Array][] = [];

        for (const [offset, bytes] of patches.entries()) {
          if (offset === 0) {
            headerPatch = bytes;
          } else {
            dataEntries.push([offset, bytes]);
          }
        }

        try {
          for (let i = 0; i < dataEntries.length; i++) {
            const [offset, bytes] = dataEntries[i];
            await writable.seek(offset);
            await writable.write(bytes);
            bytesWritten += bytes.byteLength;
          }
          // Write SQLite header last so fileChangeCounter updates after data pages
          if (headerPatch) {
            await writable.seek(0);
            await writable.write(headerPatch);
            bytesWritten += headerPatch.byteLength;
          }
          emitEvent({
            kind: 'event',
            type: 'syncProgress',
            percent: 90,
            phase: 'delta',
          });
        } finally {
          await writable.close();
        }

        pendingDiskState = { kind: 'clean' };
        pendingEditCount = 0;
        await opfs.clearPatchLog();
        if (totalBytes >= LARGE_PATCH_LOG_THRESHOLD_BYTES) {
          usePatchLogMode = true;
        }
        emitEvent({
          kind: 'event',
          type: 'syncProgress',
          percent: 100,
          phase: 'delta',
        });
        return {
          fileSize: totalBytes,
          mode: 'delta',
          bytesWritten,
          pendingEditCount: 0,
        };
      }
      await writable.close();
    } catch {
      // Fall through to full chunked stream if keepExistingData fails
    }
  }

  // Full path: zero-copy chunked streaming of activeDb.rawBytes directly in the worker
  emitEvent({ kind: 'event', type: 'syncProgress', percent: 0, phase: 'full' });
  const writable = await handle.createWritable({ keepExistingData: false });
  const bytes = activeDb.rawBytes;
  try {
    for (
      let offset = 0;
      offset < bytes.byteLength;
      offset += STREAM_CHUNK_BYTES
    ) {
      const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.byteLength);
      await writable.write(bytes.subarray(offset, end));
      const percent = Math.min(95, Math.round((end / bytes.byteLength) * 95));
      emitEvent({
        kind: 'event',
        type: 'syncProgress',
        percent,
        phase: 'full',
      });
    }
  } finally {
    await writable.close();
  }

  pendingDiskState = { kind: 'clean' };
  pendingEditCount = 0;
  await opfs.clearPatchLog();
  if (totalBytes >= LARGE_PATCH_LOG_THRESHOLD_BYTES) {
    usePatchLogMode = true;
  }
  emitEvent({
    kind: 'event',
    type: 'syncProgress',
    percent: 100,
    phase: 'full',
  });
  return {
    fileSize: totalBytes,
    mode: 'full',
    bytesWritten: totalBytes,
    pendingEditCount: 0,
  };
}

async function handleRequest(req: WorkerRequest): Promise<{
  data: unknown;
  transfer?: Transferable[];
}> {
  switch (req.type) {
    case 'openBytes': {
      const nextDb = Database.deserialize(req.bytes);
      closeCurrentDb();
      db = nextDb;
      activeLocalHandle = req.localHandle ?? null;
      pendingDiskState = { kind: 'clean' };
      pendingEditCount = 0;

      const schema = readSchema(db);
      const fileSize = req.bytes.byteLength;
      await opfs.clearPatchLog();

      let opfsSaved = false;
      if (fileSize >= LARGE_PATCH_LOG_THRESHOLD_BYTES && activeLocalHandle) {
        // Large linked local file: zero OPFS copy on open! Edits append 4 KB pages to patch log.
        const available = await opfs.isAvailable();
        usePatchLogMode = available;
        opfsSeeded = false;
        opfsSaved = available;
      } else if (fileSize <= STREAM_CHUNK_BYTES) {
        usePatchLogMode = false;
        opfsSaved = await opfs.writeAll(req.bytes);
        opfsSeeded = opfsSaved;
      } else {
        usePatchLogMode = false;
        const canOpenOpfs = await opfs.open();
        opfsSaved = canOpenOpfs;
        if (canOpenOpfs) {
          startBackgroundOpfsSeed(req.bytes);
        }
      }

      return {
        data: {
          schema,
          fileSize,
          opfsSaved,
        },
      };
    }

    case 'openFromOpfs': {
      const patchLog = await opfs.readPatchLog();
      if (patchLog && req.localHandle) {
        const file = await req.localHandle.getFile();
        const baseBytes = new Uint8Array(await file.arrayBuffer());
        if (baseBytes.byteLength === patchLog.baseTotalBytes) {
          const coalesced = new Map<number, Uint8Array>();
          for (let i = 0; i < patchLog.patches.length; i++) {
            const p = patchLog.patches[i];
            baseBytes.set(p.bytes, p.offset);
            coalesced.set(p.offset, p.bytes);
          }
          const nextDb = Database.deserialize(baseBytes);
          closeCurrentDb();
          db = nextDb;
          activeLocalHandle = req.localHandle;
          usePatchLogMode = true;
          pendingDiskState = {
            kind: 'pages',
            patches: coalesced,
            totalBytes: baseBytes.byteLength,
          };
          pendingEditCount = Math.max(1, coalesced.size - 1);
          return {
            data: {
              schema: readSchema(db),
              fileSize: baseBytes.byteLength,
              opfsSaved: true,
              pendingEditCount,
            },
          };
        }
      }

      const bytes = await opfs.readAll();
      if (!bytes) {
        throw new Error('No saved OPFS session found.');
      }
      const nextDb = Database.deserialize(bytes);
      closeCurrentDb();
      db = nextDb;
      activeLocalHandle = req.localHandle ?? null;
      opfsSeeded = true;
      pendingDiskState = activeLocalHandle
        ? { kind: 'full' }
        : { kind: 'clean' };
      pendingEditCount = activeLocalHandle ? 1 : 0;
      return {
        data: {
          schema: readSchema(db),
          fileSize: bytes.byteLength,
          opfsSaved: true,
          pendingEditCount,
        },
      };
    }

    case 'clearOpfs': {
      cancelPendingOpfsSeed();
      await opfs.clear();
      return { data: undefined };
    }

    case 'createEmpty': {
      const nextDb = new Database(':memory:');
      closeCurrentDb();
      db = nextDb;
      await opfs.clearPatchLog();
      const bytes = db.rawBytes;
      const opfsSaved = await opfs.writeAll(bytes);
      opfsSeeded = opfsSaved;
      return {
        data: {
          schema: readSchema(db),
          fileSize: bytes.byteLength,
          opfsSaved,
        },
      };
    }

    case 'close': {
      closeCurrentDb();
      if (req.clearOpfs) {
        await opfs.clear();
      } else {
        opfs.close();
      }
      return { data: undefined };
    }

    case 'setLocalHandle': {
      activeLocalHandle = req.handle;
      pendingDiskState = req.handle ? { kind: 'full' } : { kind: 'clean' };
      return { data: undefined };
    }

    case 'syncToLocal': {
      const result = await syncActiveDbToLocalHandle(req.forceFull ?? false);
      return { data: result };
    }

    case 'queryPage': {
      const activeDb = requireDb();
      const {
        tableName,
        limit,
        offset,
        sortColumn,
        sortDirection,
        searchTerm,
        columns,
      } = req.query;
      const pageData = queryTablePage(activeDb, tableName, {
        limit,
        offset,
        sortColumn,
        sortDirection,
        searchTerm,
        columns,
      });
      return { data: pageData };
    }

    case 'executeSql': {
      const activeDb = requireDb();
      const { results, mutated } = executeSqlStatements(activeDb, req.sql);
      if (mutated) {
        const persisted = await persistActiveDbToOpfs(activeDb);
        return {
          data: {
            results,
            mutated,
            schema: readSchema(activeDb),
            fileSize: persisted.fileSize,
            opfsSaved: persisted.opfsSaved,
            deltaKind: persisted.deltaKind,
            pendingEditCount: persisted.pendingEditCount,
          },
        };
      }
      return {
        data: {
          results,
          mutated,
          schema: readSchema(activeDb),
        },
      };
    }

    case 'createTable': {
      const activeDb = requireDb();
      const colDefs = req.columns.map(formatColumnDef).join(', ');
      activeDb.run(`CREATE TABLE ${quoteIdent(req.tableName)} (${colDefs})`);
      const persisted = await persistActiveDbToOpfs(activeDb);
      return { data: { schema: readSchema(activeDb), ...persisted } };
    }

    case 'addColumn': {
      const activeDb = requireDb();
      activeDb.run(
        `ALTER TABLE ${quoteIdent(req.tableName)} ADD COLUMN ${formatColumnDef(req.column)}`,
      );
      const persisted = await persistActiveDbToOpfs(activeDb);
      return { data: { schema: readSchema(activeDb), ...persisted } };
    }

    case 'dropObject': {
      const activeDb = requireDb();
      const keyword =
        req.kind === 'table' ? 'TABLE' : req.kind === 'view' ? 'VIEW' : 'INDEX';
      activeDb.run(`DROP ${keyword} ${quoteIdent(req.name)}`);
      const persisted = await persistActiveDbToOpfs(activeDb);
      return { data: { schema: readSchema(activeDb), ...persisted } };
    }

    case 'saveView': {
      const activeDb = requireDb();
      const cleanedSql = req.selectSql.trim().replace(/;+\s*$/, '');
      if (req.mode === 'edit' && req.previousName) {
        const previousName = req.previousName;
        const tx = activeDb.transaction(() => {
          activeDb.run(`DROP VIEW ${quoteIdent(previousName)}`);
          activeDb.run(`CREATE VIEW ${quoteIdent(req.name)} AS ${cleanedSql}`);
        });
        tx();
      } else {
        activeDb.run(`CREATE VIEW ${quoteIdent(req.name)} AS ${cleanedSql}`);
      }
      const persisted = await persistActiveDbToOpfs(activeDb);
      return { data: { schema: readSchema(activeDb), ...persisted } };
    }

    case 'editCell': {
      const activeDb = requireDb();
      const targetCol = req.columns[req.colIndex];
      if (!targetCol) {
        throw new Error('Target column not found.');
      }
      const { whereSql, params, needsLimit } = buildRowWhereClause(
        req.columns,
        req.row,
      );
      const limitClause = needsLimit ? ' LIMIT 1' : '';
      activeDb.run(
        `UPDATE ${quoteIdent(req.tableName)} SET ${quoteIdent(targetCol.name)} = ? WHERE ${whereSql}${limitClause}`,
        (req.newValue ?? null) as SQLQueryBindings,
        ...params,
      );
      const persisted = await persistActiveDbToOpfs(activeDb);
      return { data: { schema: readSchema(activeDb), ...persisted } };
    }

    case 'insertRow': {
      const activeDb = requireDb();
      const colList = req.columns.map((c) => quoteIdent(c.name)).join(', ');
      const placeholders = req.columns.map(() => '?').join(', ');
      activeDb.run(
        `INSERT INTO ${quoteIdent(req.tableName)} (${colList}) VALUES (${placeholders})`,
        ...req.values.map((v) => (v ?? null) as SQLQueryBindings),
      );
      const persisted = await persistActiveDbToOpfs(activeDb);
      return { data: { schema: readSchema(activeDb), ...persisted } };
    }

    case 'deleteRow': {
      const activeDb = requireDb();
      const { whereSql, params, needsLimit } = buildRowWhereClause(
        req.columns,
        req.row,
      );
      const limitClause = needsLimit ? ' LIMIT 1' : '';
      activeDb.run(
        `DELETE FROM ${quoteIdent(req.tableName)} WHERE ${whereSql}${limitClause}`,
        ...params,
      );
      const persisted = await persistActiveDbToOpfs(activeDb);
      return { data: { schema: readSchema(activeDb), ...persisted } };
    }

    case 'serialize': {
      const activeDb = requireDb();
      const bytes = activeDb.serialize();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return {
        data: { bytes: copy },
        transfer: [copy.buffer],
      };
    }
  }
}

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  void (async () => {
    try {
      const { data, transfer } = await handleRequest(req);
      ctx.postMessage(
        {
          id: req.id,
          ok: true,
          data: data as WorkerResponse extends { ok: true; data: infer D }
            ? D
            : never,
        },
        transfer,
      );
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Worker operation failed.';
      ctx.postMessage({ id: req.id, ok: false, error: message });
    }
  })();
};
