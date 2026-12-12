import { describe, expect, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL Phase 4: Constraints, Upserts, RETURNING, Extended DML, Transactions', () => {
  test('Constraints: NOT NULL, UNIQUE, PRIMARY KEY, CHECK, DEFAULT, GENERATED ALWAYS AS', () => {
    const { custom, native, execBoth, assertQueryMatches, close } =
      createDualDb(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        age INTEGER CHECK (age >= 0),
        role TEXT DEFAULT 'member',
        tag TEXT DEFAULT ('u_' || 'x'),
        label TEXT GENERATED ALWAYS AS (email || ':' || role) VIRTUAL
      );
      CREATE TABLE pairs (
        a INTEGER,
        b INTEGER,
        v TEXT,
        PRIMARY KEY (a, b),
        UNIQUE (a, v)
      );
    `);

    try {
      execBoth(`INSERT INTO users (email, age) VALUES ('a@test.com', 25)`);
      execBoth(
        `INSERT INTO users (email, age, role) VALUES ('b@test.com', 30, 'admin')`,
      );
      assertQueryMatches(
        `SELECT id, email, age, role, tag, label FROM users ORDER BY id`,
      );

      // NOT NULL violation
      expect(() =>
        custom.exec(`INSERT INTO users (email, age) VALUES (NULL, 20)`),
      ).toThrow();
      expect(() =>
        native.exec(`INSERT INTO users (email, age) VALUES (NULL, 20)`),
      ).toThrow();

      // UNIQUE violation
      expect(() =>
        custom.exec(`INSERT INTO users (email, age) VALUES ('a@test.com', 22)`),
      ).toThrow();
      expect(() =>
        native.exec(`INSERT INTO users (email, age) VALUES ('a@test.com', 22)`),
      ).toThrow();

      // CHECK violation
      expect(() =>
        custom.exec(`INSERT INTO users (email, age) VALUES ('c@test.com', -1)`),
      ).toThrow();
      expect(() =>
        native.exec(`INSERT INTO users (email, age) VALUES ('c@test.com', -1)`),
      ).toThrow();

      // Composite PK & UNIQUE
      execBoth(`INSERT INTO pairs VALUES (1, 1, 'x'), (1, 2, 'y')`);
      expect(() =>
        custom.exec(`INSERT INTO pairs VALUES (1, 1, 'z')`),
      ).toThrow();
      expect(() =>
        native.exec(`INSERT INTO pairs VALUES (1, 1, 'z')`),
      ).toThrow();
      expect(() =>
        custom.exec(`INSERT INTO pairs VALUES (1, 3, 'x')`),
      ).toThrow();
      expect(() =>
        native.exec(`INSERT INTO pairs VALUES (1, 3, 'x')`),
      ).toThrow();
      assertQueryMatches(`SELECT a, b, v FROM pairs ORDER BY a, b`);
    } finally {
      close();
    }
  });

  test('FOREIGN KEY constraints and PRAGMA foreign_keys', () => {
    const { custom, native, execBoth, assertQueryMatches, close } =
      createDualDb(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE parents (
        id INTEGER PRIMARY KEY,
        name TEXT
      );
      CREATE TABLE children_cascade (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE ON UPDATE CASCADE
      );
      CREATE TABLE children_setnull (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER,
        FOREIGN KEY (parent_id) REFERENCES parents(id) ON DELETE SET NULL ON UPDATE SET NULL
      );
      CREATE TABLE children_restrict (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES parents(id) ON DELETE RESTRICT
      );
    `);

    try {
      assertQueryMatches(`PRAGMA foreign_keys`);
      execBoth(`INSERT INTO parents VALUES (1, 'P1'), (2, 'P2'), (3, 'P3')`);
      execBoth(`INSERT INTO children_cascade VALUES (10, 1), (11, 2)`);
      execBoth(`INSERT INTO children_setnull VALUES (20, 1), (21, 2)`);
      execBoth(`INSERT INTO children_restrict VALUES (30, 3)`);

      // Invalid parent_id rejected
      expect(() =>
        custom.exec(`INSERT INTO children_cascade VALUES (12, 999)`),
      ).toThrow();
      expect(() =>
        native.exec(`INSERT INTO children_cascade VALUES (12, 999)`),
      ).toThrow();

      // RESTRICT rejects delete of referenced parent 3
      expect(() => custom.exec(`DELETE FROM parents WHERE id = 3`)).toThrow();
      expect(() => native.exec(`DELETE FROM parents WHERE id = 3`)).toThrow();

      // ON DELETE CASCADE & ON DELETE SET NULL on parent 1
      execBoth(`DELETE FROM parents WHERE id = 1`);
      assertQueryMatches(
        `SELECT id, parent_id FROM children_cascade ORDER BY id`,
      );
      assertQueryMatches(
        `SELECT id, parent_id FROM children_setnull ORDER BY id`,
      );

      // ON UPDATE CASCADE on parent 2 -> 200
      execBoth(`UPDATE parents SET id = 200 WHERE id = 2`);
      assertQueryMatches(
        `SELECT id, parent_id FROM children_cascade ORDER BY id`,
      );

      // PRAGMA foreign_keys = OFF allows orphan insert
      execBoth(`PRAGMA foreign_keys = OFF`);
      assertQueryMatches(`PRAGMA foreign_keys`);
      execBoth(`INSERT INTO children_cascade VALUES (13, 888)`);
      assertQueryMatches(
        `SELECT id, parent_id FROM children_cascade ORDER BY id`,
      );
    } finally {
      close();
    }
  });

  test('Conflict resolution, REPLACE INTO, ON CONFLICT upsert, and INSERT ... SELECT', () => {
    const { execBoth, assertQueryMatches, close } = createDualDb(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        code TEXT UNIQUE,
        qty INTEGER DEFAULT 0,
        note TEXT
      );
      CREATE TABLE staging (id INTEGER, code TEXT, qty INTEGER);
      INSERT INTO staging VALUES (1, 'A', 10), (2, 'B', 20);
    `);

    try {
      // INSERT ... SELECT
      execBoth(
        `INSERT INTO items (id, code, qty) SELECT id, code, qty FROM staging`,
      );
      assertQueryMatches(`SELECT id, code, qty, note FROM items ORDER BY id`);

      // INSERT OR IGNORE
      execBoth(
        `INSERT OR IGNORE INTO items (id, code, qty) VALUES (1, 'A', 999), (3, 'C', 30)`,
      );
      assertQueryMatches(`SELECT id, code, qty FROM items ORDER BY id`);

      // INSERT OR REPLACE / REPLACE INTO
      execBoth(
        `INSERT OR REPLACE INTO items (id, code, qty, note) VALUES (2, 'B', 25, 'replaced')`,
      );
      execBoth(
        `REPLACE INTO items (id, code, qty, note) VALUES (4, 'D', 40, 'new')`,
      );
      assertQueryMatches(`SELECT id, code, qty, note FROM items ORDER BY id`);

      // ON CONFLICT DO NOTHING
      execBoth(
        `INSERT INTO items (id, code, qty) VALUES (1, 'A', 100) ON CONFLICT (id) DO NOTHING`,
      );
      assertQueryMatches(`SELECT id, code, qty FROM items ORDER BY id`);

      // ON CONFLICT DO UPDATE SET ... excluded.*
      execBoth(`
        INSERT INTO items (id, code, qty, note)
        VALUES (1, 'A', 5, 'added'), (5, 'E', 50, 'fresh')
        ON CONFLICT (id) DO UPDATE SET
          qty = items.qty + excluded.qty,
          note = excluded.note
        WHERE items.qty < 100
      `);
      assertQueryMatches(`SELECT id, code, qty, note FROM items ORDER BY id`);

      // ON CONFLICT on UNIQUE column
      execBoth(`
        INSERT INTO items (id, code, qty)
        VALUES (99, 'B', 10)
        ON CONFLICT (code) DO UPDATE SET qty = items.qty + excluded.qty
      `);
      assertQueryMatches(`SELECT id, code, qty FROM items ORDER BY id`);
    } finally {
      close();
    }
  });

  test('RETURNING clause on INSERT, UPDATE, and DELETE', () => {
    const { assertQueryMatches, close } = createDualDb(`
      CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, done INTEGER DEFAULT 0);
    `);

    try {
      assertQueryMatches(
        `INSERT INTO tasks (id, title) VALUES (1, 'One'), (2, 'Two') RETURNING id, title, done`,
      );
      assertQueryMatches(
        `UPDATE tasks SET done = 1 WHERE id = 1 RETURNING id, title || '!' AS shout, done`,
      );
      assertQueryMatches(`DELETE FROM tasks WHERE id = 2 RETURNING id, title`);
      assertQueryMatches(`SELECT id, title, done FROM tasks ORDER BY id`);
    } finally {
      close();
    }
  });

  test('Extended UPDATE ... FROM and UPDATE/DELETE with ORDER BY / LIMIT', () => {
    const { custom, execBoth, assertQueryMatches, close } = createDualDb(`
      CREATE TABLE inventory (id INTEGER PRIMARY KEY, prod TEXT, stock INTEGER);
      CREATE TABLE restock (prod TEXT, add_qty INTEGER);
      INSERT INTO inventory VALUES (1, 'Apple', 10), (2, 'Banana', 5), (3, 'Cherry', 20);
      INSERT INTO restock VALUES ('Apple', 7), ('Cherry', 3);
    `);

    try {
      execBoth(`
        UPDATE inventory
        SET stock = inventory.stock + r.add_qty
        FROM restock r
        WHERE inventory.prod = r.prod
      `);
      assertQueryMatches(`SELECT id, prod, stock FROM inventory ORDER BY id`);

      // UPDATE / DELETE with ORDER BY ... LIMIT (SQLITE_ENABLE_UPDATE_DELETE_LIMIT)
      custom.exec(
        `UPDATE inventory SET stock = stock + 100 ORDER BY stock ASC LIMIT 1`,
      );
      expect(
        custom.query(`SELECT id, stock FROM inventory ORDER BY id`).values(),
      ).toEqual([
        [1, 17],
        [2, 105],
        [3, 23],
      ]);

      custom.exec(`DELETE FROM inventory ORDER BY id DESC LIMIT 1`);
      expect(
        custom.query(`SELECT id, prod FROM inventory ORDER BY id`).values(),
      ).toEqual([
        [1, 'Apple'],
        [2, 'Banana'],
      ]);
    } finally {
      close();
    }
  });

  test('Transactions: BEGIN, COMMIT, ROLLBACK, SAVEPOINT, RELEASE, ROLLBACK TO', () => {
    const { execBoth, assertQueryMatches, close } = createDualDb(`
      CREATE TABLE acct (id INTEGER PRIMARY KEY, bal INTEGER);
      INSERT INTO acct VALUES (1, 100), (2, 200);
    `);

    try {
      // BEGIN + ROLLBACK
      execBoth(`BEGIN TRANSACTION`);
      execBoth(`UPDATE acct SET bal = 0 WHERE id = 1`);
      execBoth(`ROLLBACK`);
      assertQueryMatches(`SELECT id, bal FROM acct ORDER BY id`);

      // BEGIN + COMMIT
      execBoth(`BEGIN`);
      execBoth(`UPDATE acct SET bal = bal + 50 WHERE id = 1`);
      execBoth(`COMMIT`);
      assertQueryMatches(`SELECT id, bal FROM acct ORDER BY id`);

      // SAVEPOINT + ROLLBACK TO + RELEASE
      execBoth(`BEGIN`);
      execBoth(`UPDATE acct SET bal = bal + 10 WHERE id = 1`);
      execBoth(`SAVEPOINT sp1`);
      execBoth(`UPDATE acct SET bal = 999 WHERE id = 2`);
      execBoth(`SAVEPOINT sp2`);
      execBoth(`DELETE FROM acct WHERE id = 1`);
      execBoth(`ROLLBACK TO SAVEPOINT sp1`);
      execBoth(`RELEASE SAVEPOINT sp1`);
      execBoth(`COMMIT`);
      assertQueryMatches(`SELECT id, bal FROM acct ORDER BY id`);
    } finally {
      close();
    }
  });
});
