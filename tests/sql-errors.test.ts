import { describe, expect, test } from 'bun:test';
import { Database } from '../src/lib/sqlite/node';

describe('SQL error handling and edge cases', () => {
  function makeDb(): Database {
    const db = new Database(':memory:');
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
    db.close();
  });

  test('throws on unknown tables, views, and functions', () => {
    const db = makeDb();
    expect(() => db.exec('SELECT * FROM nonexistent_table;')).toThrow();
    expect(() => db.exec('SELECT UNKNOWN_FUNC(1) FROM t1;')).toThrow();
    expect(() => db.exec('DROP TABLE nonexistent_table;')).toThrow();
    expect(() => db.exec('DROP VIEW nonexistent_view;')).toThrow();
    db.close();
  });

  test('throws on unsupported PRAGMA', () => {
    const db = makeDb();
    expect(() => db.exec('PRAGMA unknown_pragma;')).toThrow();
    db.close();
  });

  test('handles empty, whitespace, and comment-only SQL cleanly', () => {
    const db = makeDb();
    expect(db.exec('').changes).toBe(0);
    expect(db.exec('   \n\t  ').changes).toBe(0);
    expect(db.exec('-- just a comment\n/* block comment */').changes).toBe(0);
    db.close();
  });

  test('handles SQL comments inside multi-statement batches', () => {
    const db = makeDb();
    db.exec(`
      -- first insert
      INSERT INTO t1 (name, val) VALUES ('c', 30);
      /* second
         insert */
      INSERT INTO t1 (name, val) VALUES ('d', 40);
    `);
    expect(
      db.query('-- count rows\nSELECT COUNT(*) AS c FROM t1;').values(),
    ).toEqual([[4]]);
    expect(
      db.query('/* first row */\nSELECT name FROM t1 WHERE id = 1;').values(),
    ).toEqual([['a']]);
    db.close();
  });

  test('throws on creating duplicate table or view without IF NOT EXISTS', () => {
    const db = makeDb();
    expect(() => db.exec('CREATE TABLE t1 (id INTEGER);')).toThrow();
    db.exec('CREATE VIEW v1 AS SELECT id FROM t1;');
    expect(() => db.exec('CREATE VIEW v1 AS SELECT id FROM t1;')).toThrow();
    db.close();
  });

  test('handles division by zero as NULL like SQLite', () => {
    const db = makeDb();
    expect(db.query('SELECT 10 / 0, 10 % 0;').values()).toEqual([[null, null]]);
    db.close();
  });
});
