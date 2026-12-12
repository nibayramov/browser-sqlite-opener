import { afterAll, describe, expect, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL SELECT clauses, sorting, pagination, and compound queries', () => {
  const dual = createDualDb(`
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      category TEXT,
      name TEXT,
      price REAL,
      stock INTEGER
    );
    INSERT INTO products (category, name, price, stock) VALUES
      ('fruit', 'Apple', 1.5, 10),
      ('fruit', 'Banana', 0.8, 25),
      ('fruit', 'Cherry', 3.0, 5),
      ('veg', 'Carrot', 1.2, 15),
      ('veg', 'Broccoli', 2.0, NULL),
      ('bakery', 'Bread', 2.5, 8),
      ('bakery', 'Bagel', 1.5, 8);

    CREATE TABLE archived_products (
      id INTEGER PRIMARY KEY,
      category TEXT,
      name TEXT
    );
    INSERT INTO archived_products (category, name) VALUES
      ('fruit', 'Apple'),
      ('dairy', 'Milk');
  `);

  afterAll(() => {
    dual.close();
  });

  test('SELECT *, table.*, column aliases, and expressions', () => {
    dual.assertQueryMatches(`SELECT * FROM products ORDER BY id;`);
    dual.assertQueryMatches(
      `SELECT p.id, p.name AS product_name, p.price * 2 AS double_price FROM products p ORDER BY p.id;`,
    );
    const aliasStmt = dual.custom.query(
      `SELECT name n, price p FROM products ORDER BY id LIMIT 1;`,
    );
    expect(aliasStmt.columnNames).toEqual(['n', 'p']);
    expect(aliasStmt.values()).toEqual([['Apple', 1.5]]);
  });

  test('DISTINCT single and multi-column', () => {
    dual.assertQueryMatches(
      `SELECT DISTINCT category FROM products ORDER BY category ASC;`,
    );
    dual.assertQueryMatches(
      `SELECT DISTINCT price, stock FROM products ORDER BY price ASC, stock ASC;`,
    );
  });

  test('ORDER BY multi-column, ASC/DESC, NULLs, and alias/expression', () => {
    dual.assertQueryMatches(`
      SELECT id, category, price, stock
      FROM products
      ORDER BY category ASC, price DESC, id ASC;
    `);
    dual.assertQueryMatches(`
      SELECT id, stock FROM products ORDER BY stock ASC, id ASC;
    `);
    dual.assertQueryMatches(`
      SELECT id, stock FROM products ORDER BY stock DESC, id ASC;
    `);
    dual.assertQueryMatches(`
      SELECT id, price * COALESCE(stock, 0) AS inv_value
      FROM products
      ORDER BY inv_value DESC, id ASC;
    `);
  });

  test('LIMIT and OFFSET variations', () => {
    dual.assertQueryMatches(
      `SELECT id, name FROM products ORDER BY id LIMIT 3;`,
    );
    dual.assertQueryMatches(
      `SELECT id, name FROM products ORDER BY id LIMIT 3 OFFSET 2;`,
    );
    dual.assertQueryMatches(
      `SELECT id, name FROM products ORDER BY id LIMIT 2, 3;`,
    );
    dual.assertQueryMatches(
      `SELECT id, name FROM products ORDER BY id LIMIT 0;`,
    );
    dual.assertQueryMatches(
      `SELECT id, name FROM products ORDER BY id LIMIT 5 OFFSET 100;`,
    );
  });

  test('UNION and UNION ALL with ORDER BY and LIMIT', () => {
    dual.assertQueryMatches(`
      SELECT category, name FROM products
      UNION
      SELECT category, name FROM archived_products
      ORDER BY category ASC, name ASC;
    `);
    dual.assertQueryMatches(`
      SELECT category, name FROM products
      UNION ALL
      SELECT category, name FROM archived_products
      ORDER BY category ASC, name ASC
      LIMIT 5 OFFSET 1;
    `);
  });

  test('queries sqlite_master and sqlite_schema', () => {
    const masterVals = dual.custom
      .query(`
      SELECT type, name FROM sqlite_master WHERE type = 'table' ORDER BY name;
    `)
      .values();
    expect(masterVals).toEqual([
      ['table', 'archived_products'],
      ['table', 'products'],
    ]);
    const schemaVals = dual.custom
      .query(`
      SELECT name FROM sqlite_schema ORDER BY name;
    `)
      .values();
    expect(schemaVals).toEqual([['archived_products'], ['products']]);
  });
});
