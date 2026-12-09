import { afterAll, describe, expect, test } from 'bun:test';
import { Database as NativeBunSqlite } from 'bun:sqlite';
import { CustomSqliteDatabase } from '../src/lib/sqlite/engine/database';
import { createEmptyDatabase } from '../src/lib/sqlite/sqliteEngine';
import { loadPublicDbBytes } from './helpers';

function normalizeParityValue(v: unknown): unknown {
  if (v === undefined) return null;
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return `BLOB(${v.byteLength})`;
  }
  if (typeof v === 'number') {
    if (Object.is(v, -0)) return '-0';
    if (Number.isNaN(v)) return 'NaN';
    return Math.round(v * 1e6) / 1e6;
  }
  return v;
}

function normalizeParityRows(rows: unknown[][]): unknown[][] {
  return rows.map((row) => row.map(normalizeParityValue));
}

describe('SQLite3 differential parity suite (CustomSqliteDatabase vs bun:sqlite)', () => {
  const memCustom = createEmptyDatabase();
  const memNative = new NativeBunSqlite(':memory:');

  afterAll(() => {
    memCustom.close();
    memNative.close();
  });

  function assertSqlMatches(sql: string) {
    const customRows = normalizeParityRows(memCustom.exec(sql)[0]?.values ?? []);
    const nativeRows = normalizeParityRows(memNative.query(sql).values() as unknown[][]);
    expect(customRows).toEqual(nativeRows);
  }

  describe('arithmetic, unary operators, modulo, and CAST coercion', () => {
    const queries = [
      `SELECT 'a' + 'b'`,
      `SELECT '10' + '20'`,
      `SELECT '10abc' + 5`,
      `SELECT 'abc' * 5`,
      `SELECT 'abc' - 5`,
      `SELECT 'abc' / 5`,
      `SELECT 5 / 'abc'`,
      `SELECT 5.5 % 2`,
      `SELECT -5.5 % 2`,
      `SELECT 5 % 0.5`,
      `SELECT -5 % 5`,
      `SELECT +'abc'`,
      `SELECT -'abc'`,
      `SELECT +42, -0`,
      `SELECT CAST('123.7abc' AS NUMERIC)`,
      `SELECT CAST('123.7abc' AS INTEGER)`,
      `SELECT CAST('123.7abc' AS REAL)`,
      `SELECT CAST('abc' AS NUMERIC)`,
      `SELECT CAST('abc' AS INTEGER)`,
      `SELECT CAST('abc' AS REAL)`,
      `SELECT CAST(NULL AS INTEGER)`,
      `SELECT CAST(NULL AS NUMERIC)`,
    ];

    for (const sql of queries) {
      test(`matches bun:sqlite for: ${sql}`, () => {
        assertSqlMatches(sql);
      });
    }

    test('compiled row expressions match bun:sqlite on table columns', () => {
      const setup = `
        CREATE TABLE arith_t (id INTEGER PRIMARY KEY, txt TEXT, num REAL);
        INSERT INTO arith_t VALUES (1, 'abc', 5.5), (2, '10abc', -5.5), (3, '20', 0.5), (4, NULL, 2);
      `;
      memCustom.exec(setup);
      memNative.exec(setup);

      assertSqlMatches(`
        SELECT
          id,
          txt + 5,
          txt - 5,
          txt * 2,
          5.0 / txt,
          +txt,
          -txt,
          num % 2,
          5 % num,
          ABS(txt),
          ROUND(txt, 2),
          CAST(txt AS NUMERIC)
        FROM arith_t
        ORDER BY id
      `);
    });
  });

  describe('scalar and math extension functions', () => {
    const queries = [
      `SELECT ABS('abc'), ABS('-42.5abc'), ABS(NULL)`,
      `SELECT ROUND('abc'), ROUND('3.14159', 2), ROUND(-2.5), ROUND(2.5), ROUND(NULL)`,
      `SELECT CEIL('abc'), FLOOR('abc'), TRUNC('abc'), MOD('abc', 2), SIGN('abc')`,
      `SELECT CEIL('3.2abc'), FLOOR('3.8abc'), TRUNC('-3.8abc')`,
      `SELECT CEIL('3.2'), FLOOR('3.8'), TRUNC('-3.8'), MOD('5.5', '2'), POWER('2', '3'), SQRT('9')`,
      `SELECT POWER('abc', 2), SQRT('abc'), EXP('abc'), LN('abc'), LOG10('abc'), LOG2('abc'), SIN('abc'), COS('abc'), TAN('abc')`,
      `SELECT SQRT(-1), LN(0), LN(-1), LOG10(0), MOD(5, 0)`,
      `SELECT COALESCE(NULL, 'a', 'b'), IFNULL(NULL, 42), NULLIF(5, 5), NULLIF(5, 6), IIF(1, 'yes', 'no'), IIF(0, 'yes', 'no'), IIF(NULL, 'yes', 'no')`,
      `SELECT SUBSTR('abcdef', 0, 3), SUBSTR('abcdef', -3, 2), SUBSTR('abcdef', 2, -1), SUBSTR('abcdef', 10, 2)`,
      `SELECT INSTR('abcabc', 'bc'), INSTR('abc', ''), INSTR('abc', 'z')`,
      `SELECT REPLACE('aabbcc', 'b', 'X'), REPLACE('abc', '', 'X')`,
      `SELECT TRIM('  hi  '), LTRIM('xxhi', 'x'), RTRIM('hixx', 'x')`,
      `SELECT TYPEOF(NULL), TYPEOF(1), TYPEOF(1.5), TYPEOF('hi'), TYPEOF(X'0102')`,
      `SELECT printf('%d %s %.2f', 42, 'hi', 3.14159)`,
      `SELECT UPPER('abc'), LOWER('ABC'), LENGTH('hello'), LENGTH(X'010203')`,
    ];

    for (const sql of queries) {
      test(`matches bun:sqlite for: ${sql}`, () => {
        assertSqlMatches(sql);
      });
    }
  });

  describe('aggregates, window functions, and table-less WHERE filtering', () => {
    test('table-less SELECT with WHERE 0 returns 0 rows and aggregates return SQLite defaults', () => {
      assertSqlMatches(`SELECT 1 AS v WHERE 0`);
      assertSqlMatches(`SELECT 1 AS v WHERE 1`);
      assertSqlMatches(`SELECT SUM(v), AVG(v), TOTAL(v), MIN(v), MAX(v), COUNT(v), COUNT(*) FROM (SELECT 1 AS v WHERE 0)`);
    });

    test('SUM, AVG, TOTAL coerce non-numeric text to 0 across ungrouped, GROUP BY, and window paths', () => {
      assertSqlMatches(`
        SELECT SUM(v), AVG(v), TOTAL(v), COUNT(v), COUNT(*)
        FROM (SELECT 'abc' AS v UNION ALL SELECT '10' UNION ALL SELECT NULL)
      `);

      assertSqlMatches(`
        SELECT g, SUM(v), AVG(v), TOTAL(v), COUNT(v)
        FROM (
          SELECT 'a' AS g, 'bad' AS v
          UNION ALL SELECT 'a', '20'
          UNION ALL SELECT 'b', 'bad'
          UNION ALL SELECT 'c', NULL
        )
        GROUP BY g
        ORDER BY g
      `);

      assertSqlMatches(`
        SELECT
          id,
          v,
          SUM(v) OVER (ORDER BY id),
          AVG(v) OVER (ORDER BY id),
          TOTAL(v) OVER (ORDER BY id),
          SUM(v) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)
        FROM (
          SELECT 1 AS id, 'abc' AS v
          UNION ALL SELECT 2, '10'
          UNION ALL SELECT 3, NULL
          UNION ALL SELECT 4, '5'
        )
        ORDER BY id
      `);
    });

    test('single-table streaming aggregate path coerces non-numeric text to 0', () => {
      const setup = `
        CREATE TABLE agg_t (grp TEXT, val TEXT);
        INSERT INTO agg_t VALUES ('x', 'bad'), ('x', '15'), ('y', 'nope'), ('y', NULL);
      `;
      memCustom.exec(setup);
      memNative.exec(setup);

      assertSqlMatches(`SELECT SUM(val), AVG(val), TOTAL(val), COUNT(val), COUNT(*) FROM agg_t`);
      assertSqlMatches(`SELECT grp, SUM(val), AVG(val), COUNT(val) FROM agg_t GROUP BY grp ORDER BY grp`);
    });
  });

  describe('Northwind all-views parity & serialization integrity', () => {
    const raw = loadPublicDbBytes('northwind.db');
    const nwCustom = new CustomSqliteDatabase(raw);
    const nwNative = NativeBunSqlite.deserialize(raw);

    afterAll(() => {
      nwCustom.close();
      nwNative.close();
    });

    const unorderedGroupViews = new Set([
      'Category Sales for 2016',
      'Product Sales for 2016',
      'Sales by Category',
    ]);

    test('all 17 Northwind views match bun:sqlite via both exec() and readTablePageFast()', () => {
      const views = (nwNative
        .query(`SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name`)
        .values() as [string][]).map(([name]) => name);

      expect(views.length).toBe(17);

      for (const viewName of views) {
        if (unorderedGroupViews.has(viewName)) {
          const nativeAll = normalizeParityRows(nwNative.query(`SELECT * FROM "${viewName}"`).values() as unknown[][])
            .map((r) => JSON.stringify(r))
            .sort();
          const customAll = normalizeParityRows(nwCustom.exec(`SELECT * FROM "${viewName}"`)[0]?.values ?? [])
            .map((r) => JSON.stringify(r))
            .sort();
          expect(customAll).toEqual(nativeAll);

          const page = nwCustom.readTablePageFast(viewName, 0, 20);
          expect(page).not.toBeNull();
          expect(page!.rows.length).toBe(Math.min(20, nativeAll.length));
        } else {
          const nativeRows = normalizeParityRows(
            nwNative.query(`SELECT * FROM "${viewName}" LIMIT 20`).values() as unknown[][]
          );
          const customRows = normalizeParityRows(
            nwCustom.exec(`SELECT * FROM "${viewName}" LIMIT 20`)[0]?.values ?? []
          );
          const page = nwCustom.readTablePageFast(viewName, 0, 20);
          expect(page).not.toBeNull();
          const pageRows = normalizeParityRows(page!.rows);

          expect(customRows).toEqual(nativeRows);
          expect(pageRows).toEqual(nativeRows);
        }
      }
    });

    test('Invoices view returns valid Salesperson names (no NaN or 0)', () => {
      const res = nwCustom.exec(`SELECT Salesperson FROM Invoices LIMIT 10`)[0];
      expect(res.values.length).toBe(10);
      for (const [salesperson] of res.values) {
        expect(typeof salesperson).toBe('string');
        expect((salesperson as string).trim().length).toBeGreaterThan(2);
      }
    });

    test('mutating Northwind tables with diverse PK/BLOB layouts passes PRAGMA integrity_check', () => {
      const mutations = [
        `UPDATE Customers SET City = 'Baku' WHERE CustomerID = 'ALFKI'`,
        `UPDATE Employees SET Title = 'Lead' WHERE EmployeeID = 1`,
        `UPDATE Orders SET ShipCity = 'Baku' WHERE OrderID = 10248`,
        `UPDATE Territories SET TerritoryDescription = 'Test' WHERE TerritoryID = '01581'`,
        `UPDATE "Order Details" SET Quantity = 99 WHERE OrderID = 10248 AND ProductID = 11`,
      ];

      for (const sql of mutations) {
        const db = new CustomSqliteDatabase(raw);
        db.exec(sql);
        const serialized = db.serialize();
        db.close();

        const checkDb = NativeBunSqlite.deserialize(serialized);
        const integrity = checkDb.query('PRAGMA integrity_check').values();
        checkDb.close();
        expect(integrity).toEqual([['ok']]);
      }
    });
  });
});
