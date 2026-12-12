import type {
  CellValue,
  ColumnInfo,
  NewColumnDraft,
  SchemaItem,
} from '../lib/sqlite/core/types';
import { exportDatabaseBytes } from '../services/exportService';
import {
  clearPersistedSessionMeta,
  ensureHandleWritePermission,
  isAbortError,
  loadPersistedSessionMeta,
  pickLocalSqliteFile,
  pickSaveLocalSqliteFile,
  savePersistedSessionMeta,
  supportsFileSystemAccess,
  writeBytesToFileHandle,
  type LocalFileHandleLike,
} from '../services/localFileSync';
import { sqliteClient } from '../workers/sqliteClient';
import { createStore } from './createStore';
import { pushToast } from './toastStore';

export type StorageMode = 'memory' | 'opfs' | 'hybrid';
export type SyncStatus = 'idle' | 'saving' | 'synced' | 'unsynced' | 'error';

export interface RecoverableSessionInfo {
  fileName: string;
  fileSize: number;
  updatedAt: number;
  hasHandle: boolean;
}

export interface DbState {
  fileName: string | null;
  fileSize: number;
  isDirty: boolean;
  loading: boolean;
  schema: SchemaItem[];
  mutationVersion: number;
  storageMode: StorageMode;
  syncStatus: SyncStatus;
  syncError: string | null;
  hasLocalFileHandle: boolean;
  autoSync: boolean;
  lastSyncedAt: number | null;
  recoverableSession: RecoverableSessionInfo | null;
}

export const dbStore = createStore<DbState>({
  fileName: null,
  fileSize: 0,
  isDirty: false,
  loading: false,
  schema: [],
  mutationVersion: 0,
  storageMode: 'memory',
  syncStatus: 'idle',
  syncError: null,
  hasLocalFileHandle: false,
  autoSync: true,
  lastSyncedAt: null,
  recoverableSession: null,
});

const AUTO_SYNC_DEBOUNCE_MS = 500;

let activeLocalHandle: LocalFileHandleLike | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncInFlight: Promise<boolean> | null = null;
let syncPendingAgain = false;

function clearPendingSyncTimer(): void {
  if (syncTimer !== null) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
}

function resolveStorageMode(opfsSaved: boolean, hasHandle: boolean): StorageMode {
  if (hasHandle) return 'hybrid';
  return opfsSaved ? 'opfs' : 'memory';
}

function scheduleAutoSync(): void {
  if (!activeLocalHandle || !dbStore.getState().autoSync) return;
  clearPendingSyncTimer();
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncToLocalFileNow({ requestPermission: false, silent: true });
  }, AUTO_SYNC_DEBOUNCE_MS);
}

export async function initRecoverableSession(): Promise<void> {
  const meta = await loadPersistedSessionMeta();
  if (!meta) return;
  dbStore.setState({
    recoverableSession: {
      fileName: meta.fileName,
      fileSize: meta.fileSize,
      updatedAt: meta.updatedAt,
      hasHandle: meta.handle !== null,
    },
  });
}

export async function dismissRecoverableSession(): Promise<void> {
  await clearPersistedSessionMeta();
  await sqliteClient.request({ type: 'clearOpfs' }).catch(() => undefined);
  dbStore.setState({ recoverableSession: null });
}

export async function resumeRecoverableSession(): Promise<boolean> {
  dbStore.setState({ loading: true });
  try {
    const meta = await loadPersistedSessionMeta();
    const { schema, fileSize, opfsSaved } = await sqliteClient.request({ type: 'openFromOpfs' });

    let restoredHandle: LocalFileHandleLike | null = meta?.handle ?? null;
    if (restoredHandle) {
      const granted = await ensureHandleWritePermission(restoredHandle, true).catch(() => false);
      if (!granted) {
        restoredHandle = null;
      }
    }

    activeLocalHandle = restoredHandle;
    const fileName = meta?.fileName ?? 'recovered.sqlite';

    dbStore.setState((prev) => ({
      fileName,
      fileSize,
      isDirty: !restoredHandle,
      loading: false,
      schema,
      mutationVersion: prev.mutationVersion + 1,
      storageMode: resolveStorageMode(opfsSaved, Boolean(restoredHandle)),
      syncStatus: restoredHandle ? 'synced' : 'unsynced',
      syncError: null,
      hasLocalFileHandle: Boolean(restoredHandle),
      lastSyncedAt: restoredHandle ? Date.now() : null,
      recoverableSession: null,
    }));

    pushToast(
      'success',
      restoredHandle
        ? `Resumed ${fileName} with live local file sync`
        : `Resumed ${fileName} from OPFS`
    );
    return true;
  } catch (err) {
    await dismissRecoverableSession();
    dbStore.setState({ loading: false });
    pushToast('error', err instanceof Error ? err.message : 'Could not resume saved session.');
    return false;
  }
}

export async function openDatabaseBytes(
  bytes: Uint8Array,
  name: string,
  localHandle: LocalFileHandleLike | null = null
): Promise<boolean> {
  clearPendingSyncTimer();
  dbStore.setState({ loading: true });
  try {
    let verifiedHandle = localHandle;
    if (verifiedHandle) {
      // Request readwrite while still inside the user's picker/drop gesture
      const granted = await ensureHandleWritePermission(verifiedHandle, true).catch(() => false);
      if (!granted) {
        verifiedHandle = null;
      }
    }

    const transferable = new Uint8Array(bytes.byteLength);
    transferable.set(bytes);
    const { schema, fileSize, opfsSaved } = await sqliteClient.request(
      { type: 'openBytes', bytes: transferable },
      [transferable.buffer]
    );

    activeLocalHandle = verifiedHandle;

    if (opfsSaved) {
      void savePersistedSessionMeta({
        fileName: name,
        fileSize,
        updatedAt: Date.now(),
        handle: verifiedHandle,
      });
    }

    dbStore.setState((prev) => ({
      fileName: name,
      fileSize,
      isDirty: false,
      loading: false,
      schema,
      mutationVersion: prev.mutationVersion + 1,
      storageMode: resolveStorageMode(opfsSaved, Boolean(verifiedHandle)),
      syncStatus: verifiedHandle ? 'synced' : 'idle',
      syncError: null,
      hasLocalFileHandle: Boolean(verifiedHandle),
      lastSyncedAt: verifiedHandle ? Date.now() : null,
      recoverableSession: null,
    }));
    return true;
  } catch (err) {
    dbStore.setState({ loading: false });
    pushToast('error', err instanceof Error ? err.message : 'Failed to open SQLite file.');
    return false;
  }
}

export async function openDatabaseFile(
  file: File,
  handle: LocalFileHandleLike | null = null
): Promise<boolean> {
  const buffer = await file.arrayBuffer();
  return openDatabaseBytes(new Uint8Array(buffer), file.name, handle);
}

export async function pickAndOpenLocalDatabase(): Promise<'opened' | 'cancelled' | 'unsupported'> {
  if (!supportsFileSystemAccess()) return 'unsupported';
  try {
    const picked = await pickLocalSqliteFile();
    if (!picked) return 'cancelled';
    const ok = await openDatabaseFile(picked.file, picked.handle);
    return ok ? 'opened' : 'cancelled';
  } catch (err) {
    if (isAbortError(err)) return 'cancelled';
    pushToast('error', err instanceof Error ? err.message : 'Failed to open local file.');
    return 'cancelled';
  }
}

export async function openPublicDatabase(urlPath: string, name: string): Promise<boolean> {
  dbStore.setState({ loading: true });
  try {
    const resolvedUrl = `${import.meta.env.BASE_URL}${urlPath.replace(/^\/+/, '')}`;
    const res = await fetch(resolvedUrl);
    if (!res.ok) {
      throw new Error(`Could not fetch ${resolvedUrl} (${res.status}).`);
    }
    const buffer = await res.arrayBuffer();
    return await openDatabaseBytes(new Uint8Array(buffer), name, null);
  } catch (err) {
    dbStore.setState({ loading: false });
    pushToast('error', err instanceof Error ? err.message : `Failed to load ${name}.`);
    return false;
  }
}

export async function createNewDatabase(): Promise<boolean> {
  clearPendingSyncTimer();
  dbStore.setState({ loading: true });
  try {
    const { schema, fileSize, opfsSaved } = await sqliteClient.request({ type: 'createEmpty' });
    activeLocalHandle = null;

    if (opfsSaved) {
      void savePersistedSessionMeta({
        fileName: 'untitled.sqlite',
        fileSize,
        updatedAt: Date.now(),
        handle: null,
      });
    }

    dbStore.setState((prev) => ({
      fileName: 'untitled.sqlite',
      fileSize,
      isDirty: false,
      loading: false,
      schema,
      mutationVersion: prev.mutationVersion + 1,
      storageMode: resolveStorageMode(opfsSaved, false),
      syncStatus: 'idle',
      syncError: null,
      hasLocalFileHandle: false,
      lastSyncedAt: null,
      recoverableSession: null,
    }));
    return true;
  } catch (err) {
    dbStore.setState({ loading: false });
    pushToast('error', err instanceof Error ? err.message : 'Failed to create database.');
    return false;
  }
}

export async function closeDatabase(): Promise<void> {
  clearPendingSyncTimer();
  activeLocalHandle = null;
  await sqliteClient.request({ type: 'close', clearOpfs: true }).catch(() => undefined);
  await clearPersistedSessionMeta();
  dbStore.setState({
    fileName: null,
    fileSize: 0,
    isDirty: false,
    loading: false,
    schema: [],
    mutationVersion: 0,
    storageMode: 'memory',
    syncStatus: 'idle',
    syncError: null,
    hasLocalFileHandle: false,
    lastSyncedAt: null,
    recoverableSession: null,
  });
}

export async function syncToLocalFileNow(options?: {
  requestPermission?: boolean;
  silent?: boolean;
}): Promise<boolean> {
  clearPendingSyncTimer();
  const handle = activeLocalHandle;
  if (!handle) return false;

  if (syncInFlight) {
    syncPendingAgain = true;
    return syncInFlight;
  }

  const runSync = async (): Promise<boolean> => {
    dbStore.setState({ syncStatus: 'saving', syncError: null });
    try {
      const { bytes } = await sqliteClient.request({ type: 'serialize' });
      await writeBytesToFileHandle(handle, bytes, options?.requestPermission ?? false);
      const now = Date.now();
      dbStore.setState({
        fileSize: bytes.byteLength,
        isDirty: false,
        syncStatus: 'synced',
        syncError: null,
        lastSyncedAt: now,
      });
      const currentName = dbStore.getState().fileName ?? handle.name;
      void savePersistedSessionMeta({
        fileName: currentName,
        fileSize: bytes.byteLength,
        updatedAt: now,
        handle,
      });
      if (!options?.silent) {
        pushToast('success', `Synced ${currentName} to disk`);
      }
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to sync to local file.';
      dbStore.setState({
        isDirty: true,
        syncStatus: 'error',
        syncError: message,
      });
      if (!options?.silent) {
        pushToast('error', message);
      }
      return false;
    } finally {
      syncInFlight = null;
      if (syncPendingAgain) {
        syncPendingAgain = false;
        void syncToLocalFileNow({ requestPermission: false, silent: true });
      }
    }
  };

  syncInFlight = runSync();
  return syncInFlight;
}

export async function linkLocalFileAndSync(): Promise<boolean> {
  const { fileName } = dbStore.getState();
  if (!fileName) return false;
  if (!supportsFileSystemAccess()) {
    await exportCurrentDatabase();
    return true;
  }

  try {
    const handle = await pickSaveLocalSqliteFile(fileName);
    if (!handle) return false;
    activeLocalHandle = handle;
    dbStore.setState({
      fileName: handle.name,
      hasLocalFileHandle: true,
      storageMode: 'hybrid',
      syncError: null,
    });
    return await syncToLocalFileNow({ requestPermission: true, silent: false });
  } catch (err) {
    if (isAbortError(err)) return false;
    pushToast('error', err instanceof Error ? err.message : 'Failed to link local file.');
    return false;
  }
}

export async function saveOrExportDatabase(): Promise<void> {
  if (activeLocalHandle) {
    await syncToLocalFileNow({ requestPermission: true, silent: false });
    return;
  }
  if (supportsFileSystemAccess()) {
    await linkLocalFileAndSync();
    return;
  }
  await exportCurrentDatabase();
}

export function toggleAutoSync(): void {
  const next = !dbStore.getState().autoSync;
  dbStore.setState({ autoSync: next });
  if (next && activeLocalHandle && dbStore.getState().isDirty) {
    void syncToLocalFileNow({ requestPermission: true, silent: true });
  }
}

export async function exportCurrentDatabase(): Promise<void> {
  const { fileName } = dbStore.getState();
  if (!fileName) return;
  try {
    const { bytes } = await sqliteClient.request({ type: 'serialize' });
    dbStore.setState((prev) => ({
      fileSize: bytes.byteLength,
      isDirty: prev.hasLocalFileHandle ? prev.isDirty : false,
    }));
    exportDatabaseBytes(bytes, fileName);
    pushToast('success', `Exported ${fileName}`);
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : 'Failed to export database.');
  }
}

export function notifyDatabaseMutated(
  schema: SchemaItem[],
  fileSize?: number,
  opfsSaved?: boolean
): void {
  const prev = dbStore.getState();
  const nextSize = fileSize ?? prev.fileSize;
  const hasHandle = activeLocalHandle !== null;
  const nextStorageMode =
    opfsSaved !== undefined ? resolveStorageMode(opfsSaved, hasHandle) : prev.storageMode;

  dbStore.setState({
    schema,
    fileSize: nextSize,
    isDirty: true,
    mutationVersion: prev.mutationVersion + 1,
    storageMode: nextStorageMode,
    syncStatus: hasHandle ? 'unsynced' : prev.syncStatus,
    syncError: null,
  });

  if (prev.fileName && (opfsSaved || nextStorageMode !== 'memory')) {
    void savePersistedSessionMeta({
      fileName: prev.fileName,
      fileSize: nextSize,
      updatedAt: Date.now(),
      handle: activeLocalHandle,
    });
  }

  if (hasHandle && prev.autoSync) {
    scheduleAutoSync();
  }
}

export async function createTableInDb(
  tableName: string,
  columns: NewColumnDraft[]
): Promise<SchemaItem[]> {
  const { schema, fileSize, opfsSaved } = await sqliteClient.request({
    type: 'createTable',
    tableName,
    columns,
  });
  notifyDatabaseMutated(schema, fileSize, opfsSaved);
  return schema;
}

export async function addColumnToTable(
  tableName: string,
  column: NewColumnDraft
): Promise<SchemaItem[]> {
  const { schema, fileSize, opfsSaved } = await sqliteClient.request({
    type: 'addColumn',
    tableName,
    column,
  });
  notifyDatabaseMutated(schema, fileSize, opfsSaved);
  return schema;
}

export async function dropSchemaObject(
  kind: 'table' | 'view',
  name: string
): Promise<SchemaItem[] | null> {
  try {
    const { schema, fileSize, opfsSaved } = await sqliteClient.request({
      type: 'dropObject',
      kind,
      name,
    });
    notifyDatabaseMutated(schema, fileSize, opfsSaved);
    return schema;
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : `Failed to drop ${kind}.`);
    return null;
  }
}

export async function saveViewInDb(params: {
  mode: 'create' | 'edit';
  previousName?: string;
  name: string;
  selectSql: string;
}): Promise<SchemaItem[]> {
  const { schema, fileSize, opfsSaved } = await sqliteClient.request({
    type: 'saveView',
    ...params,
  });
  notifyDatabaseMutated(schema, fileSize, opfsSaved);
  return schema;
}

export async function editCellInDb(params: {
  tableName: string;
  columns: ColumnInfo[];
  row: CellValue[];
  colIndex: number;
  newValue: CellValue;
}): Promise<void> {
  try {
    const { schema, fileSize, opfsSaved } = await sqliteClient.request({
      type: 'editCell',
      ...params,
    });
    notifyDatabaseMutated(schema, fileSize, opfsSaved);
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : 'Failed to update cell.');
  }
}

export async function insertRowInDb(params: {
  tableName: string;
  columns: ColumnInfo[];
  values: CellValue[];
}): Promise<void> {
  const { schema, fileSize, opfsSaved } = await sqliteClient.request({
    type: 'insertRow',
    ...params,
  });
  notifyDatabaseMutated(schema, fileSize, opfsSaved);
}

export async function deleteRowInDb(params: {
  tableName: string;
  columns: ColumnInfo[];
  row: CellValue[];
}): Promise<void> {
  try {
    const { schema, fileSize, opfsSaved } = await sqliteClient.request({
      type: 'deleteRow',
      ...params,
    });
    notifyDatabaseMutated(schema, fileSize, opfsSaved);
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : 'Failed to delete row.');
  }
}
