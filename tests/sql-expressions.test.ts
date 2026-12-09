import { afterAll, describe, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL expressions, operators, and logic', () => {
  const dual = createDualDb(`
    CREATE TABLE expr_items (
      id INTEGER PRIMARY KEY,
      a INTEGER,
      b REAL,
      label TEXT,
      flag INTEGER
    );
    INSERT INTO expr_items (a, b, label, flag) VALUES
      (10, 2.5, 'alpha', 1),
      (20, 4.0, 'Beta', 0),
      (-5, 1.5, 'gamma_1', 1),
      (0, 0.0, '100% pass', 0),
      (NULL, 3.0, NULL, NULL);
  `);

  afterAll(() => {
    dual.close();
  });

  test('arithmetic operators and precedence', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        a + 5,
        a - 3,
        a * 2,
        a / 4.0,
        a % 3,
        -a,
        +a,
        2 + 3 * 4,
        (2 + 3) * 4,
        10 - 3 - 2
      FROM expr_items
      ORDER BY id;
    `);
  });

  test('string concatenation operator || with NULL propagation', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        label || '_suf',
        'pre_' || label,
        label || '-' || CAST(a AS TEXT),
        'a' || 'b' || 'c'
      FROM expr_items
      ORDER BY id;
    `);
  });

  test('comparison operators and IS NULL / IS NOT NULL', () => {
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE a > 5 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE a >= 10 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE a < 10 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE a <= 0 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE a != 10 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE a <> 20 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE a IS NULL ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE label IS NOT NULL ORDER BY id;
    `);
  });

  test('boolean logic with AND, OR, NOT including three-valued NULL logic', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        (flag = 1 AND a > 0) AS and_res,
        (flag = 1 OR a < 0) AS or_res,
        (a IS NULL OR a > 15) AS null_or_res,
        NOT (a = 10) AS not_res
      FROM expr_items
      ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT
        (NULL AND 0),
        (NULL AND 1),
        (NULL AND NULL),
        (NULL OR 1),
        (NULL OR 0),
        (NULL OR NULL),
        (NOT NULL);
    `);
    dual.assertQueryMatches(`
      SELECT id FROM expr_items WHERE NOT (a = 10 OR a IS NULL) ORDER BY id;
    `);
  });

  test('BETWEEN and NOT BETWEEN', () => {
    dual.assertQueryMatches(`
      SELECT id, a FROM expr_items WHERE a BETWEEN 0 AND 15 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, a FROM expr_items WHERE a NOT BETWEEN 0 AND 15 ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, label FROM expr_items WHERE label BETWEEN 'a' AND 'z' ORDER BY id;
    `);
  });

  test('LIKE and NOT LIKE with %, _, case insensitivity, and NULLs', () => {
    dual.assertQueryMatches(`
      SELECT id, label FROM expr_items WHERE label LIKE 'a%' ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, label FROM expr_items WHERE label LIKE 'beta' ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, label FROM expr_items WHERE label LIKE 'gamma__' ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, label FROM expr_items WHERE label NOT LIKE '%a%' ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT
        id,
        (label LIKE 'a%') AS like_res,
        (label NOT LIKE '%a%') AS not_like_res
      FROM expr_items
      ORDER BY id;
    `);
  });

  test('IN and NOT IN with value lists including NULL semantics', () => {
    dual.assertQueryMatches(`
      SELECT id, a FROM expr_items WHERE a IN (10, -5, 999) ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, a FROM expr_items WHERE a NOT IN (10, -5) ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, label FROM expr_items WHERE label IN ('alpha', 'Beta') ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT
        id,
        (a IN (10, NULL)) AS in_with_null,
        (a NOT IN (10, NULL)) AS not_in_with_null,
        (a IN ()) AS in_empty,
        (a NOT IN ()) AS not_in_empty
      FROM expr_items
      ORDER BY id;
    `);
  });

  test('searched and simple CASE WHEN ... THEN ... ELSE ... END expressions', () => {
    dual.assertQueryMatches(`
      SELECT
        id,
        CASE
          WHEN a IS NULL THEN 'missing'
          WHEN a < 0 THEN 'negative'
          WHEN a = 0 THEN 'zero'
          WHEN a <= 10 THEN 'small'
          ELSE 'large'
        END AS bucket,
        CASE
          WHEN flag = 1 THEN 'yes'
          WHEN flag = 0 THEN 'no'
          ELSE 'unknown'
        END AS flag_text,
        CASE WHEN flag = 99 THEN 'never' END AS no_else,
        CASE flag
          WHEN 1 THEN 'one'
          WHEN 0 THEN 'zero'
          WHEN NULL THEN 'should_not_match'
          ELSE 'other'
        END AS simple_case
      FROM expr_items
      ORDER BY id;
    `);
  });
});
