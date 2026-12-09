import type { CellValue, QueryResult } from '../core/types';
import { bindSqlParams } from '../sql/params';
import { SqlParser } from '../sql/parser';
import { tokenize } from '../sql/tokenizer';

export interface StatementDatabase {
  exec(sql: string): QueryResult[];
  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number };
}

export class CustomSqliteStatement {
  private db: StatementDatabase;
  private sql: string;
  private finalized = false;

  constructor(db: StatementDatabase, sql: string) {
    this.db = db;
    this.sql = sql;
  }

  private assertNotFinalized(): void {
    if (this.finalized) {
      throw new Error('Statement has been finalized.');
    }
  }

  get columnNames(): string[] {
    this.assertNotFinalized();
    // Execute with NULL bindings or inspect schema via SELECT ... LIMIT 0
    const bound = bindSqlParams(this.sql, [{}]);
    const tokens = tokenize(bound);
    const stmt = new SqlParser(tokens, bound).parseSingle();
    if (!stmt || stmt.kind !== 'select') return [];
    const res = this.db.exec(bound);
    return res[0]?.columns ?? [];
  }

  all(...params: unknown[]): Record<string, CellValue>[] {
    this.assertNotFinalized();
    const bound = params.length > 0 ? bindSqlParams(this.sql, params) : this.sql;
    const [res] = this.db.exec(bound);
    if (!res) return [];
    return res.values.map((row) => {
      const obj: Record<string, CellValue> = {};
      res.columns.forEach((col, i) => {
        obj[col] = row[i];
      });
      return obj;
    });
  }

  get(...params: unknown[]): Record<string, CellValue> | null {
    const rows = this.all(...params);
    return rows.length > 0 ? rows[0] : null;
  }

  values(...params: unknown[]): CellValue[][] {
    this.assertNotFinalized();
    const bound = params.length > 0 ? bindSqlParams(this.sql, params) : this.sql;
    const [res] = this.db.exec(bound);
    return res ? res.values : [];
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    this.assertNotFinalized();
    return this.db.run(this.sql, ...params);
  }

  finalize(): void {
    this.finalized = true;
  }
}
