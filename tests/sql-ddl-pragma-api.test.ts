import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { parseIndexDetails } from '../src/lib/sqlite/schema/ddlParser';
import { createDualDb } from './helpers';

describe('SQL Phase 5: Extended DDL, Triggers, Indexes, PRAGMAs, and bun:sqlite JS API', () => {
  test('Extended ALTER TABLE: RENAME TO, RENAME COLUMN, DROP COLUMN', () => {
    const { execBoth, assertQueryMatches, close } = createDualDb(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, old_name TEXT, extra TEXT, price INTEGER);
      INSERT INTO items VALUES (1, 'Pen', 'blue', 10), (2, 'Book', 'hard', 25);
    `);

    try {
      execBoth(`ALTER TABLE items RENAME COLUMN old_name TO title`);
      assertQueryMatches(
        `SELECT id, title, extra, price FROM items ORDER BY id`,
      );

      execBoth(`ALTER TABLE items DROP COLUMN extra`);
      assertQueryMatches(`SELECT * FROM items ORDER BY id`);

      execBoth(`ALTER TABLE items RENAME TO products`);
      assertQueryMatches(`SELECT id, title, price FROM products ORDER BY id`);
    } finally {
      close();
    }
  });

  test('CREATE INDEX, CREATE UNIQUE INDEX, DROP INDEX, and PRAGMA index_list / index_info', () => {
    const { custom, native, execBoth, assertQueryMatches, close } =
      createDualDb(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, name TEXT);
      INSERT INTO users VALUES (1, 'a@x.com', 'Alice'), (2, 'b@x.com', 'Bob');
    `);

    try {
      execBoth(`CREATE INDEX idx_users_name ON users (name)`);
      execBoth(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email)`,
      );

      // UNIQUE index rejects duplicates
      expect(() =>
        custom.exec(`INSERT INTO users VALUES (3, 'a@x.com', 'Dup')`),
      ).toThrow();
      expect(() =>
        native.exec(`INSERT INTO users VALUES (3, 'a@x.com', 'Dup')`),
      ).toThrow();

      // After DROP INDEX, duplicate email is allowed
      execBoth(`DROP INDEX idx_users_email`);
      execBoth(`INSERT INTO users VALUES (3, 'a@x.com', 'Allowed')`);
      assertQueryMatches(`SELECT id, email, name FROM users ORDER BY id`);
    } finally {
      close();
    }
  });

  test('PRAGMA index_list, index_info, foreign_key_list, user_version, application_id, page_size, page_count, integrity_check', () => {
    const { custom, execBoth, assertQueryMatches, close } = createDualDb(`
      CREATE TABLE dept (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE emp (
        id INTEGER PRIMARY KEY,
        email TEXT,
        dept_id INTEGER REFERENCES dept(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX idx_emp_email ON emp (email);
      CREATE INDEX idx_emp_dept ON emp (dept_id);
    `);

    try {
      // PRAGMA index_list
      const idxList = custom.query(`PRAGMA index_list(emp)`).values();
      const idxNames = idxList.map((r) => r[1]).sort();
      expect(idxNames).toEqual(['idx_emp_dept', 'idx_emp_email']);

      // PRAGMA index_info
      assertQueryMatches(`PRAGMA index_info(idx_emp_email)`);

      // PRAGMA foreign_key_list
      assertQueryMatches(`PRAGMA foreign_key_list(emp)`);

      // PRAGMA user_version & application_id
      execBoth(`PRAGMA user_version = 42`);
      assertQueryMatches(`PRAGMA user_version`);
      execBoth(`PRAGMA application_id = 123456`);
      assertQueryMatches(`PRAGMA application_id`);

      // PRAGMA page_size, page_count, integrity_check
      const ps = custom.query(`PRAGMA page_size`).values();
      expect(Number(ps[0][0])).toBeGreaterThan(0);

      const pc = custom.query(`PRAGMA page_count`).values();
      expect(Number(pc[0][0])).toBeGreaterThan(0);

      assertQueryMatches(`PRAGMA integrity_check`);

      // DROP INDEX
      execBoth(`DROP INDEX IF EXISTS idx_emp_email`);
      const idxListAfter = custom.query(`PRAGMA index_list(emp)`).values();
      expect(idxListAfter.map((r) => r[1])).toEqual(['idx_emp_dept']);

      // Maintenance statements
      execBoth(`ANALYZE`);
      execBoth(`REINDEX`);
      execBoth(`VACUUM`);
    } finally {
      close();
    }
  });

  test('Triggers: AFTER INSERT, AFTER UPDATE, AFTER DELETE with NEW/OLD and WHEN, and DROP TRIGGER', () => {
    const { execBoth, assertQueryMatches, close } = createDualDb(`
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, bal INTEGER);
      CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT, acct_id INTEGER, old_bal INTEGER, new_bal INTEGER);

      CREATE TRIGGER trg_acct_ins AFTER INSERT ON accounts
      BEGIN
        INSERT INTO audit_log (action, acct_id, old_bal, new_bal) VALUES ('INS', NEW.id, NULL, NEW.bal);
      END;

      CREATE TRIGGER trg_acct_upd AFTER UPDATE ON accounts WHEN NEW.bal != OLD.bal
      BEGIN
        INSERT INTO audit_log (action, acct_id, old_bal, new_bal) VALUES ('UPD', NEW.id, OLD.bal, NEW.bal);
      END;

      CREATE TRIGGER trg_acct_del AFTER DELETE ON accounts
      BEGIN
        INSERT INTO audit_log (action, acct_id, old_bal, new_bal) VALUES ('DEL', OLD.id, OLD.bal, NULL);
      END;
    `);

    try {
      execBoth(
        `INSERT INTO accounts VALUES (1, 'Alice', 100), (2, 'Bob', 200)`,
      );
      // Updating name only (bal unchanged) should NOT fire trg_acct_upd due to WHEN clause
      execBoth(`UPDATE accounts SET name = 'Alicia' WHERE id = 1`);
      // Updating bal SHOULD fire trg_acct_upd
      execBoth(`UPDATE accounts SET bal = 150 WHERE id = 1`);
      // Deleting Bob fires trg_acct_del
      execBoth(`DELETE FROM accounts WHERE id = 2`);

      assertQueryMatches(
        `SELECT action, acct_id, old_bal, new_bal FROM audit_log ORDER BY id`,
      );

      execBoth(`DROP TRIGGER trg_acct_ins`);
      execBoth(`INSERT INTO accounts VALUES (3, 'Carol', 300)`);
      assertQueryMatches(
        `SELECT action, acct_id, old_bal, new_bal FROM audit_log ORDER BY id`,
      );
    } finally {
      close();
    }
  });

  test('bun:sqlite-compatible JS API: prepare/query, all/get/run/values/finalize, parameter bindings, transaction(), serialize()', () => {
    const { custom, close } = createDualDb(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, score INTEGER);
    `);

    try {
      // Positional ? bindings with run()
      const ins = custom.prepare(
        `INSERT INTO notes (title, score) VALUES (?, ?)`,
      );
      const r1 = ins.run('First', 10);
      const r2 = ins.run('Second', 20);
      expect(r1.changes).toBe(1);
      expect(r1.lastInsertRowid).toBe(1);
      expect(r2.lastInsertRowid).toBe(2);

      // Named $name / :name / @name bindings
      const insNamed = custom.prepare(
        `INSERT INTO notes (title, score) VALUES ($title, :score)`,
      );
      insNamed.run({ $title: 'Third', ':score': 30 });

      // all() returns array of objects
      const selectAll = custom.query(
        `SELECT id, title, score FROM notes WHERE score >= ? ORDER BY id`,
      );
      expect(selectAll.columnNames).toEqual(['id', 'title', 'score']);
      expect(selectAll.all(15)).toEqual([
        { id: 2, title: 'Second', score: 20 },
        { id: 3, title: 'Third', score: 30 },
      ]);

      // get() returns single object or null
      const selectOne = custom.prepare(
        `SELECT id, title FROM notes WHERE title = @t`,
      );
      expect(selectOne.get({ '@t': 'First' })).toEqual({
        id: 1,
        title: 'First',
      });
      expect(selectOne.get({ '@t': 'Missing' })).toBeNull();

      // values() returns 2D array
      expect(selectAll.values(20)).toEqual([
        [2, 'Second', 20],
        [3, 'Third', 30],
      ]);

      selectAll.finalize();
      selectOne.finalize();

      // db.run() convenience method
      const updRes = custom.run(
        `UPDATE notes SET score = score + ? WHERE id = ?`,
        5,
        1,
      );
      expect(updRes.changes).toBe(1);

      // db.transaction() commits on success and rolls back on error
      const txInsert = custom.transaction((items: [string, number][]) => {
        for (const [title, score] of items) {
          custom.run(
            `INSERT INTO notes (title, score) VALUES (?, ?)`,
            title,
            score,
          );
        }
      });
      txInsert([['Fourth', 40]]);
      expect(custom.prepare(`SELECT COUNT(*) AS cnt FROM notes`).get()).toEqual(
        { cnt: 4 },
      );

      const failingTx = custom.transaction(() => {
        custom.run(
          `INSERT INTO notes (title, score) VALUES (?, ?)`,
          'ShouldRollback',
          99,
        );
        throw new Error('boom');
      });
      expect(() => failingTx()).toThrow('boom');
      expect(custom.prepare(`SELECT COUNT(*) AS cnt FROM notes`).get()).toEqual(
        { cnt: 4 },
      );

      // db.serialize() exports valid SQLite binary readable by bun:sqlite
      const bytes = custom.serialize();
      expect(bytes).toBeInstanceOf(Uint8Array);
      const nativeCheck = Database.deserialize(bytes);
      try {
        const rows = nativeCheck
          .query(`SELECT id, title, score FROM notes ORDER BY id`)
          .all();
        expect(rows).toEqual([
          { id: 1, title: 'First', score: 15 },
          { id: 2, title: 'Second', score: 20 },
          { id: 3, title: 'Third', score: 30 },
          { id: 4, title: 'Fourth', score: 40 },
        ]);
      } finally {
        nativeCheck.close();
      }
    } finally {
      close();
    }
  });

  test('parseIndexDetails, getSchema() index metadata, and PRAGMA index_info for expressions & partial WHERE', () => {
    // Comment-like sequences inside string literals in WHERE must be preserved
    const parsedPartial = parseIndexDetails(
      `CREATE UNIQUE INDEX "idx ON items" ON "items" ("code" COLLATE NOCASE DESC, LOWER(name) ASC) /* real comment */ WHERE code != 'a--b' AND path != 'a/*b'`,
    );
    expect(parsedPartial.unique).toBe(true);
    expect(parsedPartial.columns).toEqual([
      { name: 'code', order: 'DESC', collation: 'NOCASE', isExpression: false },
      {
        name: 'LOWER(name)',
        order: 'ASC',
        collation: undefined,
        isExpression: true,
      },
    ]);
    expect(parsedPartial.partialWhere).toBe(
      `code != 'a--b' AND path != 'a/*b'`,
    );

    const { custom, assertQueryMatches, close } = createDualDb(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, status TEXT);
      CREATE UNIQUE INDEX idx_users_email_active ON users (email COLLATE NOCASE DESC) WHERE status != 'a--b';
      CREATE INDEX idx_users_lower_name ON users (LOWER(name), id DESC);
    `);

    try {
      const schema = custom.getSchema();
      const partialIdx = schema.find(
        (s) => s.type === 'index' && s.name === 'idx_users_email_active',
      );
      expect(partialIdx).toBeDefined();
      expect(partialIdx?.tableName).toBe('users');
      expect(partialIdx?.unique).toBe(true);
      expect(partialIdx?.partialWhere).toBe(`status != 'a--b'`);
      expect(partialIdx?.indexColumns).toEqual([
        {
          name: 'email',
          order: 'DESC',
          collation: 'NOCASE',
          isExpression: false,
        },
      ]);

      const exprIdx = schema.find(
        (s) => s.type === 'index' && s.name === 'idx_users_lower_name',
      );
      expect(exprIdx?.indexColumns).toEqual([
        {
          name: 'LOWER(name)',
          order: undefined,
          collation: undefined,
          isExpression: true,
        },
        {
          name: 'id',
          order: 'DESC',
          collation: undefined,
          isExpression: false,
        },
      ]);

      // PRAGMA index_info matches native SQLite, including cid = -2, name = null for expression columns
      assertQueryMatches(`PRAGMA index_info(idx_users_email_active)`);
      assertQueryMatches(`PRAGMA index_info(idx_users_lower_name)`);
    } finally {
      close();
    }
  });
});
