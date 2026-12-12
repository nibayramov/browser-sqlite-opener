import { Database as NativeBunSqlite } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { parseSqliteHeader } from '../src/lib/sqlite/binary/header';
import {
  findIndexKeyExtreme,
  findRowidsByIndexKey,
  findRowidsByIndexRange,
} from '../src/lib/sqlite/binary/indexBTree';
import {
  decodeRecord,
  encodeRecord,
} from '../src/lib/sqlite/binary/recordCodec';
import {
  countTableBTreeRows,
  findRowByRowid,
  findRowsByRowidRange,
  readSqliteMaster,
  readTableBTree,
  readTableBTreeSlice,
  readTableBTreeSliceReverse,
} from '../src/lib/sqlite/binary/tableBTree';
import { encodeVarint, readVarint } from '../src/lib/sqlite/binary/varint';
import { serializeSqliteDatabase } from '../src/lib/sqlite/binary/writer';
import { getRowidAliasIndex } from '../src/lib/sqlite/schema/constraints';
import { parseCreateTableColumns } from '../src/lib/sqlite/schema/ddlParser';
import { createCustomFromNative } from './helpers';

describe('Binary SQLite3 parser and writer', () => {
  test('varint encode/decode round-trips across 1-byte to 9-byte boundaries', () => {
    const testValues = [
      0,
      1,
      127,
      128,
      16383,
      16384,
      2097151,
      2097152,
      268435455,
      268435456,
      4294967295,
      Number.MAX_SAFE_INTEGER,
    ];
    for (const val of testValues) {
      const encoded = encodeVarint(val);
      const [decoded, bytesRead] = readVarint(encoded, 0);
      expect(decoded).toBe(val);
      expect(bytesRead).toBe(encoded.length);
    }
  });

  test('record encode/decode round-trips across NULL, ints, floats, text, and BLOBs', () => {
    const values = [
      null,
      0,
      1,
      -1,
      42,
      -128,
      32767,
      -8388608,
      2147483647,
      1099511627776,
      12.345,
      '',
      'Hello SQLite',
      new Uint8Array([0x00, 0x01, 0xfe, 0xff]),
      new Uint8Array(0),
    ];
    const encoded = encodeRecord(values);
    const decoded = decodeRecord(encoded, 'UTF-8');
    expect(decoded.length).toBe(values.length);
    for (let i = 0; i < values.length; i++) {
      expect(decoded[i]).toEqual(values[i]);
    }
  });

  test('parseCreateTableColumns handles quoted identifiers, constraints, defaults, and rowid alias', () => {
    const cols = parseCreateTableColumns(`
      CREATE TABLE "my_items" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT,
        [code] TEXT NOT NULL DEFAULT 'N/A',
        \`score\` REAL DEFAULT 0.0,
        note TEXT
      )
    `);
    expect(cols.map((c) => c.name)).toEqual(['id', 'code', 'score', 'note']);
    expect(cols[0].pk).toBe(true);
    expect(cols[1].notnull).toBe(true);
    expect(cols[1].dflt_value).toBe("'N/A'");
    expect(cols[2].type).toBe('REAL');
    expect(getRowidAliasIndex(cols)).toBe(0);
  });

  test('handles multi-page B-Trees, overflow payloads, and rowid range lookups', () => {
    const native = new NativeBunSqlite(':memory:');
    native.exec(`
      CREATE TABLE big_rows (id INTEGER PRIMARY KEY, tag TEXT, payload TEXT);
    `);
    const insert = native.prepare(
      'INSERT INTO big_rows (tag, payload) VALUES (?, ?)',
    );
    const longText = 'X'.repeat(6000); // Forces overflow pages (> 4096 byte page)
    native.transaction(() => {
      for (let i = 1; i <= 250; i++) {
        insert.run(`tag_${i}`, i % 50 === 0 ? longText : `short_${i}`);
      }
    })();

    const bytes = new Uint8Array(native.serialize());
    native.close();

    const header = parseSqliteHeader(bytes);
    const master = readSqliteMaster(bytes, header);
    const tbl = master.find((m) => m.name === 'big_rows');
    expect(tbl).toBeDefined();
    if (!tbl) throw new Error('missing big_rows');

    expect(countTableBTreeRows(bytes, header, tbl.rootpage)).toBe(250);

    const allRows = readTableBTree(bytes, header, tbl.rootpage);
    expect(allRows.length).toBe(250);

    const row100 = findRowByRowid(bytes, header, tbl.rootpage, 100, 3, 0);
    expect(row100).not.toBeNull();
    if (!row100) throw new Error('missing row 100');
    expect(row100[0]).toBe(100);
    expect(row100[1]).toBe('tag_100');
    expect(row100[2]).toBe(longText);

    const range = findRowsByRowidRange(
      bytes,
      header,
      tbl.rootpage,
      10,
      15,
      3,
      0,
    );
    expect(range).not.toBeNull();
    if (!range) throw new Error('missing range');
    expect(range.map((r) => r[0])).toEqual([10, 11, 12, 13, 14, 15]);

    const sliceFwd = readTableBTreeSlice(bytes, header, tbl.rootpage, 5, 3);
    expect(sliceFwd.rows.map((r) => r.rowid)).toEqual([6, 7, 8]);

    const sliceRev = readTableBTreeSliceReverse(
      bytes,
      header,
      tbl.rootpage,
      3,
      0,
      0,
      3,
    );
    expect(sliceRev.map((r) => r[0])).toEqual([250, 249, 248]);
  });

  test('supports index B-Tree key lookup, range scan, and extremes', () => {
    const { custom, native } = createCustomFromNative(`
      CREATE TABLE idx_tbl (id INTEGER PRIMARY KEY, score INTEGER, label TEXT);
      CREATE INDEX idx_score ON idx_tbl(score);
      INSERT INTO idx_tbl (score, label) VALUES
        (50, 'a'), (10, 'b'), (30, 'c'), (30, 'd'), (90, 'e'), (20, 'f');
    `);
    const bytes = new Uint8Array(native.serialize());
    native.close();
    custom.close();

    const header = parseSqliteHeader(bytes);
    const master = readSqliteMaster(bytes, header);
    const idx = master.find((m) => m.name === 'idx_score');
    if (!idx) throw new Error('missing idx_score');

    const eq30 = findRowidsByIndexKey(bytes, header, idx.rootpage, 30);
    if (!eq30) throw new Error('missing eq30');
    expect(eq30.sort((a, b) => a - b)).toEqual([3, 4]);

    const range20to50 = findRowidsByIndexRange(
      bytes,
      header,
      idx.rootpage,
      20,
      true,
      50,
      true,
    );
    if (!range20to50) throw new Error('missing range20to50');
    expect(range20to50.sort((a, b) => a - b)).toEqual([1, 3, 4, 6]);

    expect(findIndexKeyExtreme(bytes, header, idx.rootpage, false)).toBe(10);
    expect(findIndexKeyExtreme(bytes, header, idx.rootpage, true)).toBe(90);
  });

  test('serializeSqliteDatabase builds valid multi-page binary with overflow', () => {
    const createSql =
      'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, body TEXT)';
    const cols = parseCreateTableColumns(createSql);
    const rows = Array.from({ length: 120 }, (_, i) => [
      i + 1,
      `item_${i + 1}`,
      i === 10 ? 'Z'.repeat(5000) : `val_${i}`,
    ]);
    const serialized = serializeSqliteDatabase({
      tables: [
        {
          name: 'items',
          sql: createSql,
          columns: cols,
          rows,
        },
      ],
      views: [
        {
          type: 'view',
          name: 'v_items',
          tbl_name: 'v_items',
          rootpage: 0,
          sql: 'CREATE VIEW v_items AS SELECT id, name FROM items WHERE id <= 5',
        },
      ],
      triggers: [],
    });

    const nativeDb = NativeBunSqlite.deserialize(serialized);
    expect(nativeDb.query('PRAGMA integrity_check;').all()).toEqual([
      { integrity_check: 'ok' },
    ]);
    expect(
      (nativeDb.query('SELECT COUNT(*) AS c FROM items').get() as { c: number })
        .c,
    ).toBe(120);
    expect(
      nativeDb
        .query('SELECT id, LENGTH(body) AS len FROM items WHERE id = 11')
        .get(),
    ).toEqual({
      id: 11,
      len: 5000,
    });
    expect(
      nativeDb.query('SELECT * FROM v_items ORDER BY id').all().length,
    ).toBe(5);
    nativeDb.close();
  });
});
