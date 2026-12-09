import { afterAll, describe, expect, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL built-in scalar and date/time functions', () => {
  const dual = createDualDb(`
    CREATE TABLE fn_data (
      id INTEGER PRIMARY KEY,
      s TEXT,
      n REAL,
      dt TEXT
    );
    INSERT INTO fn_data (s, n, dt) VALUES
      ('  Hello World  ', 12.3456, '2026-12-09 14:35:22'),
      ('SQLite', -7.4, '1997-05-12'),
      ('abc', 0.0, '2000-01-01 00:00:00'),
      (NULL, NULL, NULL);
  `);

  afterAll(() => {
    dual.close();
  });

  test('COALESCE, IFNULL, NULLIF', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        COALESCE(s, 'fallback'),
        COALESCE(NULL, NULL, s, 'last'),
        IFNULL(n, -1),
        NULLIF(s, 'SQLite'),
        NULLIF(10, 10),
        NULLIF(10, 20)
      FROM fn_data
      ORDER BY id;
    `);
  });

  test('ABS and ROUND including negative half-away-from-zero', () => {
    dual.assertQueryMatches(
      `
      SELECT
        id,
        ABS(n),
        ABS(-42),
        ABS(NULL),
        ROUND(n),
        ROUND(n, 0),
        ROUND(n, 2),
        ROUND(123.456, 1),
        ROUND(-7.5),
        ROUND(7.5),
        ROUND(-1.25, 1),
        ROUND(1.25, 1)
      FROM fn_data
      ORDER BY id;
    `,
      { floatTolerance: 1e-9 }
    );
  });

  test('LOWER, UPPER, LENGTH, TRIM, SUBSTR, SUBSTRING including negative offsets', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        LOWER(s),
        UPPER(s),
        LENGTH(s),
        TRIM(s),
        SUBSTR(s, 1, 3),
        SUBSTR(s, 3),
        SUBSTRING('SQLite3', 2, 4),
        SUBSTR('SQLite3', -1),
        SUBSTR('SQLite3', -3, 2),
        SUBSTR('SQLite3', 0, 3),
        SUBSTR('SQLite3', 4, -2),
        SUBSTR('SQLite3', -2, -2)
      FROM fn_data
      ORDER BY id;
    `);
  });

  test('DATE, DATETIME, and STRFTIME including now', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        DATE(dt),
        DATETIME(dt),
        STRFTIME('%Y', dt),
        STRFTIME('%Y-%m-%d', dt),
        STRFTIME('%H:%M:%S', dt)
      FROM fn_data
      ORDER BY id;
    `);

    const [res] = dual.custom.exec(`
      SELECT DATE('now'), DATETIME('now'), STRFTIME('%Y', 'now');
    `);
    expect(res.values[0][0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.values[0][1]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(res.values[0][2]).toBe(String(new Date().getUTCFullYear()));
  });

  test('nested function compositions', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        UPPER(TRIM(COALESCE(s, 'none'))),
        LENGTH(LOWER(TRIM(COALESCE(s, '')))),
        ROUND(ABS(COALESCE(n, -1.234)), 1)
      FROM fn_data
      ORDER BY id;
    `);
  });
});
