import type { CellValue, SchemaObjectType } from '../core/types';

export interface SqliteHeader {
  pageSize: number;
  writeVersion: number;
  readVersion: number;
  reservedSpace: number;
  usablePageSize: number;
  fileChangeCounter: number;
  databaseSizePages: number;
  schemaCookie: number;
  schemaFormat: number;
  textEncoding: 'UTF-8' | 'UTF-16le' | 'UTF-16be';
  userVersion: number;
  applicationId: number;
  sqliteVersionNumber: number;
}

export interface MasterRow {
  type: SchemaObjectType;
  name: string;
  tbl_name: string;
  rootpage: number;
  sql: string | null;
}

export interface BTreeRow {
  rowid: number;
  values: CellValue[];
}
