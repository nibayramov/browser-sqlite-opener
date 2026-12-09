import { describe, expect, test } from 'bun:test';
import { CustomSqliteDatabase } from '../src/lib/sqlite/engine/database';

describe('SQL error handling and edge cases', () => {
  function makeDb(): CustomSqliteDatabase {
    const db = CustomSqliteDatabase.createEmpty();
    db.exec(`
      CREATE TABLE t1 (id INTEGER PRIMARY KEY, name TEXT NOT NULL, val INTEGER);
      CREATE TABLE t2 (id INTEGER PRIMARY KEY, name TEXT, ref_id INTEGER);
      INSERT INTO t1 (name, val) VALUES ('a', 10), ('b', 20);
      INSERT INTO t2 (name, ref_id) VALUES ('x', 1);
    `);
    return db;
  }

  test('throws on syntax errors', () => {
    const db = makeDb();
    expect(() => db.exec('SELECT * FROM;')).toThrow();
    expect(() => db.exec('INSERT INTO t1 VALUES (1, 2, 3')).toThrow();
    expect(() => db.exec('UPDATE t1 SET;')).toThrow();
    expect(() => db.exec('CREATE TABLE ();')).toThrow();
  });

  test('throws on unknown tables, views, and functions', () => {
    const db = makeDb();
    expect(() => db.exec('SELECT * FROM nonexistent_table;')).toThrow();
    expect(() => db.exec('SELECT UNKNOWN_FUNC(1) FROM t1;')).toThrow();
    expect(() => db.exec('DROP TABLE nonexistent_table;')).toThrow();
    expect(() => db.exec('DROP VIEW nonexistent_view;')).toThrow();
  });

  test('throws on unsupported PRAGMA', () => {
    const db = makeDb();
    expect(() => db.exec('PRAGMA unknown_pragma;')).toThrow();
  });

  test('handles empty, whitespace, and comment-only SQL cleanly', () => {
    const db = makeDb();
    expect(db.exec('')).toEqual([]);
    expect(db.exec('   \n\t  ')).toEqual([]);
    expect(db.exec('-- just a comment\n/* block comment */')).toEqual([]);
  });

  test('handles SQL comments inside multi-statement batches', () => {
    const db = makeDb();
    const results = db.exec(`
      -- first query
      SELECT COUNT(*) AS c FROM t1;
      /* second
         query */
      SELECT name FROM t1 WHERE id = 1;
    `);
    expect(results.length).toBe(2);
    expect(results[0].values).toEqual([[2]]);
    expect(results[1].values).toEqual([['a']]);
  });

  test('throws on creating duplicate table or view without IF NOT EXISTS', () => {
    const db = makeDb();
    expect(() => db.exec('CREATE TABLE t1 (id INTEGER);')).toThrow();
    db.exec('CREATE VIEW v1 AS SELECT id FROM t1;');
    expect(() => db.exec('CREATE VIEW v1 AS SELECT id FROM t1;')).toThrow();
  });

  test('handles division by zero as NULL like SQLite', () => {
    const db = makeDb();
    const [res] = db.exec('SELECT 10 / 0, 10 % 0;');
    expect(res.values).toEqual([[null, null]]);
  });
});
