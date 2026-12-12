import { afterAll, describe, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL aggregates, GROUP BY, and HAVING', () => {
  const dual = createDualDb(`
    CREATE TABLE sales (
      id INTEGER PRIMARY KEY,
      region TEXT,
      rep TEXT,
      amount REAL,
      qty INTEGER
    );
    INSERT INTO sales (region, rep, amount, qty) VALUES
      ('North', 'Ali', 100.0, 2),
      ('North', 'Ali', 150.0, 3),
      ('North', 'Sara', 200.0, 4),
      ('South', 'Ali', 50.0, 1),
      ('South', 'Veli', NULL, 5),
      ('East', 'Sara', 300.0, NULL);

    CREATE TABLE empty_tbl (
      id INTEGER PRIMARY KEY,
      val INTEGER
    );
  `);

  afterAll(() => {
    dual.close();
  });

  test('un-grouped aggregates COUNT, SUM, AVG, MIN, MAX', () => {
    dual.assertQueryMatches(
      `
      SELECT
        COUNT(*),
        COUNT(amount),
        COUNT(DISTINCT rep),
        SUM(amount),
        AVG(amount),
        MIN(amount),
        MAX(amount)
      FROM sales;
    `,
      { floatTolerance: 1e-9 },
    );
  });

  test('aggregates on empty table and all-NULL column', () => {
    dual.assertQueryMatches(`
      SELECT COUNT(*), COUNT(val), SUM(val), AVG(val), MIN(val), MAX(val)
      FROM empty_tbl;
    `);
    dual.assertQueryMatches(`
      SELECT COUNT(*), COUNT(amount), SUM(amount), AVG(amount), MIN(amount), MAX(amount)
      FROM sales
      WHERE region = 'South' AND rep = 'Veli';
    `);
  });

  test('GROUP BY single and multiple columns with ORDER BY', () => {
    dual.assertQueryMatches(
      `
      SELECT
        region,
        COUNT(*) AS cnt,
        COUNT(amount) AS non_null_cnt,
        SUM(amount) AS total_amt,
        ROUND(AVG(amount), 2) AS avg_amt,
        MIN(qty) AS min_qty,
        MAX(qty) AS max_qty
      FROM sales
      GROUP BY region
      ORDER BY region ASC;
    `,
      { floatTolerance: 1e-9 },
    );

    dual.assertQueryMatches(`
      SELECT region, rep, COUNT(*) AS cnt, SUM(COALESCE(amount, 0)) AS total
      FROM sales
      GROUP BY region, rep
      ORDER BY region ASC, rep ASC;
    `);
  });

  test('HAVING filters grouped results', () => {
    dual.assertQueryMatches(`
      SELECT region, COUNT(*) AS cnt, SUM(amount) AS total
      FROM sales
      GROUP BY region
      HAVING COUNT(*) >= 2 AND SUM(amount) > 100
      ORDER BY region;
    `);
    dual.assertQueryMatches(`
      SELECT rep, SUM(amount) AS total
      FROM sales
      WHERE region != 'East'
      GROUP BY rep
      HAVING SUM(amount) >= 100
      ORDER BY total DESC;
    `);
  });

  test('aggregates combined with JOIN', () => {
    dual.execBoth(`
      CREATE TABLE targets (region TEXT PRIMARY KEY, quota REAL);
      INSERT INTO targets VALUES ('North', 400.0), ('South', 100.0), ('East', 250.0);
    `);
    dual.assertQueryMatches(`
      SELECT t.region, t.quota, COALESCE(SUM(s.amount), 0) AS actual
      FROM targets t
      LEFT JOIN sales s ON t.region = s.region
      GROUP BY t.region, t.quota
      ORDER BY t.region;
    `);
  });
});
