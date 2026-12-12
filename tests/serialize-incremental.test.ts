import { Database as NativeSqlite } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { Database } from '../src/lib/sqlite/engine/database';

function verifyWithNative(
  bytes: Uint8Array,
  check: (nativeDb: NativeSqlite) => void,
): void {
  const nativeDb = NativeSqlite.deserialize(bytes);
  try {
    const ic = nativeDb.query('PRAGMA integrity_check').all() as {
      integrity_check: string;
    }[];
    expect(ic).toEqual([{ integrity_check: 'ok' }]);
    check(nativeDb);
  } finally {
    nativeDb.close();
  }
}

describe('Phase 2: Per-table dirty tracking & binary B-tree page reuse', () => {
  test('partial edit on externally created multi-table DB reuses unmodified B-trees without hydrating them', () => {
    const src = new NativeSqlite(':memory:');
    src.exec(`
      CREATE TABLE big_untouched (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT UNIQUE,
        payload TEXT
      );
      CREATE TABLE overflow_untouched (
        id INTEGER PRIMARY KEY,
        big_text TEXT,
        big_blob BLOB
      );
      CREATE TABLE small_editable (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        val INTEGER
      );
      CREATE VIEW v_summary AS SELECT COUNT(*) AS cnt FROM big_untouched;
      CREATE TRIGGER trg_small AFTER INSERT ON small_editable BEGIN
        UPDATE small_editable SET val = val + 0 WHERE id = NEW.id;
      END;
    `);

    const insBig = src.prepare(
      'INSERT INTO big_untouched (code, payload) VALUES (?, ?)',
    );
    src.transaction(() => {
      for (let i = 1; i <= 400; i++) {
        insBig.run(
          `CODE-${String(i).padStart(4, '0')}`,
          `payload-row-${i}-${'x'.repeat(30)}`,
        );
      }
    })();
    // Delete top row so sqlite_sequence (400) > max existing rowid (399)
    src.exec('DELETE FROM big_untouched WHERE id = 400');

    const longTextA = 'A'.repeat(12000);
    const longTextB = 'B'.repeat(9500);
    const longBlob = new Uint8Array(10000);
    for (let i = 0; i < longBlob.length; i++) longBlob[i] = i & 0xff;
    src
      .prepare(
        'INSERT INTO overflow_untouched (id, big_text, big_blob) VALUES (?, ?, ?)',
      )
      .run(1, longTextA, longBlob);
    src
      .prepare(
        'INSERT INTO overflow_untouched (id, big_text, big_blob) VALUES (?, ?, ?)',
      )
      .run(2, longTextB, new Uint8Array([1, 2, 3]));

    src.exec(`
      INSERT INTO small_editable (name, val) VALUES ('alpha', 10), ('beta', 20);
    `);

    const initialBytes = src.serialize();
    src.close();

    const db = new Database(initialBytes);
    // Edit only small_editable; never touch big_untouched or overflow_untouched
    db.exec(`INSERT INTO small_editable (name, val) VALUES ('gamma', 30)`);

    expect(db.dirtyTables.has('small_editable')).toBe(true);
    expect(db.dirtyTables.has('big_untouched')).toBe(false);
    expect(db.dirtyTables.has('overflow_untouched')).toBe(false);
    expect(db.tableCache.has('big_untouched')).toBe(false);
    expect(db.tableCache.has('overflow_untouched')).toBe(false);

    // 1st serialize: uses copyGeneralBTree for unmodified external tables
    const export1 = db.serialize();
    expect(db.isDirty).toBe(false);
    expect(db.dirtyTables.size).toBe(0);
    // Untouched tables must STILL not have been hydrated into JS rows
    expect(db.tableCache.has('big_untouched')).toBe(false);
    expect(db.tableCache.has('overflow_untouched')).toBe(false);
    expect(db.tablePageLayouts.has('big_untouched')).toBe(true);
    expect(db.tablePageLayouts.has('overflow_untouched')).toBe(true);
    expect(db.tablePageLayouts.get('overflow_untouched')?.hasOverflow).toBe(
      true,
    );

    verifyWithNative(export1, (nativeDb) => {
      expect(
        nativeDb.query('SELECT COUNT(*) AS c FROM big_untouched').get(),
      ).toEqual({ c: 399 });
      expect(
        nativeDb
          .query("SELECT code FROM big_untouched WHERE code = 'CODE-0250'")
          .get(),
      ).toEqual({
        code: 'CODE-0250',
      });
      const seq = nativeDb
        .query("SELECT seq FROM sqlite_sequence WHERE name = 'big_untouched'")
        .get() as { seq: number };
      expect(seq.seq).toBe(400);

      const ov1 = nativeDb
        .query('SELECT big_text, big_blob FROM overflow_untouched WHERE id = 1')
        .get() as {
        big_text: string;
        big_blob: Uint8Array;
      };
      expect(ov1.big_text).toBe(longTextA);
      expect(ov1.big_blob.byteLength).toBe(10000);
      expect(ov1.big_blob[9999]).toBe(9999 & 0xff);

      const ov2 = nativeDb
        .query('SELECT big_text FROM overflow_untouched WHERE id = 2')
        .get() as { big_text: string };
      expect(ov2.big_text).toBe(longTextB);

      expect(
        nativeDb
          .query('SELECT name, val FROM small_editable ORDER BY id')
          .all(),
      ).toEqual([
        { name: 'alpha', val: 10 },
        { name: 'beta', val: 20 },
        { name: 'gamma', val: 30 },
      ]);
      expect(nativeDb.query('SELECT cnt FROM v_summary').get()).toEqual({
        cnt: 399,
      });
    });

    // 2nd edit + serialize: uses copyContiguousBTree fast path!
    db.exec(`UPDATE small_editable SET val = 99 WHERE name = 'beta'`);
    const export2 = db.serialize();
    expect(db.tableCache.has('big_untouched')).toBe(false);
    expect(db.tableCache.has('overflow_untouched')).toBe(false);

    verifyWithNative(export2, (nativeDb) => {
      expect(
        nativeDb.query('SELECT COUNT(*) AS c FROM big_untouched').get(),
      ).toEqual({ c: 399 });
      expect(
        nativeDb
          .query("SELECT val FROM small_editable WHERE name = 'beta'")
          .get(),
      ).toEqual({ val: 99 });
      const ov1 = nativeDb
        .query(
          'SELECT length(big_text) AS len FROM overflow_untouched WHERE id = 1',
        )
        .get();
      expect(ov1).toEqual({ len: 12000 });
    });

    // Lazy read on untouched table AFTER rootpages shifted during serialize() must still work
    const lazyRes = db.execRaw(
      'SELECT COUNT(*), MIN(id), MAX(id) FROM big_untouched',
    );
    expect(lazyRes[0].values).toEqual([[399, 1, 399]]);
    const lazyOv = db.execRaw(
      'SELECT LENGTH(big_text) FROM overflow_untouched WHERE id = 1',
    );
    expect(lazyOv[0].values).toEqual([[12000]]);
  });

  test('multi-page UNIQUE autoindex (including >999-byte overflow index keys) passes integrity_check', () => {
    const db = Database.createEmpty();
    db.exec(`
      CREATE TABLE indexed_items (
        id INTEGER PRIMARY KEY,
        uniq_key TEXT UNIQUE,
        note TEXT
      );
      CREATE TABLE other_tbl (id INTEGER PRIMARY KEY, v TEXT);
    `);

    const ins = db.prepare(
      'INSERT INTO indexed_items (id, uniq_key, note) VALUES (?, ?, ?)',
    );
    for (let i = 1; i <= 350; i++) {
      // Include a few >1200-byte UNIQUE keys to trigger Index B-tree overflow pages
      const key =
        i % 100 === 0
          ? `LONGKEY-${i}-${'K'.repeat(1300)}`
          : `key-${String(i).padStart(4, '0')}`;
      ins.run(i, key, `note-${i}`);
    }
    db.exec(`INSERT INTO other_tbl VALUES (1, 'one')`);

    // 1st serialize builds multi-page Index B-Tree (0x02 + 0x0a + overflow)
    const b1 = db.serialize();
    verifyWithNative(b1, (nativeDb) => {
      expect(
        nativeDb.query('SELECT COUNT(*) AS c FROM indexed_items').get(),
      ).toEqual({ c: 350 });
      const hit = nativeDb
        .query("SELECT id FROM indexed_items WHERE uniq_key = 'key-0250'")
        .get();
      expect(hit).toEqual({ id: 250 });
    });

    // 2nd serialize mutates only other_tbl, copying indexed_items + its multi-page autoindex contiguously
    db.exec(`INSERT INTO other_tbl VALUES (2, 'two')`);
    const b2 = db.serialize();
    verifyWithNative(b2, (nativeDb) => {
      expect(
        nativeDb.query('SELECT COUNT(*) AS c FROM indexed_items').get(),
      ).toEqual({ c: 350 });
      expect(
        nativeDb.query('SELECT COUNT(*) AS c FROM other_tbl').get(),
      ).toEqual({ c: 2 });
      const longHit = nativeDb
        .query(
          `SELECT id FROM indexed_items WHERE uniq_key = 'LONGKEY-200-${'K'.repeat(1300)}'`,
        )
        .get();
      expect(longHit).toEqual({ id: 200 });
    });
  });

  test('transactions, ROLLBACK, mid-TX serialize, and nested SAVEPOINTs preserve dirty state cleanly', () => {
    const db = Database.createEmpty();
    db.exec(`
      CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT);
      CREATE TABLE b (id INTEGER PRIMARY KEY, v TEXT);
      INSERT INTO a VALUES (1, 'a1');
      INSERT INTO b VALUES (1, 'b1');
    `);
    const baseline = db.serialize();
    expect(db.isDirty).toBe(false);

    // Rollback on clean DB restores isDirty === false and returns exact cached bytes
    db.exec('BEGIN');
    db.exec(`INSERT INTO a VALUES (2, 'temp')`);
    expect(db.isDirty).toBe(true);
    db.exec('ROLLBACK');
    expect(db.isDirty).toBe(false);
    expect(db.dirtyTables.size).toBe(0);
    expect(db.serialize().buffer).toBe(baseline.buffer);

    // Mid-TX serialize followed by ROLLBACK
    db.exec('BEGIN');
    db.exec(`INSERT INTO a VALUES (2, 'midtx')`);
    const midBytes = db.serialize();
    verifyWithNative(midBytes, (nativeDb) => {
      expect(nativeDb.query('SELECT COUNT(*) AS c FROM a').get()).toEqual({
        c: 2,
      });
    });
    db.exec('ROLLBACK');
    expect(db.isDirty).toBe(false);
    const afterRollback = db.serialize();
    verifyWithNative(afterRollback, (nativeDb) => {
      expect(nativeDb.query('SELECT COUNT(*) AS c FROM a').get()).toEqual({
        c: 1,
      });
    });

    // Nested SAVEPOINT: mutate a, savepoint sp1, mutate b, rollback to sp1, commit
    db.exec('BEGIN');
    db.exec(`INSERT INTO a VALUES (2, 'kept')`);
    db.exec('SAVEPOINT sp1');
    db.exec(`INSERT INTO b VALUES (2, 'discarded')`);
    expect(db.dirtyTables.has('b')).toBe(true);
    db.exec('ROLLBACK TO sp1');
    db.exec('RELEASE sp1');
    db.exec('COMMIT');

    expect(db.dirtyTables.has('a')).toBe(true);
    expect(db.dirtyTables.has('b')).toBe(false);

    const afterSp = db.serialize();
    verifyWithNative(afterSp, (nativeDb) => {
      expect(nativeDb.query('SELECT id, v FROM a ORDER BY id').all()).toEqual([
        { id: 1, v: 'a1' },
        { id: 2, v: 'kept' },
      ]);
      expect(nativeDb.query('SELECT id, v FROM b ORDER BY id').all()).toEqual([
        { id: 1, v: 'b1' },
      ]);
    });
  });

  test('DDL (ALTER TABLE, DROP TABLE, VACUUM) and header PRAGMAs round-trip cleanly', () => {
    const db = Database.createEmpty();
    db.exec(`
      CREATE TABLE t1 (id INTEGER PRIMARY KEY, name TEXT UNIQUE, extra TEXT);
      CREATE TABLE t2 (id INTEGER PRIMARY KEY, val INTEGER);
      INSERT INTO t1 VALUES (1, 'one', 'x'), (2, 'two', 'y');
      INSERT INTO t2 VALUES (1, 100), (2, 200);
    `);
    db.serialize();

    // PRAGMA user_version & application_id
    db.exec('PRAGMA user_version = 42; PRAGMA application_id = 12345;');
    expect(db.isDirty).toBe(true);
    const withPragmas = db.serialize();
    verifyWithNative(withPragmas, (nativeDb) => {
      expect(nativeDb.query('PRAGMA user_version').get()).toEqual({
        user_version: 42,
      });
      expect(nativeDb.query('PRAGMA application_id').get()).toEqual({
        application_id: 12345,
      });
    });

    // ALTER TABLE operations + DROP TABLE
    db.exec('ALTER TABLE t1 ADD COLUMN score INTEGER DEFAULT 7');
    db.exec('ALTER TABLE t1 RENAME COLUMN extra TO notes');
    db.exec('ALTER TABLE t1 DROP COLUMN notes');
    db.exec('ALTER TABLE t1 RENAME TO t1_renamed');
    db.exec('DROP TABLE t2');

    const afterDdl = db.serialize();
    verifyWithNative(afterDdl, (nativeDb) => {
      expect(
        nativeDb
          .query('SELECT id, name, score FROM t1_renamed ORDER BY id')
          .all(),
      ).toEqual([
        { id: 1, name: 'one', score: 7 },
        { id: 2, name: 'two', score: 7 },
      ]);
      const tables = nativeDb
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      expect(tables).toEqual([{ name: 't1_renamed' }]);
    });

    // VACUUM forces full rebuild and passes integrity_check
    db.exec('VACUUM');
    verifyWithNative(db.serialize(), (nativeDb) => {
      expect(
        nativeDb.query('SELECT COUNT(*) AS c FROM t1_renamed').get(),
      ).toEqual({ c: 2 });
    });
  });

  test('gracefully falls back to full rebuild when importing a non-4096-byte page-size DB', () => {
    const src = new NativeSqlite(':memory:');
    src.exec(`
      PRAGMA page_size = 1024;
      CREATE TABLE t1 (id INTEGER PRIMARY KEY, v TEXT);
      CREATE TABLE t2 (id INTEGER PRIMARY KEY, v TEXT);
      INSERT INTO t1 VALUES (1, 'hello'), (2, 'world');
      INSERT INTO t2 VALUES (1, 'untouched');
    `);
    const bytes1024 = src.serialize();
    src.close();

    const db = new Database(bytes1024);
    expect(db.header.pageSize).toBe(1024);
    db.exec(`INSERT INTO t1 VALUES (3, 'added')`);
    const exported = db.serialize();
    expect(db.header.pageSize).toBe(4096);

    verifyWithNative(exported, (nativeDb) => {
      expect(nativeDb.query('PRAGMA page_size').get()).toEqual({
        page_size: 4096,
      });
      expect(nativeDb.query('SELECT id, v FROM t1 ORDER BY id').all()).toEqual([
        { id: 1, v: 'hello' },
        { id: 2, v: 'world' },
        { id: 3, v: 'added' },
      ]);
      expect(nativeDb.query('SELECT id, v FROM t2 ORDER BY id').all()).toEqual([
        { id: 1, v: 'untouched' },
      ]);
    });
  });

  test('composite PRIMARY KEY, non-INTEGER PK, multi-column UNIQUE, and PK DESC emit valid autoindexes', () => {
    const db = Database.createEmpty();
    db.exec(`
      CREATE TABLE comp_pk (
        order_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        qty INTEGER NOT NULL,
        PRIMARY KEY (order_id, product_id)
      );
      CREATE TABLE text_pk (
        code TEXT PRIMARY KEY,
        email TEXT UNIQUE,
        tag TEXT
      );
      CREATE TABLE multi_uniq (
        id INTEGER PRIMARY KEY,
        a TEXT,
        b INTEGER,
        UNIQUE (a, b)
      );
      CREATE TABLE desc_pk (
        id INTEGER PRIMARY KEY DESC,
        val TEXT
      );
      CREATE TABLE sibling (id INTEGER PRIMARY KEY, v TEXT);

      INSERT INTO comp_pk VALUES (10, 2, 5), (10, 1, 3), (20, 1, 7);
      INSERT INTO text_pk VALUES ('C1', 'a@x.com', 't1'), ('C2', 'b@x.com', 't2');
      INSERT INTO multi_uniq VALUES (1, 'k', 2), (2, 'k', 1);
      INSERT INTO desc_pk VALUES (1, 'first'), (2, 'second');
      INSERT INTO sibling VALUES (1, 's1');
    `);

    const b1 = db.serialize();
    verifyWithNative(b1, (nativeDb) => {
      expect(
        nativeDb
          .query(
            'SELECT qty FROM comp_pk WHERE order_id = 10 AND product_id = 1',
          )
          .get(),
      ).toEqual({ qty: 3 });
      expect(
        nativeDb.query("SELECT tag FROM text_pk WHERE code = 'C2'").get(),
      ).toEqual({ tag: 't2' });
      expect(
        nativeDb
          .query("SELECT id FROM multi_uniq WHERE a = 'k' AND b = 1")
          .get(),
      ).toEqual({ id: 2 });
      expect(
        nativeDb.query('SELECT val FROM desc_pk WHERE id = 2').get(),
      ).toEqual({ val: 'second' });
    });

    // Mutate only comp_pk, then mutate only sibling to verify both rebuild and contiguous reuse
    db.exec(
      'UPDATE comp_pk SET qty = 99 WHERE order_id = 10 AND product_id = 2',
    );
    const b2 = db.serialize();
    verifyWithNative(b2, (nativeDb) => {
      expect(
        nativeDb
          .query(
            'SELECT qty FROM comp_pk WHERE order_id = 10 AND product_id = 2',
          )
          .get(),
      ).toEqual({ qty: 99 });
    });

    db.exec("UPDATE sibling SET v = 's2' WHERE id = 1");
    const b3 = db.serialize();
    verifyWithNative(b3, (nativeDb) => {
      expect(
        nativeDb
          .query(
            'SELECT qty FROM comp_pk WHERE order_id = 10 AND product_id = 2',
          )
          .get(),
      ).toEqual({ qty: 99 });
      expect(
        nativeDb.query('SELECT v FROM sibling WHERE id = 1').get(),
      ).toEqual({ v: 's2' });
    });
  });

  test('in-place leaf-page patching handles same-size, growing, shrinking, NULL, and non-contiguous rowid updates', () => {
    // Create external DB with non-contiguous rowids (gaps from DELETEs) on a composite-PK table
    const src = new NativeSqlite(':memory:');
    src.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, score REAL);
      CREATE TABLE comp_items (a INTEGER NOT NULL, b INTEGER NOT NULL, note TEXT, PRIMARY KEY (a, b));
    `);
    const insItems = src.prepare('INSERT INTO items VALUES (?, ?, ?)');
    const insComp = src.prepare('INSERT INTO comp_items VALUES (?, ?, ?)');
    src.transaction(() => {
      for (let i = 1; i <= 300; i++) {
        insItems.run(i, `item_${i}`, i * 1.5);
        insComp.run(Math.floor(i / 10), i % 10, `note_${i}`);
      }
    })();
    // Create rowid gaps in comp_items so binary rowids are non-contiguous!
    src.exec('DELETE FROM comp_items WHERE a IN (2, 5, 11)');
    const initialBytes = src.serialize();
    src.close();

    const db = new Database(initialBytes);

    // 1. Update growing text, shrinking text, NULL, and composite-PK non-indexed column
    db.exec(
      `UPDATE items SET label = 'much_longer_label_value_1234567890', score = NULL WHERE id = 50`,
    );
    db.exec(`UPDATE items SET label = 'x', score = 999.25 WHERE id = 250`);
    db.exec(
      `UPDATE comp_items SET note = 'patched_non_contiguous_rowid' WHERE a = 20 AND b = 5`,
    );

    expect(db.fullRebuildTables.size).toBe(0);
    expect(db.patchedTableRows.has('items')).toBe(true);
    expect(db.patchedTableRows.has('comp_items')).toBe(true);

    const patchedBytes = db.serialize();
    // Direct in-place patch keeps exact same file size (no pages added or removed)
    expect(patchedBytes.byteLength).toBe(initialBytes.byteLength);

    verifyWithNative(patchedBytes, (nativeDb) => {
      expect(
        nativeDb.query('SELECT label, score FROM items WHERE id = 50').get(),
      ).toEqual({
        label: 'much_longer_label_value_1234567890',
        score: null,
      });
      expect(
        nativeDb.query('SELECT label, score FROM items WHERE id = 250').get(),
      ).toEqual({
        label: 'x',
        score: 999.25,
      });
      expect(
        nativeDb
          .query('SELECT note FROM comp_items WHERE a = 20 AND b = 5')
          .get(),
      ).toEqual({
        note: 'patched_non_contiguous_rowid',
      });
      expect(
        nativeDb.query('SELECT COUNT(*) AS c FROM comp_items').get(),
      ).toEqual({ c: 270 });
    });

    // 2. Updating an indexed / UNIQUE / PK column must trigger full rebuild and keep autoindex valid
    db.exec(`UPDATE comp_items SET b = 99 WHERE a = 20 AND b = 5`);
    expect(db.fullRebuildTables.has('comp_items')).toBe(true);
    const rebuiltBytes = db.serialize();
    verifyWithNative(rebuiltBytes, (nativeDb) => {
      expect(
        nativeDb
          .query('SELECT note FROM comp_items WHERE a = 20 AND b = 99')
          .get(),
      ).toEqual({
        note: 'patched_non_contiguous_rowid',
      });
    });
  });

  test('in-place patching safely falls back to full rebuild on overflow and leaf-page split', () => {
    const db = Database.createEmpty();
    db.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE sibling (id INTEGER PRIMARY KEY, v TEXT);
    `);
    const ins = db.prepare('INSERT INTO docs VALUES (?, ?)');
    // Pack ~200-byte rows so leaf pages are nearly full
    for (let i = 1; i <= 60; i++) {
      ins.run(i, `row_${i}_${'a'.repeat(180)}`);
    }
    db.exec(`INSERT INTO sibling VALUES (1, 's1')`);
    db.serialize();

    // 1. Growing a cell past 4061 bytes (overflow) must fall back cleanly
    const huge = 'Z'.repeat(6000);
    db.exec(`UPDATE docs SET body = '${huge}' WHERE id = 10`);
    const bOverflow = db.serialize();
    verifyWithNative(bOverflow, (nativeDb) => {
      expect(
        nativeDb
          .query('SELECT length(body) AS len FROM docs WHERE id = 10')
          .get(),
      ).toEqual({ len: 6000 });
    });

    // 2. Shrinking an already-overflowing cell back inline must fall back cleanly (zero orphaned overflow pages)
    db.exec(`UPDATE docs SET body = 'tiny' WHERE id = 10`);
    const bShrunk = db.serialize();
    verifyWithNative(bShrunk, (nativeDb) => {
      expect(
        nativeDb.query('SELECT body FROM docs WHERE id = 10').get(),
      ).toEqual({ body: 'tiny' });
    });

    // 3. Growing multiple rows on the same packed leaf page until > 4096 bytes triggers leaf-split fallback
    db.exec(
      `UPDATE docs SET body = '${'M'.repeat(900)}' WHERE id BETWEEN 1 AND 5`,
    );
    const bSplit = db.serialize();
    verifyWithNative(bSplit, (nativeDb) => {
      expect(
        nativeDb
          .query('SELECT length(body) AS len FROM docs WHERE id = 3')
          .get(),
      ).toEqual({ len: 900 });
      expect(nativeDb.query('SELECT COUNT(*) AS c FROM docs').get()).toEqual({
        c: 60,
      });
    });

    // 4. Hybrid commit: 1-row patch on docs + INSERT on sibling in the same serialize()
    db.exec(`UPDATE docs SET body = 'hybrid_patched' WHERE id = 40`);
    db.exec(`INSERT INTO sibling VALUES (2, 's2')`);
    const bHybrid = db.serialize();
    verifyWithNative(bHybrid, (nativeDb) => {
      expect(
        nativeDb.query('SELECT body FROM docs WHERE id = 40').get(),
      ).toEqual({ body: 'hybrid_patched' });
      expect(nativeDb.query('SELECT COUNT(*) AS c FROM sibling').get()).toEqual(
        { c: 2 },
      );
    });
  });

  test('in-place patch state rolls back cleanly on ROLLBACK and SAVEPOINT', () => {
    const db = Database.createEmpty();
    db.exec(`
      CREATE TABLE kv (id INTEGER PRIMARY KEY, val TEXT);
      INSERT INTO kv VALUES (1, 'orig1'), (2, 'orig2');
    `);
    db.serialize();

    db.exec('BEGIN');
    db.exec(`UPDATE kv SET val = 'tx1' WHERE id = 1`);
    db.exec('SAVEPOINT sp1');
    db.exec(`UPDATE kv SET val = 'tx2' WHERE id = 2`);
    db.exec('ROLLBACK TO sp1');
    db.exec('RELEASE sp1');
    db.exec('COMMIT');

    const bytes = db.serialize();
    verifyWithNative(bytes, (nativeDb) => {
      expect(
        nativeDb.query('SELECT id, val FROM kv ORDER BY id').all(),
      ).toEqual([
        { id: 1, val: 'tx1' },
        { id: 2, val: 'orig2' },
      ]);
    });
  });

  test('in-place overflow cell patching reuses overflow page chain when page count is unchanged', () => {
    const db = Database.createEmpty();
    db.exec(
      `CREATE TABLE media (id INTEGER PRIMARY KEY, caption TEXT, payload BLOB);`,
    );
    const blob = new Uint8Array(10500);
    for (let i = 0; i < blob.length; i++) blob[i] = (i * 7) & 0xff;
    db.prepare('INSERT INTO media VALUES (?, ?, ?)').run(
      1,
      'initial caption',
      blob,
    );
    db.prepare('INSERT INTO media VALUES (?, ?, ?)').run(
      2,
      'second',
      new Uint8Array([1, 2, 3]),
    );
    const baseline = db.serialize();

    // Update short text column on overflow row -> reuses exact same overflow pages in place
    db.exec(`UPDATE media SET caption = 'updated caption text' WHERE id = 1`);
    expect(db.fullRebuildTables.size).toBe(0);
    const patched = db.serialize();
    expect(patched.byteLength).toBe(baseline.byteLength);

    verifyWithNative(patched, (nativeDb) => {
      const row = nativeDb
        .query('SELECT caption, payload FROM media WHERE id = 1')
        .get() as {
        caption: string;
        payload: Uint8Array;
      };
      expect(row.caption).toBe('updated caption text');
      expect(row.payload.byteLength).toBe(10500);
      expect(row.payload[0]).toBe(0);
      expect(row.payload[10499]).toBe((10499 * 7) & 0xff);
    });

    // Growing payload past current overflow page bucket falls back cleanly to full rebuild
    const largerBlob = new Uint8Array(20000);
    for (let i = 0; i < largerBlob.length; i++) largerBlob[i] = (i * 3) & 0xff;
    db.prepare('UPDATE media SET payload = ? WHERE id = 1').run(largerBlob);
    const grown = db.serialize();
    expect(grown.byteLength).toBeGreaterThan(baseline.byteLength);
    verifyWithNative(grown, (nativeDb) => {
      const row = nativeDb
        .query('SELECT length(payload) AS len FROM media WHERE id = 1')
        .get();
      expect(row).toEqual({ len: 20000 });
    });
  });

  test('serializes user CREATE [UNIQUE] INDEX B-trees, preserves them incrementally, and cleans up on DROP', () => {
    const db = Database.createEmpty();
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, country TEXT, age INTEGER);
      CREATE TABLE sibling (id INTEGER PRIMARY KEY, v TEXT);
      INSERT INTO users VALUES
        (1, 'alice@example.com', 'US', 30),
        (2, 'bob@example.com', 'DE', 25),
        (3, 'carol@example.com', 'US', 40),
        (4, 'dave@example.com', 'AZ', 28);
      INSERT INTO sibling VALUES (1, 's1');
      CREATE UNIQUE INDEX idx_users_email ON users (email);
      CREATE INDEX idx_users_country_age ON users (country ASC, age DESC);
    `);

    const b1 = db.serialize();
    verifyWithNative(b1, (nativeDb) => {
      const idxList = nativeDb.query("PRAGMA index_list('users')").all() as {
        name: string;
        unique: number;
      }[];
      expect(
        idxList
          .map((i) => ({ name: i.name, unique: i.unique }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      ).toEqual([
        { name: 'idx_users_country_age', unique: 0 },
        { name: 'idx_users_email', unique: 1 },
      ]);
      expect(
        nativeDb
          .query("SELECT id FROM users WHERE email = 'carol@example.com'")
          .get(),
      ).toEqual({ id: 3 });
      expect(
        nativeDb
          .query("SELECT id FROM users WHERE country = 'US' ORDER BY age DESC")
          .all(),
      ).toEqual([{ id: 3 }, { id: 1 }]);
    });

    // Mutate only sibling -> users and its user indexes must be copied cleanly
    db.exec(`INSERT INTO sibling VALUES (2, 's2')`);
    const b2 = db.serialize();
    verifyWithNative(b2, (nativeDb) => {
      const idxList = nativeDb.query("PRAGMA index_list('users')").all() as {
        name: string;
      }[];
      expect(idxList.map((i) => i.name).sort()).toEqual([
        'idx_users_country_age',
        'idx_users_email',
      ]);
      expect(
        nativeDb
          .query("SELECT id FROM users WHERE email = 'dave@example.com'")
          .get(),
      ).toEqual({ id: 4 });
    });

    // Add a new index on already-serialized clean table, then drop one index
    db.exec(`CREATE INDEX idx_users_age ON users (age)`);
    db.exec(`DROP INDEX idx_users_country_age`);
    const b3 = db.serialize();
    verifyWithNative(b3, (nativeDb) => {
      const idxList = nativeDb.query("PRAGMA index_list('users')").all() as {
        name: string;
      }[];
      expect(idxList.map((i) => i.name).sort()).toEqual([
        'idx_users_age',
        'idx_users_email',
      ]);
    });

    // DROP TABLE removes all its user indexes cleanly
    db.exec(`DROP TABLE users`);
    const b4 = db.serialize();
    verifyWithNative(b4, (nativeDb) => {
      const remainingIndexes = nativeDb
        .query("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all();
      expect(remainingIndexes).toEqual([]);
    });
  });
});
