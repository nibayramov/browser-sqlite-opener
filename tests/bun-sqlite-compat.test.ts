import {
  Database as NativeDatabase,
  constants as nativeConstants,
} from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DefaultDatabase, {
  constants,
  Database,
  SQLiteError,
  Statement,
} from '../src/lib/sqlite/node';

describe('bun:sqlite 100% API compatibility', () => {
  describe('Module exports & constants', () => {
    test('exports Database, default export, Statement, SQLiteError, and constants', () => {
      expect(DefaultDatabase).toBe(Database);
      expect(typeof Database).toBe('function');
      expect(typeof Statement).toBe('function');
      expect(typeof SQLiteError).toBe('function');
      expect(typeof constants).toBe('object');
      expect(Database.MAX_QUERY_CACHE_SIZE).toBe(20);
    });

    test('all SQLITE_* constants match native bun:sqlite values 1:1', () => {
      for (const [key, value] of Object.entries(nativeConstants)) {
        expect((constants as Record<string, number>)[key]).toBe(value);
      }
    });
  });

  describe('Database constructor, open, serialize & deserialize', () => {
    test('opens in-memory databases via undefined, empty string, and :memory:', () => {
      for (const arg of [undefined, '', ':memory:'] as const) {
        const db = new Database(arg);
        expect(db.filename).toBe(':memory:');
        expect(typeof db.handle).toBe('number');
        expect(db.handle).toBeGreaterThan(0);
        expect(db.inTransaction).toBe(false);
        db.close();
      }
    });

    test('Database.open() mirrors constructor', () => {
      const db = Database.open(':memory:');
      expect(db).toBeInstanceOf(Database);
      expect(db.filename).toBe(':memory:');
      db.close();
    });

    test('rejects conflicting readonly + create/readwrite options with TypeError', () => {
      expect(
        () => new Database(':memory:', { readonly: true, create: true }),
      ).toThrow(TypeError);
      expect(
        () => new Database(':memory:', { readonly: true, readwrite: true }),
      ).toThrow(TypeError);
      expect(
        () =>
          new Database(
            ':memory:',
            constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_CREATE,
          ),
      ).toThrow(TypeError);
    });

    test('readonly database rejects writes with SQLiteError', () => {
      const src = new Database(':memory:');
      src.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
      src.run('INSERT INTO items (name) VALUES (?)', 'alpha');
      const bytes = src.serialize();
      src.close();

      const ro1 = Database.deserialize(bytes, true);
      expect(ro1.query('SELECT name FROM items').get()).toEqual({
        name: 'alpha',
      });
      expect(() =>
        ro1.run('INSERT INTO items (name) VALUES (?)', 'beta'),
      ).toThrow(SQLiteError);
      ro1.close();

      const ro2 = Database.deserialize(bytes, { readonly: true });
      expect(() => ro2.run('DELETE FROM items')).toThrow(SQLiteError);
      ro2.close();
    });

    test('serialize() and deserialize() round-trip with native bun:sqlite in both directions', () => {
      // Custom -> Native
      const custom = new Database(':memory:');
      custom.run(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB)',
      );
      custom.run(
        'INSERT INTO users (name, score, raw) VALUES (?, ?, ?)',
        'Alice',
        9.5,
        new Uint8Array([1, 2, 3]),
      );
      const customBytes = custom.serialize();
      expect(customBytes).toBeInstanceOf(Uint8Array);
      custom.close();

      const nativeFromCustom = NativeDatabase.deserialize(customBytes);
      const nativeRow = nativeFromCustom
        .query('SELECT id, name, score, raw FROM users')
        .get() as {
        id: number;
        name: string;
        score: number;
        raw: Uint8Array;
      };
      expect(nativeRow.id).toBe(1);
      expect(nativeRow.name).toBe('Alice');
      expect(nativeRow.score).toBe(9.5);
      expect(Array.from(nativeRow.raw)).toEqual([1, 2, 3]);
      nativeFromCustom.close();

      // Native -> Custom (Uint8Array and ArrayBuffer)
      const native = new NativeDatabase(':memory:');
      native.run('CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT)');
      native.run('INSERT INTO books (title) VALUES (?), (?)', [
        'Dune',
        'Neuromancer',
      ]);
      const nativeBytes = native.serialize();
      native.close();

      const customFromNative = new Database(nativeBytes);
      expect(
        customFromNative.query('SELECT title FROM books ORDER BY id').all(),
      ).toEqual([{ title: 'Dune' }, { title: 'Neuromancer' }]);
      customFromNative.close();

      const arrayBuffer = nativeBytes.buffer.slice(
        nativeBytes.byteOffset,
        nativeBytes.byteOffset + nativeBytes.byteLength,
      );
      const customFromAB = Database.deserialize(arrayBuffer);
      expect(
        customFromAB.query('SELECT COUNT(*) AS c FROM books').get(),
      ).toEqual({ c: 2 });
      customFromAB.close();
    });
  });

  describe('run(), exec(), query(), prepare(), and query cache', () => {
    test('run() and exec() execute multi-statement SQL and return Changes', () => {
      const db = new Database(':memory:');
      const r1 = db.exec(`
        CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);
        INSERT INTO t (v) VALUES ('one');
        INSERT INTO t (v) VALUES ('two');
      `);
      expect(r1.changes).toBe(2);
      expect(r1.lastInsertRowid).toBe(2);

      const r2 = db.run('INSERT INTO t (v) VALUES (?)', 'three');
      expect(r2).toEqual({ changes: 1, lastInsertRowid: 3 });
      db.close();
    });

    test('query() caches statements with LRU eviction and clearQueryCache() finalizes them', () => {
      const prevMax = Database.MAX_QUERY_CACHE_SIZE;
      Database.MAX_QUERY_CACHE_SIZE = 2;
      try {
        const db = new Database(':memory:');
        const q1 = db.query('SELECT 1 AS a');
        const q1Again = db.query('SELECT 1 AS a');
        expect(q1Again).toBe(q1);

        const q2 = db.query('SELECT 2 AS b');
        // Touch q1 so q2 becomes LRU
        expect(db.query('SELECT 1 AS a')).toBe(q1);
        // Adding q3 evicts q2
        const q3 = db.query('SELECT 3 AS c');
        expect(q2.isFinalized).toBe(true);
        expect(q1.isFinalized).toBe(false);
        expect(q3.isFinalized).toBe(false);

        db.clearQueryCache();
        expect(q1.isFinalized).toBe(true);
        expect(q3.isFinalized).toBe(true);
        db.close();
      } finally {
        Database.MAX_QUERY_CACHE_SIZE = prevMax;
      }
    });

    test('prepare() is uncached, compiles first statement only, and accepts initial params', () => {
      const db = new Database(':memory:');
      db.run('CREATE TABLE nums (n INTEGER)');
      db.run('INSERT INTO nums VALUES (10), (20), (30)');

      const s1 = db.prepare('SELECT n FROM nums WHERE n > ?; SELECT 999', [15]);
      const s2 = db.prepare('SELECT n FROM nums WHERE n > ?');
      expect(s1).not.toBe(s2);
      // Initial sticky binding [15]
      expect(s1.all()).toEqual([{ n: 20 }, { n: 30 }]);
      // Override binding
      expect(s1.all(25)).toEqual([{ n: 30 }]);
      // Sticky binding stays 25
      expect(s1.all()).toEqual([{ n: 30 }]);

      s1.finalize();
      s2.finalize();
      db.close();
    });
  });

  describe('Parameter binding, strict mode, BLOBs, and safeIntegers', () => {
    test('supports positional (?, ?NNN) and named ($a, :a, @a) parameters', () => {
      const db = new Database(':memory:');
      expect(db.query('SELECT ? AS a, ? AS b').get(1, 'hi')).toEqual({
        a: 1,
        b: 'hi',
      });
      expect(
        db.query('SELECT ?2 AS second, ?1 AS first').get('A', 'B'),
      ).toEqual({
        second: 'B',
        first: 'A',
      });
      expect(
        db
          .query('SELECT $x AS x, :y AS y, @z AS z')
          .get({ $x: 10, ':y': 20, '@z': 30 }),
      ).toEqual({ x: 10, y: 20, z: 30 });
      db.close();
    });

    test('strict mode enforces missing params and allows bare keys with precedence', () => {
      const loose = new Database(':memory:');
      expect(loose.query('SELECT $a AS a').get({})).toEqual({ a: null });
      loose.close();

      const strict = new Database(':memory:', { strict: true });
      expect(
        strict
          .query('SELECT $a AS a, :b AS b, @c AS c')
          .get({ a: 1, b: 2, c: 3 }),
      ).toEqual({
        a: 1,
        b: 2,
        c: 3,
      });
      // Bare key takes precedence over prefixed key
      expect(
        strict.query('SELECT $a AS a').get({ a: 'bare', $a: 'prefixed' }),
      ).toEqual({
        a: 'bare',
      });
      // Missing param throws
      expect(() => strict.query('SELECT $missing AS m').get({})).toThrow();
      strict.close();
    });

    test('binds ArrayBuffer, TypedArrays, and DataView as BLOB', () => {
      const db = new Database(':memory:');
      db.run('CREATE TABLE blobs (id INTEGER PRIMARY KEY, b BLOB)');
      const u8 = new Uint8Array([10, 20, 30, 40]);
      const ab = u8.buffer.slice(0);
      const dv = new DataView(ab, 1, 2);
      const i16 = new Int16Array([258]);

      db.run('INSERT INTO blobs (b) VALUES (?)', u8);
      db.run('INSERT INTO blobs (b) VALUES (?)', ab);
      db.run('INSERT INTO blobs (b) VALUES (?)', dv);
      db.run('INSERT INTO blobs (b) VALUES (?)', i16);

      const rows = db.query('SELECT b FROM blobs ORDER BY id').values() as [
        Uint8Array,
      ][];
      expect(Array.from(rows[0][0])).toEqual([10, 20, 30, 40]);
      expect(Array.from(rows[1][0])).toEqual([10, 20, 30, 40]);
      expect(Array.from(rows[2][0])).toEqual([20, 30]);
      expect(rows[3][0].byteLength).toBe(2);
      db.close();
    });

    test('safeIntegers works at Database and Statement levels and enforces 64-bit bigint bounds', () => {
      const db = new Database(':memory:', { safeIntegers: true });
      db.run('CREATE TABLE big (id INTEGER PRIMARY KEY, v INTEGER)');
      const bigVal = 9007199254740993n;
      const res = db.run('INSERT INTO big (v) VALUES (?)', bigVal);
      expect(res.lastInsertRowid).toBe(1n);

      const row = db.query('SELECT id, v FROM big').get() as {
        id: bigint;
        v: bigint;
      };
      expect(row.id).toBe(1n);
      expect(row.v).toBe(bigVal);

      // Out of signed 64-bit range throws RangeError when safeIntegers is true
      expect(() => db.query('SELECT ? AS x').get(1n << 63n)).toThrow(
        RangeError,
      );

      // Statement-level override to false
      const stmt = db.prepare('SELECT id FROM big');
      stmt.safeIntegers(false);
      expect(stmt.get()).toEqual({ id: 1 });
      stmt.safeIntegers(true);
      expect(stmt.get()).toEqual({ id: 1n });
      stmt.finalize();
      db.close();

      // When safeIntegers is false, out-of-range bigint wraps to signed 64-bit
      const dbLoose = new Database(':memory:');
      expect(dbLoose.query('SELECT ? AS x').get(1n << 64n)).toEqual({ x: 0 });
      dbLoose.close();
    });
  });

  describe('Statement methods, iteration, as(Class), and metadata properties', () => {
    test('all, get, values, raw, iterate, and cursor invalidation', () => {
      const db = new Database(':memory:');
      db.run('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
      db.run("INSERT INTO users (name) VALUES ('Alice'), ('Bob'), ('Carol')");

      const stmt = db.query('SELECT id, name FROM users ORDER BY id');
      expect(stmt.get()).toEqual({ id: 1, name: 'Alice' });
      expect(stmt.values()).toEqual([
        [1, 'Alice'],
        [2, 'Bob'],
        [3, 'Carol'],
      ]);
      // raw() returns raw little-endian binary / UTF-8 Uint8Arrays matching native bun:sqlite
      const rawRows = stmt.raw();
      expect(rawRows.length).toBe(3);
      const rawCol0 = rawRows[0][0];
      const rawCol1 = rawRows[0][1];
      if (!rawCol0 || !rawCol1) throw new Error('expected raw columns');
      expect(Array.from(rawCol0)).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
      expect(new TextDecoder().decode(rawCol1)).toBe('Alice');

      // get() returns null when no matching row
      expect(db.query('SELECT id FROM users WHERE id = 999').get()).toBeNull();

      // iterate() & Symbol.iterator
      const collected: unknown[] = [];
      for (const row of stmt) {
        collected.push(row);
      }
      expect(collected).toEqual([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
        { id: 3, name: 'Carol' },
      ]);

      // Starting a second iteration invalidates the previous cursor
      const it1 = stmt.iterate();
      expect(it1.next().value).toEqual({ id: 1, name: 'Alice' });
      const it2 = stmt.iterate();
      expect(it2.next().value).toEqual({ id: 1, name: 'Alice' });
      expect(() => it1.next()).toThrow();
      db.close();
    });

    test('as(Class) maps rows to class instances without invoking constructor', () => {
      let ctorCalled = 0;
      class User {
        id!: number;
        name!: string;
        constructor() {
          ctorCalled++;
        }
        greet() {
          return `Hello, ${this.name}`;
        }
      }

      const db = new Database(':memory:');
      db.run('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
      db.run("INSERT INTO users (name) VALUES ('Ada'), ('Grace')");

      const stmt = db.query('SELECT id, name FROM users ORDER BY id').as(User);
      const first = stmt.get();
      expect(first).not.toBeNull();
      if (!first) throw new Error('expected first user');
      expect(first).toBeInstanceOf(User);
      expect(first.greet()).toBe('Hello, Ada');
      expect(ctorCalled).toBe(0);

      const all = stmt.all();
      expect(all.length).toBe(2);
      expect(all[1]).toBeInstanceOf(User);
      expect(all[1].greet()).toBe('Hello, Grace');
      expect(ctorCalled).toBe(0);
      db.close();
    });

    test('Statement metadata properties: columnNames, paramsCount, reader, readonly, columnTypes, declaredTypes, toString, toJSON', () => {
      const db = new Database(':memory:');
      db.run(
        'CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT, price REAL)',
      );
      db.run("INSERT INTO products (title, price) VALUES ('Pen', 1.5)");

      const sel = db.prepare(
        'SELECT id, title, price FROM products WHERE price > ?',
      );
      expect(sel.paramsCount).toBe(1);
      expect(sel.readonly).toBe(true);
      expect(sel.reader).toBe(true);
      expect(sel.isFinalized).toBe(false);
      expect(sel.columnNames).toEqual(['id', 'title', 'price']);
      expect(sel.declaredTypes).toEqual(['INTEGER', 'TEXT', 'REAL']);
      expect(sel.columnTypes).toEqual(['NULL', 'NULL', 'NULL']);
      sel.all(0);
      expect(sel.columnTypes).toEqual(['INTEGER', 'TEXT', 'FLOAT']);
      expect(sel.toString()).toContain('SELECT id, title, price FROM products');
      expect(sel.toJSON()).toEqual({
        sql: sel.toString(),
        isFinalized: false,
        paramsCount: 1,
        columnNames: ['id', 'title', 'price'],
      });
      expect(sel.native).toBe(sel);

      const ins = db.prepare(
        'INSERT INTO products (title, price) VALUES (?, ?)',
      );
      expect(ins.paramsCount).toBe(2);
      expect(ins.readonly).toBe(false);
      expect(ins.reader).toBe(false);
      expect(() => ins.columnTypes).toThrow();
      expect(ins.declaredTypes).toEqual([]);

      sel.finalize();
      ins.finalize();
      expect(sel.isFinalized).toBe(true);
      db.close();
    });
  });

  describe('Transactions', () => {
    test('commits, rolls back on error, supports deferred/immediate/exclusive and nested savepoints', () => {
      const db = new Database(':memory:');
      db.run('CREATE TABLE log (msg TEXT)');
      const insert = db.prepare('INSERT INTO log (msg) VALUES (?)');

      const tx = db.transaction((items: string[]) => {
        expect(db.inTransaction).toBe(true);
        for (const item of items) insert.run(item);
        return items.length;
      });

      expect(tx(['a', 'b'])).toBe(2);
      expect(db.inTransaction).toBe(false);
      expect(db.query('SELECT msg FROM log').values()).toEqual([['a'], ['b']]);

      // Rollback on throw
      const failingTx = db.transaction(() => {
        insert.run('should-rollback');
        throw new Error('boom');
      });
      expect(() => failingTx.immediate()).toThrow('boom');
      expect(db.inTransaction).toBe(false);
      expect(db.query('SELECT msg FROM log').values()).toEqual([['a'], ['b']]);

      // Nested savepoint rollback preserves outer work
      const innerFail = db.transaction(() => {
        insert.run('inner');
        throw new Error('inner-fail');
      });
      const outer = db.transaction(() => {
        insert.run('outer-before');
        try {
          innerFail();
        } catch {
          // caught inner failure
        }
        insert.run('outer-after');
      });
      outer.exclusive();
      expect(db.query('SELECT msg FROM log').values()).toEqual([
        ['a'],
        ['b'],
        ['outer-before'],
        ['outer-after'],
      ]);

      // Deferred modifier
      const defTx = db.transaction(() => insert.run('deferred'));
      defTx.deferred();
      expect(db.query('SELECT COUNT(*) AS c FROM log').get()).toEqual({ c: 5 });

      insert.finalize();
      db.close();
    });
  });

  describe('Custom scalar functions (db.function)', () => {
    test('supports scalar functions, arity overloading, varargs, built-in overrides, and safeIntegers', () => {
      const db = new Database(':memory:');
      db.function('double', (x: number) => x * 2);
      db.function('add', (a: number, b: number) => a + b);
      db.function('add', (a: number, b: number, c: number) => a + b + c);
      db.function('join_all', { varargs: true }, (...args: string[]) =>
        args.join('-'),
      );
      db.function('upper', (s: string) => `[${s}]`);

      expect(db.query('SELECT double(21) AS v').get()).toEqual({ v: 42 });
      expect(
        db.query('SELECT add(1, 2) AS a, add(1, 2, 3) AS b').get(),
      ).toEqual({ a: 3, b: 6 });
      expect(db.query("SELECT join_all('a', 'b', 'c') AS v").get()).toEqual({
        v: 'a-b-c',
      });
      expect(db.query("SELECT upper('hi') AS v").get()).toEqual({ v: '[hi]' });

      // safeIntegers on function
      db.function('inc64', { safeIntegers: true }, (x: bigint) => {
        expect(typeof x).toBe('bigint');
        return x + 1n;
      });
      expect(db.query('SELECT inc64(41) AS v').get()).toEqual({ v: 42 });

      // Unsupported return type throws TypeError
      db.function('bad_ret', () => ({ not: 'supported' }) as unknown as string);
      expect(() => db.query('SELECT bad_ret()').get()).toThrow(TypeError);

      // User error propagates
      db.function('boom', () => {
        throw new Error('user-error');
      });
      expect(() => db.query('SELECT boom()').get()).toThrow('user-error');

      // Re-entrancy throws busy TypeError
      db.function('reenter', () => {
        db.query('SELECT 1').get();
        return 1;
      });
      expect(() => db.query('SELECT reenter()').get()).toThrow(TypeError);

      db.close();
    });
  });

  describe('Custom aggregate and window functions (db.aggregate)', () => {
    test('supports start value/factory, step, result, GROUP BY, and window inverse', () => {
      const db = new Database(':memory:');
      db.run('CREATE TABLE sales (dept TEXT, amount INTEGER)');
      db.run(`
        INSERT INTO sales VALUES
          ('eng', 10), ('eng', 20), ('eng', 30),
          ('ops', 5), ('ops', 15)
      `);

      db.aggregate('my_sum', {
        start: 0,
        step: (acc: number, val: number) => acc + val,
        inverse: (acc: number, val: number) => acc - val,
      });

      db.aggregate('csv_agg', {
        start: () => [] as number[],
        step: (acc: number[], val: number) => {
          acc.push(val);
          return acc;
        },
        result: (acc: number[]) => acc.join(','),
      });

      expect(
        db.query('SELECT my_sum(amount) AS total FROM sales').get(),
      ).toEqual({ total: 80 });
      expect(
        db
          .query(
            'SELECT dept, my_sum(amount) AS total, csv_agg(amount) AS list FROM sales GROUP BY dept ORDER BY dept',
          )
          .all(),
      ).toEqual([
        { dept: 'eng', total: 60, list: '10,20,30' },
        { dept: 'ops', total: 20, list: '5,15' },
      ]);

      // Window function with inverse (sliding frame)
      const winRows = db
        .query(
          "SELECT amount, my_sum(amount) OVER (ORDER BY amount ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS rolling FROM sales WHERE dept = 'eng' ORDER BY amount",
        )
        .all();
      expect(winRows).toEqual([
        { amount: 10, rolling: 10 },
        { amount: 20, rolling: 30 },
        { amount: 30, rolling: 50 },
      ]);

      // Window function without inverse throws
      expect(() =>
        db
          .query(
            "SELECT csv_agg(amount) OVER (ORDER BY amount ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM sales WHERE dept = 'eng'",
          )
          .all(),
      ).toThrow();

      db.close();
    });
  });

  describe('Update hooks (onInsert, onUpdate, onDelete)', () => {
    test('fires onInsert, onUpdate, onDelete with (db, table, rowid, schema) and skips DELETE without WHERE', () => {
      const db = new Database(':memory:');
      db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');

      const events: Array<{
        op: string;
        table: string;
        rowid: number | bigint;
        schema: string;
        thisOk: boolean;
      }> = [];
      db.onInsert = function (d, table, rowid, schema) {
        events.push({
          op: 'insert',
          table,
          rowid,
          schema,
          thisOk: this === db && d === db,
        });
      };
      db.onUpdate = function (d, table, rowid, schema) {
        events.push({
          op: 'update',
          table,
          rowid,
          schema,
          thisOk: this === db && d === db,
        });
      };
      db.onDelete = function (d, table, rowid, schema) {
        events.push({
          op: 'delete',
          table,
          rowid,
          schema,
          thisOk: this === db && d === db,
        });
      };

      db.run("INSERT INTO notes (body) VALUES ('first'), ('second')");
      db.run("UPDATE notes SET body = 'updated' WHERE id = 1");
      db.run('DELETE FROM notes WHERE id = 2');
      // SQLite optimization: DELETE without WHERE on a table with no triggers skips update hook
      db.run('DELETE FROM notes');

      expect(events).toEqual([
        {
          op: 'insert',
          table: 'notes',
          rowid: 1,
          schema: 'main',
          thisOk: true,
        },
        {
          op: 'insert',
          table: 'notes',
          rowid: 2,
          schema: 'main',
          thisOk: true,
        },
        {
          op: 'update',
          table: 'notes',
          rowid: 1,
          schema: 'main',
          thisOk: true,
        },
        {
          op: 'delete',
          table: 'notes',
          rowid: 2,
          schema: 'main',
          thisOk: true,
        },
      ]);
      db.close();
    });
  });

  describe('Lifecycle (close, Symbol.dispose) & native stubs', () => {
    test('close(false) keeps prepared statements alive while finalizing cached queries; close(true) finalizes all', () => {
      const db1 = new Database(':memory:');
      db1.run('CREATE TABLE t (x INTEGER)');
      db1.run('INSERT INTO t VALUES (7)');
      const cached = db1.query('SELECT x FROM t');
      const prepared = db1.prepare('SELECT x FROM t');

      db1.close(false);
      expect(cached.isFinalized).toBe(true);
      expect(prepared.isFinalized).toBe(false);
      expect(prepared.get()).toEqual({ x: 7 });
      prepared.finalize();
      expect(prepared.isFinalized).toBe(true);

      const db2 = new Database(':memory:');
      const p2 = db2.prepare('SELECT 1 AS a');
      db2.close(true);
      expect(p2.isFinalized).toBe(true);
      expect(() => p2.get()).toThrow(SQLiteError);
    });

    test('Symbol.dispose works on Database and Statement', () => {
      let capturedStmt: Statement | null = null;
      {
        using db = new Database(':memory:');
        using stmt = db.prepare('SELECT 42 AS answer');
        capturedStmt = stmt;
        expect(stmt.get()).toEqual({ answer: 42 });
      }
      expect(capturedStmt?.isFinalized).toBe(true);
    });

    test('setCustomSQLite, fileControl, and loadExtension match documented behavior', () => {
      expect(Database.setCustomSQLite('/nonexistent/libsqlite3.dylib')).toBe(
        false,
      );
      const db = new Database(':memory:');
      expect(db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1)).toBe(12);
      expect(() => db.loadExtension('my_ext')).toThrow(SQLiteError);
      db.close();
    });
  });

  describe('Synchronous file-backed persistence via node entrypoint', () => {
    test('creates, persists, re-opens readonly, rejects missing create:false, and interops with native bun:sqlite', () => {
      const dir = mkdtempSync(join(tmpdir(), 'browsersqllite-bun-compat-'));
      const dbPath = join(dir, 'test.sqlite');
      const missingPath = join(dir, 'does-not-exist.sqlite');

      try {
        expect(() => new Database(missingPath, { create: false })).toThrow(
          SQLiteError,
        );

        const db = new Database(dbPath);
        expect(db.filename).toBe(dbPath);
        db.run('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)');
        db.run('INSERT INTO kv (k, v) VALUES (?, ?)', 'hello', 'world');
        db.close();

        // Native bun:sqlite can read the file we persisted
        const native = new NativeDatabase(dbPath, { readonly: true });
        expect(
          native.query('SELECT v FROM kv WHERE k = ?').get('hello'),
        ).toEqual({ v: 'world' });
        native.close();

        // Re-open with our Database in readonly mode
        const ro = new Database(dbPath, { readonly: true });
        expect(ro.query('SELECT v FROM kv WHERE k = ?').get('hello')).toEqual({
          v: 'world',
        });
        expect(() => ro.run('DELETE FROM kv')).toThrow(SQLiteError);
        ro.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
