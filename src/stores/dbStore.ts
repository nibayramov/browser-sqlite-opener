import type {
  CellValue,
  ColumnInfo,
  NewColumnDraft,
  SchemaItem,
} from '../lib/sqlite/core/types';
import { exportDatabaseBytes } from '../services/exportService';
import { sqliteClient } from '../workers/sqliteClient';
import { createStore } from './createStore';
import { pushToast } from './toastStore';

export interface DbState {
  fileName: string | null;
  fileSize: number;
  isDirty: boolean;
  loading: boolean;
  schema: SchemaItem[];
  mutationVersion: number;
}

export const dbStore = createStore<DbState>({
  fileName: null,
  fileSize: 0,
  isDirty: false,
  loading: false,
  schema: [],
  mutationVersion: 0,
});

export async function openDatabaseBytes(bytes: Uint8Array, name: string): Promise<boolean> {
  dbStore.setState({ loading: true });
  try {
    const transferable = new Uint8Array(bytes.byteLength);
    transferable.set(bytes);
    const { schema, fileSize } = await sqliteClient.request(
      { type: 'openBytes', bytes: transferable },
      [transferable.buffer]
    );
    dbStore.setState({
      fileName: name,
      fileSize,
      isDirty: false,
      loading: false,
      schema,
      mutationVersion: dbStore.getState().mutationVersion + 1,
    });
    return true;
  } catch (err) {
    dbStore.setState({ loading: false });
    pushToast('error', err instanceof Error ? err.message : 'Failed to open SQLite file.');
    return false;
  }
}

export async function openDatabaseFile(file: File): Promise<boolean> {
  const buffer = await file.arrayBuffer();
  return openDatabaseBytes(new Uint8Array(buffer), file.name);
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
    return await openDatabaseBytes(new Uint8Array(buffer), name);
  } catch (err) {
    dbStore.setState({ loading: false });
    pushToast('error', err instanceof Error ? err.message : `Failed to load ${name}.`);
    return false;
  }
}

export async function createNewDatabase(): Promise<boolean> {
  dbStore.setState({ loading: true });
  try {
    const { schema, fileSize } = await sqliteClient.request({ type: 'createEmpty' });
    dbStore.setState({
      fileName: 'untitled.sqlite',
      fileSize,
      isDirty: false,
      loading: false,
      schema,
      mutationVersion: dbStore.getState().mutationVersion + 1,
    });
    return true;
  } catch (err) {
    dbStore.setState({ loading: false });
    pushToast('error', err instanceof Error ? err.message : 'Failed to create database.');
    return false;
  }
}

export async function closeDatabase(): Promise<void> {
  await sqliteClient.request({ type: 'close' }).catch(() => undefined);
  dbStore.setState({
    fileName: null,
    fileSize: 0,
    isDirty: false,
    loading: false,
    schema: [],
    mutationVersion: 0,
  });
}

export async function exportCurrentDatabase(): Promise<void> {
  const { fileName } = dbStore.getState();
  if (!fileName) return;
  try {
    const { bytes } = await sqliteClient.request({ type: 'serialize' });
    dbStore.setState({ fileSize: bytes.byteLength, isDirty: false });
    exportDatabaseBytes(bytes, fileName);
    pushToast('success', `Exported ${fileName}`);
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : 'Failed to export database.');
  }
}

export async function createTableInDb(
  tableName: string,
  columns: NewColumnDraft[]
): Promise<SchemaItem[]> {
  const { schema } = await sqliteClient.request({
    type: 'createTable',
    tableName,
    columns,
  });
  dbStore.setState((prev) => ({
    schema,
    isDirty: true,
    mutationVersion: prev.mutationVersion + 1,
  }));
  return schema;
}

export async function addColumnToTable(
  tableName: string,
  column: NewColumnDraft
): Promise<SchemaItem[]> {
  const { schema } = await sqliteClient.request({
    type: 'addColumn',
    tableName,
    column,
  });
  dbStore.setState((prev) => ({
    schema,
    isDirty: true,
    mutationVersion: prev.mutationVersion + 1,
  }));
  return schema;
}

export async function dropSchemaObject(
  kind: 'table' | 'view',
  name: string
): Promise<SchemaItem[] | null> {
  try {
    const { schema } = await sqliteClient.request({
      type: 'dropObject',
      kind,
      name,
    });
    dbStore.setState((prev) => ({
      schema,
      isDirty: true,
      mutationVersion: prev.mutationVersion + 1,
    }));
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
  const { schema } = await sqliteClient.request({
    type: 'saveView',
    ...params,
  });
  dbStore.setState((prev) => ({
    schema,
    isDirty: true,
    mutationVersion: prev.mutationVersion + 1,
  }));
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
    const { schema } = await sqliteClient.request({
      type: 'editCell',
      ...params,
    });
    dbStore.setState((prev) => ({
      schema,
      isDirty: true,
      mutationVersion: prev.mutationVersion + 1,
    }));
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : 'Failed to update cell.');
  }
}

export async function insertRowInDb(params: {
  tableName: string;
  columns: ColumnInfo[];
  values: CellValue[];
}): Promise<void> {
  const { schema } = await sqliteClient.request({
    type: 'insertRow',
    ...params,
  });
  dbStore.setState((prev) => ({
    schema,
    isDirty: true,
    mutationVersion: prev.mutationVersion + 1,
  }));
}

export async function deleteRowInDb(params: {
  tableName: string;
  columns: ColumnInfo[];
  row: CellValue[];
}): Promise<void> {
  try {
    const { schema } = await sqliteClient.request({
      type: 'deleteRow',
      ...params,
    });
    dbStore.setState((prev) => ({
      schema,
      isDirty: true,
      mutationVersion: prev.mutationVersion + 1,
    }));
  } catch (err) {
    pushToast('error', err instanceof Error ? err.message : 'Failed to delete row.');
  }
}
