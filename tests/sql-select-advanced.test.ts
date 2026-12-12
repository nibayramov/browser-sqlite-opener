import { describe, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL advanced SELECT: CTEs, derived tables, joins, set ops, VALUES, windows, FILTER', () => {
  test('CTEs: WITH, column lists, multiple CTEs, and WITH RECURSIVE', () => {
    const { assertQueryMatches, close } = createDualDb(`
      CREATE TABLE emp (id INTEGER PRIMARY KEY, name TEXT, manager_id INTEGER, dept TEXT, salary INTEGER);
      INSERT INTO emp VALUES
        (1, 'Alice', NULL, 'Exec', 200),
        (2, 'Bob', 1, 'Eng', 150),
        (3, 'Carol', 1, 'Sales', 140),
        (4, 'Dave', 2, 'Eng', 120),
        (5, 'Eve', 4, 'Eng', 100);
    `);

    try {
      // Simple CTE + multiple CTEs
      assertQueryMatches(
        `WITH eng AS (SELECT id, name, salary FROM emp WHERE dept = 'Eng'),
              high_eng AS (SELECT name, salary FROM eng WHERE salary >= 120)
         SELECT name, salary FROM high_eng ORDER BY salary DESC`,
      );

      // CTE with explicit column list
      assertQueryMatches(
        `WITH summary(d, total_sal) AS (
           SELECT dept, SUM(salary) FROM emp GROUP BY dept
         )
         SELECT d, total_sal FROM summary ORDER BY total_sal DESC`,
      );

      // Recursive CTE: number sequence
      assertQueryMatches(
        `WITH RECURSIVE cnt(x) AS (
           SELECT 1
           UNION ALL
           SELECT x + 1 FROM cnt WHERE x < 5
         )
         SELECT x FROM cnt`,
      );

      // Recursive CTE: org hierarchy with UNION ALL
      assertQueryMatches(
        `WITH RECURSIVE tree(id, name, lvl) AS (
           SELECT id, name, 0 FROM emp WHERE manager_id IS NULL
           UNION ALL
           SELECT e.id, e.name, t.lvl + 1
           FROM emp e
           JOIN tree t ON e.manager_id = t.id
         )
         SELECT id, name, lvl FROM tree ORDER BY lvl, id`,
      );
    } finally {
      close();
    }
  });

  test('Derived tables in FROM and JOIN', () => {
    const { assertQueryMatches, close } = createDualDb(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, cust_id INTEGER, amount INTEGER);
      CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
      INSERT INTO customers VALUES (1, 'Alice'), (2, 'Bob'), (3, 'Carol');
      INSERT INTO orders VALUES (10, 1, 50), (11, 1, 75), (12, 2, 30);
    `);

    try {
      assertQueryMatches(
        `SELECT sub.cust_id, sub.tot
         FROM (SELECT cust_id, SUM(amount) AS tot FROM orders GROUP BY cust_id) AS sub
         WHERE sub.tot > 40
         ORDER BY sub.cust_id`,
      );

      assertQueryMatches(
        `SELECT c.name, COALESCE(s.tot, 0) AS total
         FROM customers c
         LEFT JOIN (SELECT cust_id, SUM(amount) AS tot FROM orders GROUP BY cust_id) s
           ON c.id = s.cust_id
         ORDER BY c.id`,
      );
    } finally {
      close();
    }
  });

  test('Extended JOINs: CROSS, comma, NATURAL, RIGHT, FULL OUTER, and USING', () => {
    const { assertQueryMatches, close } = createDualDb(`
      CREATE TABLE t1 (id INTEGER, a TEXT);
      CREATE TABLE t2 (id INTEGER, b TEXT);
      INSERT INTO t1 VALUES (1, 'x1'), (2, 'x2');
      INSERT INTO t2 VALUES (2, 'y2'), (3, 'y3');
    `);

    try {
      // CROSS JOIN & comma join
      assertQueryMatches(
        `SELECT t1.id, t2.id AS id2 FROM t1 CROSS JOIN t2 ORDER BY t1.id, t2.id`,
      );
      assertQueryMatches(
        `SELECT t1.id, t2.id AS id2 FROM t1, t2 WHERE t1.id < t2.id ORDER BY t1.id, t2.id`,
      );

      // RIGHT JOIN and FULL OUTER JOIN
      assertQueryMatches(
        `SELECT t1.id AS id1, t1.a, t2.id AS id2, t2.b FROM t1 RIGHT JOIN t2 ON t1.id = t2.id ORDER BY t2.id`,
      );
      assertQueryMatches(
        `SELECT t1.id AS id1, t1.a, t2.id AS id2, t2.b
         FROM t1 FULL OUTER JOIN t2 ON t1.id = t2.id
         ORDER BY COALESCE(t1.id, t2.id)`,
      );

      // JOIN ... USING and NATURAL JOIN (including SELECT * column coalescing)
      assertQueryMatches(`SELECT * FROM t1 JOIN t2 USING (id) ORDER BY id`);
      assertQueryMatches(`SELECT * FROM t1 NATURAL JOIN t2 ORDER BY id`);
      assertQueryMatches(
        `SELECT * FROM t1 LEFT JOIN t2 USING (id) ORDER BY id`,
      );
    } finally {
      close();
    }
  });

  test('Set operations INTERSECT and EXCEPT, and standalone VALUES', () => {
    const { assertQueryMatches, close } = createDualDb(`
      CREATE TABLE a (v INTEGER);
      CREATE TABLE b (v INTEGER);
      INSERT INTO a VALUES (1), (2), (2), (3), (4);
      INSERT INTO b VALUES (2), (4), (5);
    `);

    try {
      assertQueryMatches(
        `SELECT v FROM a INTERSECT SELECT v FROM b ORDER BY v`,
      );
      assertQueryMatches(`SELECT v FROM a EXCEPT SELECT v FROM b ORDER BY v`);
      assertQueryMatches(`VALUES (1, 'one'), (2, 'two'), (3, 'three')`);
      assertQueryMatches(
        `SELECT column1 AS num, column2 AS lbl FROM (VALUES (10, 'a'), (20, 'b')) ORDER BY num DESC`,
      );
      assertQueryMatches(
        `WITH v(num, lbl) AS (VALUES (10, 'a'), (20, 'b')) SELECT * FROM v ORDER BY num DESC`,
      );
    } finally {
      close();
    }
  });

  test('Window functions: ranking, value, aggregates, frames, and named WINDOW', () => {
    const { assertQueryMatches, close } = createDualDb(`
      CREATE TABLE sales (id INTEGER PRIMARY KEY, dept TEXT, emp TEXT, amt INTEGER);
      INSERT INTO sales VALUES
        (1, 'A', 'Alice', 100),
        (2, 'A', 'Bob', 200),
        (3, 'A', 'Carol', 200),
        (4, 'A', 'Dave', 300),
        (5, 'B', 'Eve', 50),
        (6, 'B', 'Frank', 150);
    `);

    try {
      // ROW_NUMBER, RANK, DENSE_RANK, NTILE
      assertQueryMatches(
        `SELECT id, dept, amt,
                ROW_NUMBER() OVER (PARTITION BY dept ORDER BY amt DESC, id ASC) AS rn,
                RANK() OVER (PARTITION BY dept ORDER BY amt DESC) AS rnk,
                DENSE_RANK() OVER (PARTITION BY dept ORDER BY amt DESC) AS drnk,
                NTILE(2) OVER (PARTITION BY dept ORDER BY id) AS tile
         FROM sales
         ORDER BY id`,
      );

      // LAG, LEAD, FIRST_VALUE, LAST_VALUE, NTH_VALUE
      assertQueryMatches(
        `SELECT id, dept, amt,
                LAG(amt, 1, 0) OVER (PARTITION BY dept ORDER BY id) AS prev_amt,
                LEAD(amt, 1, -1) OVER (PARTITION BY dept ORDER BY id) AS next_amt,
                FIRST_VALUE(emp) OVER (PARTITION BY dept ORDER BY id) AS first_emp,
                LAST_VALUE(emp) OVER (PARTITION BY dept ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS last_emp,
                NTH_VALUE(emp, 2) OVER (PARTITION BY dept ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS second_emp
         FROM sales
         ORDER BY id`,
      );

      // Running sum & sliding window frame + named WINDOW
      assertQueryMatches(
        `SELECT id, dept, amt,
                SUM(amt) OVER w AS running_sum,
                SUM(amt) OVER (PARTITION BY dept ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS sliding_sum,
                COUNT(*) OVER (PARTITION BY dept) AS dept_cnt
         FROM sales
         WINDOW w AS (PARTITION BY dept ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
         ORDER BY id`,
      );
    } finally {
      close();
    }
  });

  test('Aggregate FILTER (WHERE ...) clause', () => {
    const { assertQueryMatches, close } = createDualDb(`
      CREATE TABLE tx (id INTEGER PRIMARY KEY, cat TEXT, kind TEXT, amt INTEGER);
      INSERT INTO tx VALUES
        (1, 'Food', 'debit', 10),
        (2, 'Food', 'credit', 25),
        (3, 'Food', 'debit', 15),
        (4, 'Tech', 'debit', 100);
    `);

    try {
      assertQueryMatches(
        `SELECT cat,
                COUNT(*) AS total_cnt,
                COUNT(*) FILTER (WHERE kind = 'debit') AS debit_cnt,
                SUM(amt) FILTER (WHERE kind = 'debit') AS debit_sum,
                COALESCE(SUM(amt) FILTER (WHERE kind = 'credit'), 0) AS credit_sum
         FROM tx
         GROUP BY cat
         ORDER BY cat`,
      );

      // Un-grouped FILTER
      assertQueryMatches(
        `SELECT COUNT(*) FILTER (WHERE amt >= 20) AS big_cnt,
                SUM(amt) FILTER (WHERE cat = 'Food') AS food_sum
         FROM tx`,
      );
    } finally {
      close();
    }
  });
});
