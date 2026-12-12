import { afterAll, describe, expect, test } from 'bun:test';
import { createDualDb, verifyRoundTripIntegrity } from './helpers';

describe('SQL DML, DDL, Views, and PRAGMAs', () => {
  const dual = createDualDb();

  afterAll(() => {
    dual.close();
  });

  test('CREATE TABLE, IF NOT EXISTS, ALTER TABLE ADD COLUMN, and DROP TABLE', () => {
    dual.execBoth(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        owner TEXT NOT NULL,
        balance REAL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY);
      ALTER TABLE accounts ADD COLUMN active INTEGER DEFAULT 1;
    `);

    dual.execBoth(`
      INSERT INTO accounts (owner, balance) VALUES ('Alice', 100.5), ('Bob', 250);
    `);
    dual.assertQueryMatches(
      `SELECT id, owner, balance, active FROM accounts ORDER BY id;`,
    );

    dual.execBoth(`
      CREATE TABLE temp_drop (x INTEGER);
      INSERT INTO temp_drop VALUES (1), (2);
      DROP TABLE temp_drop;
      DROP TABLE IF EXISTS temp_drop;
    `);
    const tables = dual.custom
      .query("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    expect(tables.some((s) => s.name === 'temp_drop')).toBe(false);
  });

  test('INSERT positional, column-listed, multi-row, and auto-increment PK', () => {
    dual.execBoth(`
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY,
        level TEXT,
        msg TEXT
      );
      INSERT INTO logs VALUES (10, 'INFO', 'boot');
      INSERT INTO logs (level, msg) VALUES ('WARN', 'slow'), ('ERROR', 'crash');
    `);
    dual.assertQueryMatches(`SELECT id, level, msg FROM logs ORDER BY id;`);
  });

  test('UPDATE with WHERE, multi-column SET, and full-table UPDATE', () => {
    dual.execBoth(`
      UPDATE logs SET level = 'CRITICAL', msg = msg || '!' WHERE id = 12;
    `);
    dual.assertQueryMatches(`SELECT id, level, msg FROM logs ORDER BY id;`);

    dual.execBoth(`
      UPDATE logs SET level = LOWER(level);
    `);
    dual.assertQueryMatches(`SELECT id, level, msg FROM logs ORDER BY id;`);
  });

  test('DELETE with WHERE and full-table DELETE', () => {
    dual.execBoth(`DELETE FROM logs WHERE id = 11;`);
    dual.assertQueryMatches(`SELECT id, level, msg FROM logs ORDER BY id;`);

    dual.execBoth(`DELETE FROM logs;`);
    dual.assertQueryMatches(`SELECT COUNT(*) FROM logs;`);
  });

  test('CREATE VIEW, DROP VIEW, and querying views', () => {
    dual.execBoth(`
      CREATE VIEW v_rich_accounts AS
      SELECT id, owner, balance
      FROM accounts
      WHERE balance > 150;
    `);
    dual.assertQueryMatches(`SELECT * FROM v_rich_accounts ORDER BY id;`);

    dual.execBoth(`
      DROP VIEW v_rich_accounts;
      DROP VIEW IF EXISTS v_rich_accounts;
    `);
    const views = dual.custom
      .query("SELECT name FROM sqlite_master WHERE type = 'view'")
      .all() as { name: string }[];
    expect(views.some((s) => s.name === 'v_rich_accounts')).toBe(false);
  });

  test('PRAGMA table_info, table_list, and header', () => {
    const infoStmt = dual.custom.query(`PRAGMA table_info(accounts);`);
    expect(infoStmt.columnNames).toEqual([
      'cid',
      'name',
      'type',
      'notnull',
      'dflt_value',
      'pk',
    ]);
    expect(infoStmt.values().map((r) => r[1])).toEqual([
      'id',
      'owner',
      'balance',
      'active',
    ]);

    const listStmt = dual.custom.query(`PRAGMA table_list;`);
    expect(listStmt.columnNames).toEqual(['schema', 'name', 'type', 'ncol']);
    expect(listStmt.values().some((r) => r[1] === 'accounts')).toBe(true);

    const hdrStmt = dual.custom.query(`PRAGMA header;`);
    expect(hdrStmt.columnNames).toEqual(['property', 'value']);
    expect(hdrStmt.values().length).toBeGreaterThan(5);
  });

  test('exports valid SQLite binary readable by native bun:sqlite after DDL/DML', () => {
    const nativeRt = verifyRoundTripIntegrity(dual.custom);
    const rows = nativeRt
      .query('SELECT id, owner, balance, active FROM accounts ORDER BY id')
      .all();
    expect(rows).toEqual([
      { id: 1, owner: 'Alice', balance: 100.5, active: 1 },
      { id: 2, owner: 'Bob', balance: 250, active: 1 },
    ]);
    nativeRt.close();
  });
});
