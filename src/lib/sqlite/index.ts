export { Database, default, registerSyncFileHooks, type SyncFileHooks } from './engine/database';
export { Statement } from './engine/statement';
export { SQLiteError } from './core/error';
export { constants } from './core/constants';
export { PersistentSqliteDatabase } from './adapters/persistentDatabase';
export {
  createEmptyDatabase,
  executeSql,
  openDatabaseFromBytes,
  queryTablePage,
  readSchema,
} from './sqliteEngine';
export {
  serializeSqliteDatabase,
  serializeSqliteDatabaseWithMetadata,
} from './binary/writer';
export type {
  AggregateOptions,
  CellValue,
  Changes,
  CollationName,
  ColumnInfo,
  ColumnTypeName,
  DatabaseOptions,
  FunctionOptions,
  NewColumnDraft,
  QueryResult,
  SchemaItem,
  SchemaObjectType,
  SQLFunctionResult,
  SQLQueryBindings,
  TableData,
  TypedArrayLike,
  UpdateHook,
} from './core/types';
export type { MasterRow, SqliteHeader } from './binary/types';
export type {
  OpenPersistentOptions,
  PageWrite,
  SqliteStorageAdapter,
} from './adapters/types';
