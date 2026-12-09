export { Database, default, registerSyncFileHooks, type SyncFileHooks } from './bun/database';
export { Statement } from './bun/statement';
export { SQLiteError } from './bun/error';
export { constants } from './bun/constants';
export type {
  AggregateOptions,
  Changes,
  ColumnTypeName,
  DatabaseOptions,
  FunctionOptions,
  SQLFunctionResult,
  SQLQueryBindings,
  TypedArrayLike,
  UpdateHook,
} from './bun/types';

export { CustomSqliteDatabase, CustomSqliteDatabase as SqliteDatabase } from './engine/database';
export { CustomSqliteStatement } from './engine/statement';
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
  CellValue,
  CollationName,
  ColumnInfo,
  NewColumnDraft,
  QueryResult,
  SchemaItem,
  SchemaObjectType,
  TableData,
} from './core/types';
export type { MasterRow, SqliteHeader } from './binary/types';
export type {
  OpenPersistentOptions,
  PageWrite,
  SqliteStorageAdapter,
} from './adapters/types';
