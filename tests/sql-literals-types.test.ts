import { afterAll, describe, expect, test } from 'bun:test';
import { createDualDb, verifyRoundTripIntegrity } from './helpers';

describe('SQL literals, BLOBs, CAST, and type affinity', () => {
  const dual = createDualDb(`
    CREATE TABLE affinity_test (
      id INTEGER PRIMARY KEY,
      c_int INTEGER,
      c_real REAL,
      c_num NUMERIC,
      c_text TEXT,
      c_blob BLOB,
      c_none
    );
    INSERT INTO affinity_test (c_int, c_real, c_num, c_text, c_blob, c_none) VALUES
      ('42', '3.5', '100', 12345, X'48656C6C6F', '99'),
      (7, 2.5, '42.75', 3.14, x'000102ff', 42),
      ('not_num', 'not_real', 'abc', NULL, ZEROBLOB(3), X'DEADBEEF'),
      (NULL, NULL, NULL, 'O''Reilly', X'', NULL);
  `);

  afterAll(() => {
    dual.close();
  });

  test('numeric, string, NULL, and BLOB literals match native SQLite', () => {
    dual.assertQueryMatches(`
      SELECT
        0, -1, 42, 3.14159, -0.5,
        1e3, 2.5e-2, 1E+5, -3.5e2, .5e2,
        '', 'hello', 'it''s escaped',
        NULL,
        X'', X'00', X'414243', x'deadbeef';
    `);
  });

  test('applies column type affinity on INSERT and reports TYPEOF', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        c_int, TYPEOF(c_int),
        c_real, TYPEOF(c_real),
        c_num, TYPEOF(c_num),
        c_text, TYPEOF(c_text),
        HEX(c_blob), TYPEOF(c_blob),
        c_none, TYPEOF(c_none)
      FROM affinity_test
      ORDER BY id ASC;
    `);
  });

  test('supports CAST to INTEGER, REAL, NUMERIC, TEXT, and BLOB', () => {
    dual.assertQueryMatches(`
      SELECT
        CAST('42' AS INTEGER),
        CAST('42.9' AS INTEGER),
        CAST('abc' AS INTEGER),
        CAST(NULL AS INTEGER),
        CAST('3.5' AS REAL),
        CAST('12.5' AS NUMERIC),
        CAST('10' AS NUMERIC),
        CAST(123 AS TEXT),
        CAST(3.5 AS TEXT),
        CAST(X'4869' AS TEXT),
        HEX(CAST('Hi' AS BLOB)),
        HEX(CAST(123 AS BLOB)),
        CAST(NULL AS BLOB);
    `);
  });

  test('supports HEX, ZEROBLOB, QUOTE, and LENGTH on BLOBs and strings', () => {
    dual.assertQueryMatches(`
      SELECT
        HEX('ABC'),
        HEX(X'000F10FF'),
        HEX(ZEROBLOB(4)),
        LENGTH(ZEROBLOB(5)),
        LENGTH('hello'),
        QUOTE(NULL),
        QUOTE(42),
        QUOTE(3.5),
        QUOTE('O''Reilly'),
        QUOTE(X'0102AB');
    `);
  });

  test('compares and sorts BLOBs byte-by-byte and updates with affinity coercion', () => {
    dual.execBoth(`
      UPDATE affinity_test
      SET c_int = '999', c_text = 888
      WHERE c_blob = X'48656C6C6F';
    `);
    dual.assertQueryMatches(`
      SELECT id, c_int, TYPEOF(c_int), c_text, TYPEOF(c_text)
      FROM affinity_test
      WHERE c_blob = X'48656C6C6F';
    `);
    dual.assertQueryMatches(`
      SELECT id, HEX(c_blob)
      FROM affinity_test
      WHERE c_blob IS NOT NULL
      ORDER BY c_blob ASC, id ASC;
    `);

    const nativeRt = verifyRoundTripIntegrity(dual.custom);
    const rtRows = nativeRt
      .query(
        'SELECT id, c_int, c_text, HEX(c_blob) AS h FROM affinity_test ORDER BY id',
      )
      .all();
    expect(rtRows.length).toBe(4);
    nativeRt.close();
  });
});
