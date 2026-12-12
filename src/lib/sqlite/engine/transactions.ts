import type { TableData } from '../core/types';
import type { DatabaseSnapshot, EngineContext } from './types';

export function takeSnapshot(ctx: EngineContext): DatabaseSnapshot {
  const tc = new Map<string, TableData>();
  for (const [k, v] of ctx.tableCache.entries()) {
    tc.set(k, { columns: v.columns.slice(), rows: v.rows.slice() });
  }
  const patched = new Map<string, Set<number>>();
  for (const [k, v] of ctx.patchedTableRows.entries()) {
    patched.set(k, new Set(v));
  }
  const rowids = new Map<string, number[] | 'contiguous'>();
  for (const [k, v] of ctx.tableBinaryRowids.entries()) {
    rowids.set(k, v === 'contiguous' ? 'contiguous' : v.slice());
  }
  return {
    masterRows: ctx.masterRows.map((m) => ({ ...m })),
    tableCache: tc,
    autoIncSeq: new Map(ctx.autoIncSeq),
    dirtyTables: new Set(ctx.dirtyTables),
    patchedTableRows: patched,
    fullRebuildTables: new Set(ctx.fullRebuildTables),
    tableBinaryRowids: rowids,
    schemaDirty: ctx.schemaDirty,
    isDirty: ctx.isDirty,
    tablePageLayouts: new Map(ctx.tablePageLayouts),
    rawBytes: ctx.rawBytes,
    header: ctx.header,
  };
}

export function restoreSnapshot(
  ctx: EngineContext,
  snap: DatabaseSnapshot,
): void {
  ctx.masterRows = snap.masterRows.map((m) => ({ ...m }));
  ctx.tableCache = new Map();
  for (const [k, v] of snap.tableCache.entries()) {
    ctx.tableCache.set(k, { columns: v.columns.slice(), rows: v.rows.slice() });
  }
  ctx.autoIncSeq = new Map(snap.autoIncSeq);
  ctx.dirtyTables = new Set(snap.dirtyTables);
  ctx.patchedTableRows = new Map();
  for (const [k, v] of snap.patchedTableRows.entries()) {
    ctx.patchedTableRows.set(k, new Set(v));
  }
  ctx.fullRebuildTables = new Set(snap.fullRebuildTables);
  ctx.tableBinaryRowids = new Map();
  for (const [k, v] of snap.tableBinaryRowids.entries()) {
    ctx.tableBinaryRowids.set(k, v === 'contiguous' ? 'contiguous' : v.slice());
  }
  ctx.schemaDirty = snap.schemaDirty;
  ctx.tablePageLayouts = new Map(snap.tablePageLayouts);
  ctx.rawBytes = snap.rawBytes;
  ctx.header = snap.header;
  ctx.columnsCache.clear();
  ctx.constraintsCache.clear();
  ctx.pkIndexCache.clear();
  ctx.secondaryIndexCache.clear();
  ctx.viewCache.clear();
  ctx.lazyViewCache.clear();
  ctx.streamingJoinViewCache.clear();
  ctx.tableRowCountCache.clear();
  ctx.projectedTableCache.clear();
  ctx.tableIndexMap = null;
  ctx.schemaVersion++;
  ctx.isDirty = snap.isDirty;
}

export function beginTransaction(ctx: EngineContext): void {
  if (ctx.txBaseSnapshot) {
    throw new Error('cannot start a transaction within a transaction');
  }
  ctx.txBaseSnapshot = takeSnapshot(ctx);
}

export function commitTransaction(ctx: EngineContext): void {
  ctx.txBaseSnapshot = null;
  ctx.savepoints = [];
}

export function rollbackTransaction(
  ctx: EngineContext,
  savepoint?: string,
): void {
  if (savepoint) {
    const spName = savepoint.toLowerCase();
    let idx = -1;
    for (let i = ctx.savepoints.length - 1; i >= 0; i--) {
      if (ctx.savepoints[i].name === spName) {
        idx = i;
        break;
      }
    }
    if (idx === -1) throw new Error(`no such savepoint: ${savepoint}`);
    restoreSnapshot(ctx, ctx.savepoints[idx].snapshot);
    // SQLite keeps the savepoint active after ROLLBACK TO SAVEPOINT
    ctx.savepoints = ctx.savepoints.slice(0, idx + 1);
    ctx.savepoints[idx] = { name: spName, snapshot: takeSnapshot(ctx) };
  } else {
    if (ctx.txBaseSnapshot) {
      restoreSnapshot(ctx, ctx.txBaseSnapshot);
    }
    ctx.txBaseSnapshot = null;
    ctx.savepoints = [];
  }
}

export function createSavepoint(ctx: EngineContext, name: string): void {
  ctx.savepoints.push({
    name: name.toLowerCase(),
    snapshot: takeSnapshot(ctx),
  });
}

export function releaseSavepoint(ctx: EngineContext, name: string): void {
  const spName = name.toLowerCase();
  let idx = -1;
  for (let i = ctx.savepoints.length - 1; i >= 0; i--) {
    if (ctx.savepoints[i].name === spName) {
      idx = i;
      break;
    }
  }
  if (idx === -1) throw new Error(`no such savepoint: ${name}`);
  ctx.savepoints = ctx.savepoints.slice(0, idx);
}
