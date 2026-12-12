import { Database as BunSqlite } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { Database } from '../src/lib/sqlite/node';

describe('In-memory sorted secondary indexes (parity with bun:sqlite)', () => {
  test('range scans, composite equality+range, Top-K, NULL exclusion, and prepared range plans match bun:sqlite', () => {
    const bunDb = new BunSqlite(':memory:');
    const customDb = new Database(':memory:');

    const setup = `
      CREATE TABLE items (id INTEGER PRIMARY KEY, cat TEXT, score REAL, tag TEXT);
      INSERT INTO items VALUES
        (1, 'alpha', 10.5, 'a'),
        (2, 'beta', 20.0, 'b'),
        (3, 'alpha', 25.5, 'c'),
        (4, 'alpha', NULL, 'd'),
        (5, 'beta', 30.0, 'e'),
        (6, 'alpha', 40.0, 'f'),
        (7, 'gamma', 20.0, 'g'),
        (8, NULL, 15.0, 'h');
      CREATE INDEX idx_items_score ON items(score);
      CREATE INDEX idx_items_cat_score ON items(cat, score);
    `;
    bunDb.exec(setup);
    customDb.exec(setup);

    const queries = [
      'SELECT id, score FROM items WHERE score BETWEEN 15 AND 30 ORDER BY id',
      'SELECT id, score FROM items WHERE score < 25 ORDER BY id',
      'SELECT id, score FROM items WHERE score <= 20 ORDER BY id',
      'SELECT id, score FROM items WHERE score > 20 ORDER BY id',
      "SELECT id, score FROM items WHERE cat = 'alpha' AND score BETWEEN 10 AND 30 ORDER BY id",
      "SELECT id, score FROM items WHERE cat = 'missing' AND score BETWEEN 10 AND 30",
      'SELECT COUNT(*), ROUND(SUM(score), 2) FROM items WHERE score BETWEEN 10 AND 35',
      'SELECT id, score FROM items WHERE score >= 15 ORDER BY score ASC LIMIT 3',
      'SELECT id, score FROM items WHERE score >= 15 ORDER BY score DESC LIMIT 3 OFFSET 1',
    ];

    for (const sql of queries) {
      expect(customDb.query(sql).values()).toEqual(bunDb.query(sql).values());
    }

    // Prepared range statement parity across values(), all(), get()
    const bStmt = bunDb.prepare(
      'SELECT id, score FROM items WHERE score BETWEEN ? AND ? ORDER BY score ASC',
    );
    const cStmt = customDb.prepare(
      'SELECT id, score FROM items WHERE score BETWEEN ? AND ? ORDER BY score ASC',
    );
    expect(cStmt.values(10, 25.5)).toEqual(bStmt.values(10, 25.5));
    expect(cStmt.all(15, 40)).toEqual(bStmt.all(15, 40));
    expect(cStmt.get(20, 30)).toEqual(bStmt.get(20, 30));
    expect(cStmt.values(null, 30)).toEqual(bStmt.values(null, 30));

    // Invalidation on INSERT, UPDATE, DELETE, and ROLLBACK
    const mutate = (sql: string) => {
      bunDb.exec(sql);
      customDb.exec(sql);
    };
    mutate("INSERT INTO items VALUES (9, 'alpha', 22.0, 'i')");
    expect(cStmt.values(15, 26)).toEqual(bStmt.values(15, 26));

    mutate('UPDATE items SET score = 100.0 WHERE id = 3');
    expect(cStmt.values(15, 26)).toEqual(bStmt.values(15, 26));

    mutate('BEGIN');
    mutate('DELETE FROM items WHERE score >= 20');
    expect(cStmt.values(10, 100)).toEqual(bStmt.values(10, 100));
    mutate('ROLLBACK');
    expect(cStmt.values(10, 100)).toEqual(bStmt.values(10, 100));

    mutate('DROP INDEX idx_items_score');
    expect(cStmt.values(10, 30)).toEqual(bStmt.values(10, 30));

    bunDb.close();
    customDb.close();
  });
});
