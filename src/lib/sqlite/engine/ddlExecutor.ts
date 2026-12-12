import type { MasterRow } from '../binary/types';
import type { ColumnInfo, NewColumnDraft, QueryResult } from '../core/types';
import { compareValues } from '../core/values';
import { parseDefaultLiteral } from '../eval/expressions';
import { parseCreateTableColumns } from '../schema/ddlParser';
import { formatColumnDefSql, quoteIdent } from '../schema/sqlFormat';
import type {
  CreateIndexStatement,
  CreateTableStatement,
  CreateTriggerStatement,
  CreateViewStatement,
  DropIndexStatement,
  DropTableStatement,
  DropTriggerStatement,
  DropViewStatement,
} from '../sql/ast';
import { SqlParser } from '../sql/parser';
import { tokenize } from '../sql/tokenizer';
import type { EngineContext } from './types';

export function registerCreatedTable(
  ctx: EngineContext,
  name: string,
  sql: string,
): void {
  const key = name.toLowerCase();
  const cols = parseCreateTableColumns(sql);
  if (cols.length === 0) {
    throw new Error('Could not parse any columns from CREATE TABLE statement.');
  }

  ctx.masterRows.push({
    type: 'table',
    name,
    tbl_name: name,
    rootpage: 0,
    sql,
  });
  ctx.columnsCache.set(key, cols);
  ctx.tableCache.set(key, {
    columns: cols.map((c) => c.name),
    rows: [],
  });
  ctx.markTableDirty(name);
}

export function createTable(
  ctx: EngineContext,
  name: string,
  drafts: NewColumnDraft[],
): void {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Table name cannot be empty.');
  if (drafts.length === 0)
    throw new Error('A table must have at least one column.');

  const key = trimmed.toLowerCase();
  if (ctx.masterRows.some((r) => r.name.toLowerCase() === key)) {
    throw new Error(`A table or object named "${trimmed}" already exists.`);
  }

  const colDefs = drafts.map(formatColumnDefSql).join(',\n  ');
  const sql = `CREATE TABLE ${quoteIdent(trimmed)} (\n  ${colDefs}\n)`;
  registerCreatedTable(ctx, trimmed, sql);
}

export function addColumnFromSql(
  ctx: EngineContext,
  tableName: string,
  colDefSql: string,
): void {
  const { master, data, cols } = ctx.ensureMutableTable(tableName);
  const parsed = parseCreateTableColumns(`CREATE TABLE __tmp (${colDefSql})`);
  if (parsed.length === 0) {
    throw new Error(`Invalid column definition: "${colDefSql}"`);
  }
  const newCol = parsed[0];
  if (cols.some((c) => c.name.toLowerCase() === newCol.name.toLowerCase())) {
    throw new Error(
      `Column "${newCol.name}" already exists on "${master.name}".`,
    );
  }

  newCol.cid = cols.length;
  const defaultVal = parseDefaultLiteral(newCol.dflt_value);

  if (master.sql) {
    const closeIdx = master.sql.lastIndexOf(')');
    if (closeIdx !== -1) {
      master.sql =
        master.sql.slice(0, closeIdx).trimEnd() + `,\n  ${colDefSql}\n)`;
    }
  }

  cols.push(newCol);
  data.columns.push(newCol.name);
  data.rows = data.rows.map((row) => {
    const next = row.slice();
    next.push(defaultVal);
    return next;
  });

  ctx.markTableDirty(master.name);
}

export function dropTable(ctx: EngineContext, tableName: string): void {
  const key = tableName.toLowerCase();
  const idx = ctx.masterRows.findIndex(
    (r) => r.type === 'table' && r.name.toLowerCase() === key,
  );
  if (idx === -1) {
    throw new Error(`No such table: "${tableName}"`);
  }
  ctx.masterRows.splice(idx, 1);
  ctx.masterRows = ctx.masterRows.filter(
    (r) => !(r.type === 'index' && r.tbl_name.toLowerCase() === key),
  );
  ctx.tableCache.delete(key);
  ctx.pkIndexCache.delete(key);
  ctx.dirtyTables.delete(key);
  ctx.tablePageLayouts.delete(key);
  ctx.schemaVersion++;
  ctx.columnsCache.delete(key);
  ctx.markSchemaDirty();
}

export function validateSelectSql(selectSql: string): string {
  const cleaned = selectSql.trim().replace(/;+\s*$/, '');
  if (!cleaned) {
    throw new Error('View SQL query cannot be empty.');
  }
  const tokens = tokenize(cleaned);
  const parser = new SqlParser(tokens, cleaned);
  const stmt = parser.parseSingle();
  if (stmt?.kind !== 'select') {
    throw new Error('A view definition must be a valid SELECT statement.');
  }
  return cleaned;
}

export function createView(
  ctx: EngineContext,
  name: string,
  selectSql: string,
): void {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('View name cannot be empty.');
  const key = trimmed.toLowerCase();
  if (ctx.masterRows.some((r) => r.name.toLowerCase() === key)) {
    throw new Error(`A table or view named "${trimmed}" already exists.`);
  }
  const cleanSelect = validateSelectSql(selectSql);
  const sql = `CREATE VIEW ${quoteIdent(trimmed)} AS\n${cleanSelect}`;
  ctx.masterRows.push({
    type: 'view',
    name: trimmed,
    tbl_name: trimmed,
    rootpage: 0,
    sql,
  });
  ctx.columnsCache.delete(key);
  ctx.markSchemaDirty();
}

export function updateView(
  ctx: EngineContext,
  oldName: string,
  newName: string,
  selectSql: string,
): void {
  const oldKey = oldName.toLowerCase();
  const master = ctx.masterRows.find(
    (r) => r.type === 'view' && r.name.toLowerCase() === oldKey,
  );
  if (!master) {
    throw new Error(`No such view: "${oldName}"`);
  }
  const trimmedNew = newName.trim();
  if (!trimmedNew) throw new Error('View name cannot be empty.');
  const newKey = trimmedNew.toLowerCase();
  if (
    newKey !== oldKey &&
    ctx.masterRows.some((r) => r.name.toLowerCase() === newKey)
  ) {
    throw new Error(`A table or view named "${trimmedNew}" already exists.`);
  }
  const cleanSelect = validateSelectSql(selectSql);
  master.name = trimmedNew;
  master.tbl_name = trimmedNew;
  master.sql = `CREATE VIEW ${quoteIdent(trimmedNew)} AS\n${cleanSelect}`;
  ctx.columnsCache.delete(oldKey);
  ctx.columnsCache.delete(newKey);
  ctx.markSchemaDirty();
}

export function dropView(ctx: EngineContext, viewName: string): void {
  const key = viewName.toLowerCase();
  const idx = ctx.masterRows.findIndex(
    (r) => r.type === 'view' && r.name.toLowerCase() === key,
  );
  if (idx === -1) {
    throw new Error(`No such view: "${viewName}"`);
  }
  ctx.masterRows.splice(idx, 1);
  ctx.columnsCache.delete(key);
  ctx.markSchemaDirty();
}

export function rebuildTableSql(master: MasterRow, cols: ColumnInfo[]): void {
  const colDefs = cols.map((c) => {
    const parts: string[] = [quoteIdent(c.name), c.type || 'TEXT'];
    if (c.pk) parts.push('PRIMARY KEY');
    if (c.autoincrement) parts.push('AUTOINCREMENT');
    if (c.notnull && !c.pk) parts.push('NOT NULL');
    if (c.dflt_value !== null) parts.push(`DEFAULT ${c.dflt_value}`);
    if (c.collation) parts.push(`COLLATE ${c.collation}`);
    if (c.generatedExpr !== undefined) {
      parts.push(
        `GENERATED ALWAYS AS (${c.generatedExpr}) ${c.generatedStored ? 'STORED' : 'VIRTUAL'}`,
      );
    }
    return parts.join(' ');
  });
  master.sql = `CREATE TABLE ${quoteIdent(master.name)} (\n  ${colDefs.join(',\n  ')}\n)`;
}

export function renameTable(
  ctx: EngineContext,
  oldName: string,
  newName: string,
): void {
  const oldKey = oldName.toLowerCase();
  const newKey = newName.toLowerCase();
  if (ctx.masterRows.some((r) => r.name.toLowerCase() === newKey)) {
    throw new Error(`Table or object "${newName}" already exists.`);
  }
  const master = ctx.masterRows.find(
    (r) => r.type === 'table' && r.name.toLowerCase() === oldKey,
  );
  if (!master) throw new Error(`No such table: "${oldName}"`);
  const { data, cols } = ctx.ensureMutableTable(master.name);

  master.name = newName;
  master.tbl_name = newName;
  if (master.sql) {
    master.sql = master.sql.replace(
      /^(\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)/i,
      `$1${quoteIdent(newName)}`,
    );
  }
  for (const r of ctx.masterRows) {
    if (
      (r.type === 'index' || r.type === 'trigger') &&
      r.tbl_name.toLowerCase() === oldKey
    ) {
      r.tbl_name = newName;
    }
  }
  ctx.tableCache.delete(oldKey);
  ctx.tableCache.set(newKey, data);
  ctx.columnsCache.delete(oldKey);
  ctx.columnsCache.set(newKey, cols);
  ctx.constraintsCache.delete(oldKey);
  ctx.pkIndexCache.delete(oldKey);
  ctx.pkIndexCache.delete(newKey);
  ctx.dirtyTables.delete(oldKey);
  ctx.tablePageLayouts.delete(oldKey);
  ctx.schemaVersion++;
  ctx.markTableDirty(newName);
  ctx.markSchemaDirty();
}

export function renameColumn(
  ctx: EngineContext,
  tableName: string,
  oldCol: string,
  newCol: string,
): void {
  const { master, data, cols } = ctx.ensureMutableTable(tableName);
  const colIdx = cols.findIndex(
    (c) => c.name.toLowerCase() === oldCol.toLowerCase(),
  );
  if (colIdx === -1)
    throw new Error(`No such column "${oldCol}" in table "${master.name}".`);
  if (cols.some((c) => c.name.toLowerCase() === newCol.toLowerCase())) {
    throw new Error(
      `Column "${newCol}" already exists in table "${master.name}".`,
    );
  }
  cols[colIdx].name = newCol;
  data.columns[colIdx] = newCol;
  rebuildTableSql(master, cols);
  ctx.constraintsCache.delete(master.name.toLowerCase());
  ctx.pkIndexCache.delete(master.name.toLowerCase());
  ctx.schemaVersion++;
  ctx.markTableDirty(master.name);
}

export function dropColumn(
  ctx: EngineContext,
  tableName: string,
  colName: string,
): void {
  const { master, data, cols } = ctx.ensureMutableTable(tableName);
  const colIdx = cols.findIndex(
    (c) => c.name.toLowerCase() === colName.toLowerCase(),
  );
  if (colIdx === -1)
    throw new Error(`No such column "${colName}" in table "${master.name}".`);
  if (cols.length <= 1)
    throw new Error(`Cannot drop the only column of table "${master.name}".`);
  cols.splice(colIdx, 1);
  cols.forEach((c, i) => {
    c.cid = i;
  });
  data.columns.splice(colIdx, 1);
  data.rows = data.rows.map((row) => {
    const next = row.slice();
    next.splice(colIdx, 1);
    return next;
  });
  rebuildTableSql(master, cols);
  ctx.constraintsCache.delete(master.name.toLowerCase());
  ctx.pkIndexCache.delete(master.name.toLowerCase());
  ctx.schemaVersion++;
  ctx.markTableDirty(master.name);
}

export function executeCreateTable(
  ctx: EngineContext,
  stmt: CreateTableStatement,
  start: number,
): QueryResult {
  const exists = ctx.masterRows.some(
    (r) => r.name.toLowerCase() === stmt.table.toLowerCase(),
  );
  if (exists) {
    if (!stmt.ifNotExists) {
      throw new Error(`Table "${stmt.table}" already exists.`);
    }
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  registerCreatedTable(ctx, stmt.table, stmt.rawSql);
  return {
    columns: [],
    values: [],
    executionTimeMs: performance.now() - start,
    rowsAffected: 0,
  };
}

export function executeDropTable(
  ctx: EngineContext,
  stmt: DropTableStatement,
  start: number,
): QueryResult {
  const exists = ctx.masterRows.some(
    (r) =>
      r.type === 'table' && r.name.toLowerCase() === stmt.table.toLowerCase(),
  );
  if (!exists) {
    if (!stmt.ifExists) {
      throw new Error(`No such table: "${stmt.table}"`);
    }
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  dropTable(ctx, stmt.table);
  return {
    columns: [],
    values: [],
    executionTimeMs: performance.now() - start,
    rowsAffected: 0,
  };
}

export function executeCreateView(
  ctx: EngineContext,
  stmt: CreateViewStatement,
  start: number,
): QueryResult {
  const exists = ctx.masterRows.some(
    (r) => r.name.toLowerCase() === stmt.view.toLowerCase(),
  );
  if (exists) {
    if (!stmt.ifNotExists) {
      throw new Error(`View or object "${stmt.view}" already exists.`);
    }
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  ctx.masterRows.push({
    type: 'view',
    name: stmt.view,
    tbl_name: stmt.view,
    rootpage: 0,
    sql: stmt.rawSql,
  });
  ctx.columnsCache.delete(stmt.view.toLowerCase());
  ctx.markSchemaDirty();
  return {
    columns: [],
    values: [],
    executionTimeMs: performance.now() - start,
    rowsAffected: 0,
  };
}

export function executeDropView(
  ctx: EngineContext,
  stmt: DropViewStatement,
  start: number,
): QueryResult {
  const exists = ctx.masterRows.some(
    (r) =>
      r.type === 'view' && r.name.toLowerCase() === stmt.view.toLowerCase(),
  );
  if (!exists) {
    if (!stmt.ifExists) {
      throw new Error(`No such view: "${stmt.view}"`);
    }
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  dropView(ctx, stmt.view);
  return {
    columns: [],
    values: [],
    executionTimeMs: performance.now() - start,
    rowsAffected: 0,
  };
}

export function executeCreateIndex(
  ctx: EngineContext,
  stmt: CreateIndexStatement,
): void {
  const exists = ctx.masterRows.some(
    (r) =>
      r.type === 'index' && r.name.toLowerCase() === stmt.name.toLowerCase(),
  );
  if (exists) {
    if (!stmt.ifNotExists)
      throw new Error(`Index "${stmt.name}" already exists.`);
    return;
  }
  const tblMaster = ctx.masterRows.find(
    (r) =>
      r.type === 'table' && r.name.toLowerCase() === stmt.table.toLowerCase(),
  );
  if (!tblMaster) throw new Error(`No such table: "${stmt.table}"`);

  if (stmt.unique) {
    const { data, cols } = ctx.ensureMutableTable(tblMaster.name);
    const colIdxs = stmt.columns.map((c) =>
      cols.findIndex((col) => col.name.toLowerCase() === c.toLowerCase()),
    );
    if (colIdxs.some((i) => i < 0))
      throw new Error(`Invalid index column on "${tblMaster.name}".`);
    for (let i = 0; i < data.rows.length; i++) {
      for (let j = i + 1; j < data.rows.length; j++) {
        let allNullFree = true;
        let allEq = true;
        for (const ci of colIdxs) {
          const a = data.rows[i][ci];
          const b = data.rows[j][ci];
          if (a === null || b === null) {
            allNullFree = false;
            break;
          }
          if (compareValues(a, b, cols[ci].collation ?? 'BINARY') !== 0) {
            allEq = false;
            break;
          }
        }
        if (allNullFree && allEq) {
          throw new Error(
            `UNIQUE constraint failed: ${tblMaster.name}.${stmt.columns.join(', ')}`,
          );
        }
      }
    }
  }

  ctx.masterRows.push({
    type: 'index',
    name: stmt.name,
    tbl_name: tblMaster.name,
    rootpage: 0,
    sql: stmt.rawSql,
  });
  ctx.tableIndexMap = null;
  ctx.markSchemaDirty();
}

export function executeDropIndex(
  ctx: EngineContext,
  stmt: DropIndexStatement,
): void {
  const idx = ctx.masterRows.findIndex(
    (r) =>
      r.type === 'index' && r.name.toLowerCase() === stmt.name.toLowerCase(),
  );
  if (idx === -1) {
    if (!stmt.ifExists) throw new Error(`No such index: "${stmt.name}"`);
    return;
  }
  ctx.masterRows.splice(idx, 1);
  ctx.tableIndexMap = null;
  ctx.markSchemaDirty();
}

export function executeCreateTrigger(
  ctx: EngineContext,
  stmt: CreateTriggerStatement,
): void {
  const exists = ctx.masterRows.some(
    (r) =>
      r.type === 'trigger' && r.name.toLowerCase() === stmt.name.toLowerCase(),
  );
  if (exists) {
    if (!stmt.ifNotExists)
      throw new Error(`Trigger "${stmt.name}" already exists.`);
    return;
  }
  const tblMaster = ctx.masterRows.find(
    (r) =>
      r.type === 'table' && r.name.toLowerCase() === stmt.table.toLowerCase(),
  );
  if (!tblMaster) throw new Error(`No such table: "${stmt.table}"`);

  ctx.masterRows.push({
    type: 'trigger',
    name: stmt.name,
    tbl_name: tblMaster.name,
    rootpage: 0,
    sql: stmt.rawSql,
  });
  ctx.markSchemaDirty();
}

export function executeDropTrigger(
  ctx: EngineContext,
  stmt: DropTriggerStatement,
): void {
  const idx = ctx.masterRows.findIndex(
    (r) =>
      r.type === 'trigger' && r.name.toLowerCase() === stmt.name.toLowerCase(),
  );
  if (idx === -1) {
    if (!stmt.ifExists) throw new Error(`No such trigger: "${stmt.name}"`);
    return;
  }
  ctx.masterRows.splice(idx, 1);
  ctx.markSchemaDirty();
}
