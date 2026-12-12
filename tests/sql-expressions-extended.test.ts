import { describe, expect, test } from 'bun:test';
import { Database } from '../src/lib/sqlite/node';
import { createDualDb } from './helpers';

describe('SQL extended expressions: IS/IS NOT, bitwise, REGEXP, COLLATE, row values', () => {
  test('NULL-safe IS, IS NOT, IS DISTINCT FROM, IS NOT DISTINCT FROM', () => {
    const dual = createDualDb(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER);
      INSERT INTO t VALUES
        (1, 10, 10),
        (2, 10, 20),
        (3, 10, NULL),
        (4, NULL, 10),
        (5, NULL, NULL);
    `);

    dual.assertQueryMatches(`
      SELECT
        id,
        a IS b AS is_eq,
        a IS NOT b AS is_neq,
        a IS DISTINCT FROM b AS is_dist,
        a IS NOT DISTINCT FROM b AS is_ndist,
        a IS 10 AS is_10,
        a IS NOT 10 AS is_not_10,
        a IS NULL AS is_null,
        a IS NOT NULL AS is_not_null
      FROM t
      ORDER BY id
    `);

    dual.assertQueryMatches(`
      SELECT
        NULL IS NULL AS nn,
        NULL IS NOT NULL AS nnn,
        NULL IS 1 AS n1,
        NULL IS NOT 1 AS nn1,
        1 IS TRUE AS t1,
        0 IS FALSE AS f0,
        NULL IS TRUE AS nt,
        NULL IS NOT TRUE AS nnt
    `);

    dual.assertQueryMatches(`SELECT id FROM t WHERE a IS b ORDER BY id`);
    dual.assertQueryMatches(`SELECT id FROM t WHERE a IS NOT b ORDER BY id`);

    dual.close();
  });

  test('bitwise operators &, |, ~, <<, >> and operator precedence', () => {
    const dual = createDualDb(`
      CREATE TABLE bits (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER);
      INSERT INTO bits VALUES
        (1, 12, 10),
        (2, 1, 4),
        (3, 16, 2),
        (4, -16, 2),
        (5, 0, NULL);
    `);

    dual.assertQueryMatches(`
      SELECT
        id,
        a & b AS band,
        a | b AS bor,
        a << b AS shl,
        a >> b AS shr,
        ~a AS bnot,
        ~b AS bnot_b,
        (a | 2) & 3 AS combo,
        1 + 2 << 1 AS prec_add_shift,
        1 << 2 + 1 AS prec_shift_add
      FROM bits
      ORDER BY id
    `);

    dual.assertQueryMatches(`
      SELECT
        ~0 AS not_zero,
        ~5 AS not_five,
        1 << 4 AS shl4,
        16 >> 2 AS shr2,
        (1 | 2) & 3 AS masked,
        NULL & 5 AS null_and,
        5 | NULL AS null_or,
        ~NULL AS null_not
    `);

    dual.close();
  });

  test('REGEXP and NOT REGEXP operators', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT);
      INSERT INTO items VALUES
        (1, 'ABC-123'),
        (2, 'xyz-999'),
        (3, 'Hello World'),
        (4, NULL);
    `);

    expect(
      db
        .query(
          `SELECT id FROM items WHERE code REGEXP '^[A-Z]+-[0-9]+$' ORDER BY id`,
        )
        .values(),
    ).toEqual([[1]]);
    expect(
      db
        .query(
          `SELECT id FROM items WHERE code NOT REGEXP '^[A-Z]+-[0-9]+$' ORDER BY id`,
        )
        .values(),
    ).toEqual([[2], [3]]);
    expect(
      db
        .query(
          `SELECT 'abc' REGEXP 'b', 'abc' REGEXP '^b', NULL REGEXP 'a', 'a' REGEXP NULL`,
        )
        .values(),
    ).toEqual([[1, 0, null, null]]);

    db.close();
  });

  test('COLLATE NOCASE, BINARY, and RTRIM in expressions, ORDER BY, GROUP BY, and table columns', () => {
    const dual = createDualDb(`
      CREATE TABLE words (id INTEGER PRIMARY KEY, w TEXT);
      INSERT INTO words VALUES
        (1, 'apple'),
        (2, 'Banana'),
        (3, 'APPLE'),
        (4, 'banana  '),
        (5, 'cherry');
    `);

    // Expression-level COLLATE
    dual.assertQueryMatches(`
      SELECT
        'a' = 'A' COLLATE NOCASE AS nocase_eq,
        'a' = 'A' COLLATE BINARY AS bin_eq,
        'a  ' = 'a' COLLATE RTRIM AS rtrim_eq,
        'a  ' = 'a' COLLATE BINARY AS rtrim_bin,
        'a  ' = 'a' COLLATE NOCASE AS rtrim_nocase,
        'apple' < 'Banana' COLLATE NOCASE AS cmp_nocase,
        'apple' < 'Banana' COLLATE BINARY AS cmp_bin
    `);

    // WHERE with COLLATE
    dual.assertQueryMatches(
      `SELECT id FROM words WHERE w = 'apple' COLLATE NOCASE ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM words WHERE w = 'banana' COLLATE RTRIM ORDER BY id`,
    );

    // ORDER BY with COLLATE
    dual.assertQueryMatches(
      `SELECT id, w FROM words ORDER BY w COLLATE NOCASE ASC, id ASC`,
    );
    dual.assertQueryMatches(
      `SELECT id, w FROM words ORDER BY w COLLATE RTRIM ASC, id ASC`,
    );
    dual.assertQueryMatches(
      `SELECT id, w FROM words ORDER BY w COLLATE BINARY ASC, id ASC`,
    );

    // GROUP BY with COLLATE
    dual.assertQueryMatches(`
      SELECT LOWER(w) AS lw, COUNT(*) AS cnt
      FROM words
      GROUP BY w COLLATE NOCASE
      ORDER BY lw
    `);

    // Column-level COLLATE in CREATE TABLE
    dual.execBoth(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        username TEXT COLLATE NOCASE,
        tag TEXT COLLATE RTRIM
      );
      INSERT INTO users VALUES
        (1, 'Alice', 'dev  '),
        (2, 'alice', 'dev'),
        (3, 'Bob', 'ops');
    `);

    dual.assertQueryMatches(
      `SELECT id FROM users WHERE username = 'ALICE' ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM users WHERE tag = 'dev' ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT COUNT(*) FROM users GROUP BY username ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM users ORDER BY username ASC, id ASC`,
    );

    dual.close();
  });

  test('row-value tuple comparisons (=, !=, <, <=, >, >=, IS, IS NOT, IN, subquery)', () => {
    const dual = createDualDb(`
      CREATE TABLE pairs (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER);
      INSERT INTO pairs VALUES
        (1, 1, 2),
        (2, 1, 3),
        (3, 2, 1),
        (4, 1, NULL),
        (5, NULL, 2);

      CREATE TABLE targets (x INTEGER, y INTEGER);
      INSERT INTO targets VALUES (1, 2), (2, 1);
    `);

    dual.assertQueryMatches(`
      SELECT
        (1, 2) = (1, 2) AS eq1,
        (1, 2) = (1, 3) AS eq2,
        (1, 2) != (1, 3) AS neq1,
        (1, 2) < (1, 3) AS lt1,
        (1, 2) < (2, 0) AS lt2,
        (2, 0) < (1, 9) AS lt3,
        (1, 2) <= (1, 2) AS le1,
        (1, 3) > (1, 2) AS gt1,
        (1, 2) >= (1, 2) AS ge1,
        (1, NULL) = (1, 2) AS null_eq1,
        (1, NULL) = (2, 2) AS null_eq2,
        (1, NULL) IS (1, NULL) AS is_null_pair,
        (1, NULL) IS NOT (1, 2) AS is_not_null_pair
    `);

    dual.assertQueryMatches(
      `SELECT id FROM pairs WHERE (a, b) = (1, 2) ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM pairs WHERE (a, b) < (2, 0) ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM pairs WHERE (a, b) IN ((1, 2), (2, 1)) ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM pairs WHERE (a, b) NOT IN ((1, 2), (2, 1)) ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM pairs WHERE (a, b) IN (SELECT x, y FROM targets) ORDER BY id`,
    );
    dual.assertQueryMatches(
      `SELECT id FROM pairs WHERE (a, b) = (SELECT x, y FROM targets WHERE x = 2) ORDER BY id`,
    );

    dual.close();
  });
});
