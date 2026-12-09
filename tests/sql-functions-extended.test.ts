import { afterAll, describe, expect, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL extended scalar, math, string, date/time, and aggregate functions', () => {
  const dual = createDualDb(`
    CREATE TABLE ext_fn_data (
      id INTEGER PRIMARY KEY,
      grp TEXT,
      s TEXT,
      n REAL,
      dt TEXT,
      b BLOB
    );
    INSERT INTO ext_fn_data (grp, s, n, dt, b) VALUES
      ('A', '  Hello, World!  ', 12.75, '2026-12-09 14:35:22', X'41424344'),
      ('A', 'xxSQLitexx', -7.25, '2024-02-29 23:59:59', X'000102'),
      ('B', 'alpha_100%_beta', 0.0, '2000-01-15 08:00:00', X''),
      ('B', 'banana', 9.0, '2026-01-01', NULL),
      ('C', NULL, NULL, NULL, NULL);
  `);

  afterAll(() => {
    dual.close();
  });

  test('string functions: REPLACE, INSTR, LTRIM, RTRIM, TRIM(s, chars), CHAR, UNICODE, PRINTF, FORMAT', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        REPLACE('foo bar foo', 'foo', 'baz'),
        REPLACE(s, 'l', 'L'),
        INSTR('hello world', 'world'),
        INSTR('hello world', 'xyz'),
        INSTR(s, 'SQL'),
        LTRIM('   abc   '),
        RTRIM('   abc   '),
        LTRIM('xxabcxx', 'x'),
        RTRIM('xxabcxx', 'x'),
        TRIM('xyabcxy', 'xy'),
        CHAR(65, 66, 67),
        UNICODE('ABC'),
        UNICODE(''),
        UNICODE(NULL),
        PRINTF('%s:%d:%.2f', 'item', 42, 3.14159),
        FORMAT('%s-%04d', 'ID', 7)
      FROM ext_fn_data
      ORDER BY id;
    `);
  });

  test('GLOB, NOT GLOB, LIKE ... ESCAPE ..., and SUBSTR on BLOBs', () => {
    dual.assertQueryMatches(`
      SELECT id, s FROM ext_fn_data WHERE s GLOB '*SQL*' ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, s FROM ext_fn_data WHERE s NOT GLOB '*SQL*' ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, s FROM ext_fn_data WHERE s LIKE '%100!%%' ESCAPE '!' ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT
        id,
        HEX(SUBSTR(b, 2, 2)),
        HEX(SUBSTR(b, -2)),
        ('abc' GLOB 'a?c'),
        ('abc' GLOB 'A*'),
        (NULL GLOB '*'),
        (NULL NOT GLOB '*')
      FROM ext_fn_data
      ORDER BY id;
    `);
  });

  test('math functions and multi-argument scalar MIN/MAX', () => {
    dual.assertQueryMatches(
      `
      SELECT
        id,
        SIGN(n),
        SIGN(0),
        SIGN(NULL),
        MOD(17, 5),
        MOD(-17, 5),
        CEIL(n),
        CEILING(-2.3),
        FLOOR(n),
        FLOOR(-2.3),
        TRUNC(12.89),
        TRUNC(-12.89),
        POWER(2, 10),
        POW(9, 0.5),
        SQRT(16),
        EXP(1),
        LN(EXP(2)),
        LOG(100),
        LOG10(1000),
        LOG2(8),
        SIN(0),
        COS(0),
        TAN(0),
        PI(),
        MIN(10, 3, 25),
        MAX(10, 3, 25),
        MIN(10, NULL, 3)
      FROM ext_fn_data
      ORDER BY id;
    `,
      { floatTolerance: 1e-9 }
    );
  });

  test('date/time functions: TIME, UNIXEPOCH, JULIANDAY, modifiers, and CURRENT_* keywords', () => {
    dual.assertQueryMatches(
      `
      SELECT
        id,
        TIME(dt),
        UNIXEPOCH(dt),
        JULIANDAY('2000-01-01 12:00:00'),
        DATE(dt, '+1 day'),
        DATETIME(dt, '-2 hours'),
        DATE(dt, 'start of month'),
        DATE(dt, 'start of year'),
        DATE('2026-12-09', 'weekday 0'),
        DATETIME(1700000000, 'unixepoch')
      FROM ext_fn_data
      ORDER BY id;
    `,
      { floatTolerance: 1e-6 }
    );

    const [kwRes] = dual.custom.exec(`
      SELECT CURRENT_DATE, CURRENT_TIME, CURRENT_TIMESTAMP;
    `);
    expect(kwRes.values[0][0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(kwRes.values[0][1]).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(kwRes.values[0][2]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  test('utility and extended aggregates: IIF, LIKELY, UNLIKELY, TOTAL, GROUP_CONCAT', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        IIF(n > 0, 'pos', 'non-pos'),
        IIF(NULL, 'yes', 'no'),
        LIKELY(n > 0),
        UNLIKELY(n < 0)
      FROM ext_fn_data
      ORDER BY id;
    `);

    dual.assertQueryMatches(`
      SELECT
        grp,
        TOTAL(n),
        GROUP_CONCAT(s),
        GROUP_CONCAT(s, ' | '),
        GROUP_CONCAT(DISTINCT grp)
      FROM ext_fn_data
      GROUP BY grp
      ORDER BY grp;
    `);

    dual.assertQueryMatches(`
      SELECT TOTAL(n), GROUP_CONCAT(s)
      FROM ext_fn_data
      WHERE id = 999;
    `);
  });
});
