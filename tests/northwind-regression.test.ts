import { Database as NativeBunSqlite } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from '../src/lib/sqlite/node';
import { loadPublicDbBytes, normalizeRows } from './helpers';

describe('Northwind real-world database regression suite', () => {
  const bytes = loadPublicDbBytes('northwind.db');
  const custom = Database.deserialize(bytes);
  const native = NativeBunSqlite.deserialize(bytes);

  afterAll(() => {
    custom.close();
    native.close();
  });

  function assertNorthwindMatches(sql: string) {
    const cVals = custom.query(sql).values() as unknown[][];
    const nVals = native.query(sql).values() as unknown[][];
    expect(normalizeRows(cVals)).toEqual(normalizeRows(nVals));
  }

  test('reads Northwind schema tables and views', () => {
    const rows = custom
      .query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
      .all() as { name: string }[];
    const names = rows.map((s) => s.name);
    expect(names).toContain('Orders');
    expect(names).toContain('Order Details');
    expect(names).toContain('Products');
    expect(names).toContain('Customers');
  });

  test('executes filtered, sorted, and paginated SELECT on Orders', () => {
    assertNorthwindMatches(`
      SELECT OrderID, CustomerID, ShipCountry, Freight
      FROM Orders
      WHERE ShipCountry IN ('Germany', 'France', 'Brazil') AND Freight > 50
      ORDER BY Freight DESC, OrderID ASC
      LIMIT 15 OFFSET 5;
    `);
  });

  test('executes multi-table JOIN with GROUP BY, HAVING, and ROUND', () => {
    assertNorthwindMatches(`
      SELECT
        c.CategoryName,
        COUNT(p.ProductID) AS product_count,
        ROUND(AVG(p.UnitPrice), 2) AS avg_price,
        MAX(p.UnitPrice) AS max_price
      FROM Categories c
      INNER JOIN Products p ON c.CategoryID = p.CategoryID
      GROUP BY c.CategoryName
      HAVING COUNT(p.ProductID) >= 5
      ORDER BY avg_price DESC, c.CategoryName ASC;
    `);
  });

  test('executes quoted table name "Order Details" with arithmetic aggregation', () => {
    assertNorthwindMatches(`
      SELECT
        od.OrderID,
        ROUND(SUM(od.UnitPrice * od.Quantity * (1 - od.Discount)), 2) AS order_total
      FROM "Order Details" od
      GROUP BY od.OrderID
      ORDER BY order_total DESC, od.OrderID ASC
      LIMIT 10;
    `);
  });

  test('executes fast-path COUNT(*) and MIN/MAX on Orders', () => {
    assertNorthwindMatches(`
      SELECT COUNT(*), MIN(OrderID), MAX(OrderID), ROUND(SUM(Freight), 2)
      FROM Orders;
    `);
  });
});
