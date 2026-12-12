import { Database as NativeBunSqlite } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { Database } from '../src/lib/sqlite/engine/database';
import { createSampleTestDbBytes } from '../tests/helpers';

const rawBytes = createSampleTestDbBytes();

describe('Custom zero-dependency SQLite3 parser & query engine', () => {
  const db = new Database(rawBytes);

  test('parses SQLite3 100-byte binary header', () => {
    expect(db.header.pageSize).toBeGreaterThanOrEqual(512);
    expect(db.header.textEncoding).toBe('UTF-8');
    expect(db.header.databaseSizePages).toBeGreaterThan(0);
  });

  test('reads sqlite_master schema including tables, views, and indexes', () => {
    const schema = db.getSchema();
    const names = schema.map((s) => s.name);
    expect(names).toContain('users');
    expect(names).toContain('projects');
    expect(names).toContain('tasks');
    expect(names).toContain('activity_logs');
    expect(names).toContain('v_project_summary');
    expect(names).toContain('idx_tasks_project_status');
  });

  test('resolves INTEGER PRIMARY KEY rowid aliases and decodes types', () => {
    const users = db.readTableData('users');
    expect(users.columns).toEqual([
      'id',
      'username',
      'email',
      'role',
      'is_active',
      'metadata_json',
      'created_at',
    ]);
    expect(users.rows.length).toBe(5);
    expect(users.rows[0][0]).toBe(1);
    expect(users.rows[0][1]).toBe('leyla_a');
    expect(users.rows[4][0]).toBe(5);
    expect(users.rows[4][5]).toBeNull();
  });

  test('evaluates SQL views with JOIN, GROUP BY, CASE, SUM, and ROUND', () => {
    const view = db.readTableData('v_project_summary');
    expect(view.columns).toEqual([
      'project_id',
      'project_name',
      'status',
      'budget',
      'owner',
      'total_tasks',
      'completed_tasks',
      'total_hours',
    ]);
    expect(view.rows.length).toBe(4);
    expect(view.rows[0]).toEqual([
      1,
      'SQLite Browser Lens',
      'active',
      18500,
      'leyla_a',
      4,
      2,
      22,
    ]);
  });

  test('executes SELECT with WHERE, LIKE, ORDER BY, LIMIT/OFFSET', () => {
    const [res] = db.execRaw(`
      SELECT username, role
      FROM users
      WHERE role = 'engineer' OR username LIKE 'leyla%'
      ORDER BY username ASC
      LIMIT 2 OFFSET 1;
    `);
    expect(res.columns).toEqual(['username', 'role']);
    expect(res.values).toEqual([
      ['murad_dev', 'engineer'],
      ['rashad_k', 'engineer'],
    ]);
  });

  test('executes PRAGMA table_info and PRAGMA header', () => {
    const [info] = db.execRaw(`PRAGMA table_info("tasks");`);
    expect(info.columns).toEqual([
      'cid',
      'name',
      'type',
      'notnull',
      'dflt_value',
      'pk',
    ]);
    expect(info.values.length).toBe(8);
    expect(info.values[0][1]).toBe('id');
    expect(info.values[0][5]).toBe(1);

    const [hdr] = db.execRaw(`PRAGMA header;`);
    expect(hdr.columns).toEqual(['property', 'value']);
    expect(hdr.values.length).toBeGreaterThan(5);
  });

  test('full editing workflow (create table, add column, insert, edit, delete) exports valid SQLite binary readable by native bun:sqlite', () => {
    const editable = new Database(rawBytes);

    // 1. Edit existing cell
    editable.updateCell('users', 0, 1, 'leyla_updated');

    // 2. Insert a new row with auto-increment PK
    editable.insertRow('users', [
      null,
      'kamran_new',
      'kamran@example.com',
      'engineer',
      1,
      '{"note":"added in browser"}',
      '2026-12-09T07:00:00Z',
    ]);

    // 3. Delete a row
    editable.deleteRow('activity_logs', 0);

    // 4. Create a brand new table & add a column
    editable.createTable('notes', [
      { name: 'id', type: 'INTEGER', pk: true, notnull: true, dflt_value: '' },
      { name: 'title', type: 'TEXT', pk: false, notnull: true, dflt_value: '' },
    ]);
    editable.addColumn('notes', {
      name: 'body',
      type: 'TEXT',
      pk: false,
      notnull: false,
      dflt_value: '',
    });

    // 5. Run SQL INSERT, UPDATE, DELETE
    editable.exec(`
      INSERT INTO notes (title, body) VALUES ('First Note', 'Hello from browser'), ('Second Note', 'To be deleted');
      UPDATE notes SET body = 'Updated body text' WHERE id = 1;
      DELETE FROM notes WHERE id = 2;
    `);

    expect(editable.isDirty).toBe(true);

    // 6. Export to binary .sqlite and verify with REAL native SQLite (bun:sqlite)!
    const exportedBytes = editable.exportBytes();
    const nativeDb = NativeBunSqlite.deserialize(exportedBytes);

    const integrity = nativeDb.query('PRAGMA integrity_check;').all() as {
      integrity_check: string;
    }[];
    expect(integrity).toEqual([{ integrity_check: 'ok' }]);

    const notesRows = nativeDb.query('SELECT * FROM notes').all();
    expect(notesRows).toEqual([
      { id: 1, title: 'First Note', body: 'Updated body text' },
    ]);

    const updatedUsers = nativeDb
      .query('SELECT id, username FROM users WHERE id IN (1, 6) ORDER BY id')
      .all();
    expect(updatedUsers).toEqual([
      { id: 1, username: 'leyla_updated' },
      { id: 6, username: 'kamran_new' },
    ]);

    const logCount = nativeDb
      .query('SELECT COUNT(*) AS cnt FROM activity_logs')
      .get() as {
      cnt: number;
    };
    expect(logCount.cnt).toBe(4);

    // Verify view still works in native SQLite after round-trip
    const summary = nativeDb
      .query(
        'SELECT project_id, owner FROM v_project_summary ORDER BY project_id',
      )
      .all();
    expect(summary[0]).toEqual({ project_id: 1, owner: 'leyla_updated' });

    nativeDb.close();
  });

  test('creates an empty database from scratch and exports valid SQLite binary', () => {
    const fresh = Database.createEmpty();
    fresh.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL, price REAL);
      INSERT INTO items (label, price) VALUES ('Coffee', 4.5), ('Tea', 2.25);
    `);
    const bytes = fresh.exportBytes();
    const nativeDb = NativeBunSqlite.deserialize(bytes);
    expect(nativeDb.query('PRAGMA integrity_check;').all()).toEqual([
      { integrity_check: 'ok' },
    ]);
    expect(nativeDb.query('SELECT * FROM items ORDER BY id').all()).toEqual([
      { id: 1, label: 'Coffee', price: 4.5 },
      { id: 2, label: 'Tea', price: 2.25 },
    ]);
    nativeDb.close();
  });

  test('supports creating, editing, querying, dropping views via API and SQL, and round-trips to native bun:sqlite', () => {
    const editable = new Database(rawBytes);

    // 1. Create view via direct API
    editable.createView(
      'v_engineers',
      `SELECT id, username, email FROM users WHERE role = 'engineer' ORDER BY id`,
    );
    const engData = editable.readTableData('v_engineers');
    expect(engData.columns).toEqual(['id', 'username', 'email']);
    expect(engData.rows.length).toBe(2);

    // 2. Edit & rename view via direct API
    editable.updateView(
      'v_engineers',
      'v_active_engineers',
      `SELECT username FROM users WHERE role = 'engineer' AND is_active = 1 ORDER BY username`,
    );
    expect(editable.getSchema().some((s) => s.name === 'v_engineers')).toBe(
      false,
    );
    const activeEng = editable.readTableData('v_active_engineers');
    expect(activeEng.rows).toEqual([['murad_dev'], ['rashad_k']]);

    // 3. Create & drop view via SQL statements
    editable.exec(`
      CREATE VIEW v_high_budget AS SELECT name, budget FROM projects WHERE budget > 10000;
      DROP VIEW IF EXISTS v_nonexistent;
    `);
    const [hb] = editable.execRaw(
      `SELECT name FROM v_high_budget ORDER BY budget DESC;`,
    );
    expect(hb.values.length).toBeGreaterThan(0);

    // 4. Export binary and verify in native bun:sqlite
    const exported = editable.exportBytes();
    const nativeDb = NativeBunSqlite.deserialize(exported);
    expect(nativeDb.query('PRAGMA integrity_check;').all()).toEqual([
      { integrity_check: 'ok' },
    ]);
    expect(nativeDb.query('SELECT * FROM v_active_engineers').all()).toEqual([
      { username: 'murad_dev' },
      { username: 'rashad_k' },
    ]);
    nativeDb.close();

    // 5. Drop view via API and SQL
    editable.dropView('v_active_engineers');
    editable.exec(`DROP VIEW v_high_budget;`);
    const viewNames = editable
      .getSchema()
      .filter((s) => s.type === 'view')
      .map((s) => s.name);
    expect(viewNames).not.toContain('v_active_engineers');
    expect(viewNames).not.toContain('v_high_budget');
  });

  test('supports BETWEEN, DATETIME/DATE/STRFTIME, and invalidates view cache on mutations', () => {
    const editable = new Database(rawBytes);

    const [betweenRes] = editable.execRaw(`
      SELECT name, budget
      FROM projects
      WHERE budget BETWEEN 10000 AND 20000
      ORDER BY budget ASC;
    `);
    expect(betweenRes.values.length).toBeGreaterThan(0);
    for (const row of betweenRes.values) {
      expect(Number(row[1])).toBeGreaterThanOrEqual(10000);
      expect(Number(row[1])).toBeLessThanOrEqual(20000);
    }

    const [dtRes] = editable.execRaw(`
      SELECT DATETIME('1997-01-01') AS dt, DATE('1997-05-12 14:30:00') AS d, STRFTIME('%Y', '2026-12-09') AS yr;
    `);
    expect(dtRes.values).toEqual([
      ['1997-01-01 00:00:00', '1997-05-12', '2026'],
    ]);

    // View cache should populate and invalidate automatically after mutation
    const firstRead = editable.readTableData('v_project_summary');
    expect(firstRead.rows[0][4]).toBe('leyla_a');
    editable.updateCell('users', 0, 1, 'leyla_cached_test');
    const secondRead = editable.readTableData('v_project_summary');
    expect(secondRead.rows[0][4]).toBe('leyla_cached_test');
  });

  test('supports BLOB literals, HEX/ZEROBLOB/QUOTE, CAST, type affinity coercion, and BLOB comparisons', () => {
    const fresh = Database.createEmpty();
    fresh.exec(`
      CREATE TABLE typed_items (
        id INTEGER PRIMARY KEY,
        int_col INTEGER,
        real_col REAL,
        num_col NUMERIC,
        text_col TEXT,
        blob_col BLOB
      );
      INSERT INTO typed_items (int_col, real_col, num_col, text_col, blob_col)
      VALUES
        ('123', '3.5', '42.25', 99, X'48656C6C6F'),
        (7, 2, '100', 'world', ZEROBLOB(4)),
        (NULL, NULL, 'not_a_num', NULL, x'000102');
    `);

    const [rows] = fresh.execRaw(`
      SELECT
        int_col, TYPEOF(int_col),
        real_col, TYPEOF(real_col),
        num_col, TYPEOF(num_col),
        text_col, TYPEOF(text_col),
        HEX(blob_col), TYPEOF(blob_col), QUOTE(blob_col)
      FROM typed_items
      ORDER BY id ASC;
    `);

    expect(rows.values[0]).toEqual([
      123,
      'integer',
      3.5,
      'real',
      42.25,
      'real',
      '99',
      'text',
      '48656C6C6F',
      'blob',
      "X'48656C6C6F'",
    ]);
    expect(rows.values[1]).toEqual([
      7,
      'integer',
      2,
      'integer',
      100,
      'integer',
      'world',
      'text',
      '00000000',
      'blob',
      "X'00000000'",
    ]);
    expect(rows.values[2]).toEqual([
      null,
      'null',
      null,
      'null',
      'not_a_num',
      'text',
      null,
      'null',
      '000102',
      'blob',
      "X'000102'",
    ]);

    // UPDATE affinity coercion + BLOB equality in WHERE
    fresh.exec(`
      UPDATE typed_items
      SET int_col = '456', text_col = 777
      WHERE blob_col = X'48656C6C6F';
    `);
    const [updated] = fresh.execRaw(`
      SELECT int_col, text_col FROM typed_items WHERE blob_col = X'48656C6C6F';
    `);
    expect(updated.values).toEqual([[456, '777']]);

    // BLOB byte-by-byte ORDER BY
    const [orderedBlobs] = fresh.execRaw(`
      SELECT HEX(blob_col) FROM typed_items ORDER BY blob_col ASC;
    `);
    expect(orderedBlobs.values).toEqual([
      ['00000000'],
      ['000102'],
      ['48656C6C6F'],
    ]);

    // CAST expressions (INTEGER, NUMERIC, TEXT, BLOB)
    const [castRes] = fresh.execRaw(`
      SELECT
        CAST('42' AS INTEGER),
        CAST('3.5' AS NUMERIC),
        HEX(CAST('Hi' AS BLOB)),
        CAST(X'4869' AS TEXT),
        QUOTE('O''Reilly'),
        QUOTE(NULL);
    `);
    expect(castRes.values).toEqual([
      [42, 3.5, '4869', 'Hi', "'O''Reilly'", 'NULL'],
    ]);

    // Round-trip export to native bun:sqlite
    const exported = fresh.exportBytes();
    const nativeDb = NativeBunSqlite.deserialize(exported);
    expect(nativeDb.query('PRAGMA integrity_check;').all()).toEqual([
      { integrity_check: 'ok' },
    ]);
    const nativeBlobs = nativeDb
      .query(
        'SELECT id, int_col, text_col, HEX(blob_col) AS h FROM typed_items ORDER BY id',
      )
      .all();
    expect(nativeBlobs).toEqual([
      { id: 1, int_col: 456, text_col: '777', h: '48656C6C6F' },
      { id: 2, int_col: 7, text_col: 'world', h: '00000000' },
      { id: 3, int_col: null, text_col: null, h: '000102' },
    ]);
    nativeDb.close();
  });
});
