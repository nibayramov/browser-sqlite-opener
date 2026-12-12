import type {
  CellValue,
  ColumnInfo,
  Database,
  NewColumnDraft,
  QueryResult,
  SQLQueryBindings,
} from '../lib/sqlite';
import { splitSqlStatements } from '../lib/sqlSplit';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function formatColumnDef(col: NewColumnDraft): string {
  const parts = [quoteIdent(col.name.trim()), col.type || 'TEXT'];
  if (col.pk) parts.push('PRIMARY KEY');
  if (col.notnull) parts.push('NOT NULL');
  if (col.dflt_value && col.dflt_value.trim() !== '') {
    parts.push(`DEFAULT ${col.dflt_value.trim()}`);
  }
  return parts.join(' ');
}

export function buildRowWhereClause(
  columns: ColumnInfo[],
  row: CellValue[],
): { whereSql: string; params: SQLQueryBindings[]; needsLimit: boolean } {
  const pkCols = columns
    .map((col, idx) => ({ col, idx }))
    .filter(({ col }) => col.pk);

  if (pkCols.length > 0) {
    const clauses: string[] = [];
    const params: SQLQueryBindings[] = [];
    for (const { col, idx } of pkCols) {
      clauses.push(`${quoteIdent(col.name)} IS ?`);
      params.push((row[idx] ?? null) as SQLQueryBindings);
    }
    return { whereSql: clauses.join(' AND '), params, needsLimit: false };
  }

  const clauses: string[] = [];
  const params: SQLQueryBindings[] = [];
  for (let i = 0; i < columns.length; i++) {
    clauses.push(`${quoteIdent(columns[i].name)} IS ?`);
    params.push((row[i] ?? null) as SQLQueryBindings);
  }
  return { whereSql: clauses.join(' AND '), params, needsLimit: true };
}

export function extractSelectFromViewSql(fullSql?: string | null): string {
  if (!fullSql) return '';
  const match = fullSql.match(/\bAS\s+([\s\S]+)$/i);
  return (match ? match[1] : fullSql).trim().replace(/;+\s*$/, '');
}

export function executeSqlStatements(
  db: Database,
  sql: string,
): { results: QueryResult[]; mutated: boolean } {
  const statements = splitSqlStatements(sql);
  const results: QueryResult[] = [];
  let mutated = false;

  for (const part of statements) {
    const start = performance.now();
    const stmt = db.prepare(part);
    try {
      if (!stmt.readonly) {
        mutated = true;
      }
      if (stmt.reader) {
        const values = stmt.values() as CellValue[][];
        const columns = stmt.columnNames;
        results.push({
          columns,
          values,
          executionTimeMs: performance.now() - start,
        });
      } else {
        const changes = stmt.run();
        results.push({
          columns: [],
          values: [],
          rowsAffected: changes.changes,
          executionTimeMs: performance.now() - start,
        });
      }
    } finally {
      stmt.finalize();
    }
  }

  return { results, mutated };
}
