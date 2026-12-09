import { readFileSync } from 'node:fs';
import { Database as BunSqlite } from 'bun:sqlite';
import { CustomSqliteDatabase } from '../src/lib/sqlite/engine/database';

interface BenchResult {
  category: string;
  name: string;
  bunMs: number;
  customMs: number;
  ratio: number;
  iters: number;
  rows: number;
  match: boolean;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function timeIt(fn: () => unknown, warmup: number, iters: number): { ms: number; lastResult: unknown } {
  let lastResult: unknown;
  for (let i = 0; i < warmup; i++) {
    lastResult = fn();
  }
  const times: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    lastResult = fn();
    times.push(performance.now() - t0);
  }
  return { ms: median(times), lastResult };
}

const results: BenchResult[] = [];

function record(
  category: string,
  name: string,
  bunMs: number,
  customMs: number,
  iters: number,
  rows: number,
  match: boolean
) {
  const ratio = bunMs > 0 ? customMs / bunMs : 0;
  results.push({ category, name, bunMs, customMs, ratio, iters, rows, match });
  const ratioStr = ratio >= 1 ? `${ratio.toFixed(1)}x slower` : `${(1 / ratio).toFixed(1)}x faster`;
  console.log(
    `[${category}] ${name.padEnd(46)} | bun: ${bunMs.toFixed(2).padStart(8)} ms | custom: ${customMs
      .toFixed(2)
      .padStart(9)} ms | ${ratioStr.padStart(14)} | rows=${rows} ${match ? 'OK' : 'DIFF!'}`
  );
}

const northwindPath = new URL('../public/northwind.db', import.meta.url);
console.log(`Bun version: ${Bun.version}`);
console.log('Loading public/northwind.db...');
const nwBytes = new Uint8Array(readFileSync(northwindPath));

// Inspect Northwind table counts first
{
  const b = BunSqlite.deserialize(nwBytes);
  const tables = b
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .values() as [string][];
  const counts = tables.map(([t]) => {
    const [[c]] = b.query(`SELECT COUNT(*) FROM "${t}"`).values() as [[number]];
    return `${t}: ${c.toLocaleString()}`;
  });
  console.log('Northwind tables:', counts.join(', '));
  b.close();
}

console.log('\n--- Running Benchmarks ---\n');

// ============================================================================
// 1. NORTHWIND — COLD & STARTUP
// ============================================================================
{
  const bRes = timeIt(
    () => {
      const db = BunSqlite.deserialize(nwBytes);
      db.close();
      return 1;
    },
    1,
    5
  );
  const cRes = timeIt(
    () => {
      const db = new CustomSqliteDatabase(nwBytes);
      db.close();
      return 1;
    },
    1,
    5
  );
  record('Northwind Cold', 'Open/parse 24.7 MB DB from Uint8Array', bRes.ms, cRes.ms, 5, 0, true);
}

{
  const sql = 'SELECT COUNT(*) FROM "Order Details"';
  const bRes = timeIt(
    () => {
      const db = BunSqlite.deserialize(nwBytes);
      const v = db.query(sql).values();
      db.close();
      return v;
    },
    1,
    3
  );
  const cRes = timeIt(
    () => {
      const db = new CustomSqliteDatabase(nwBytes);
      const [r] = db.exec(sql);
      db.close();
      return r.values;
    },
    1,
    3
  );
  const bv = bRes.lastResult as unknown[][];
  const cv = cRes.lastResult as unknown[][];
  record('Northwind Cold', 'Cold COUNT(*) on "Order Details"', bRes.ms, cRes.ms, 3, Number(bv[0][0]), bv[0][0] === cv[0][0]);
}

{
  const sql = 'SELECT * FROM "Order Details" LIMIT 50 OFFSET 0';
  const bRes = timeIt(
    () => {
      const db = BunSqlite.deserialize(nwBytes);
      const v = db.query(sql).values();
      db.close();
      return v;
    },
    1,
    3
  );
  const cRes = timeIt(
    () => {
      const db = new CustomSqliteDatabase(nwBytes);
      const [r] = db.exec(sql);
      db.close();
      return r.values;
    },
    1,
    3
  );
  const bv = bRes.lastResult as unknown[][];
  const cv = cRes.lastResult as unknown[][];
  record('Northwind Cold', 'Cold LIMIT 50 OFFSET 0 on "Order Details"', bRes.ms, cRes.ms, 3, bv.length, bv.length === cv.length);
}

{
  const sql = 'SELECT * FROM "Order Details" LIMIT 50 OFFSET 50000';
  const bRes = timeIt(
    () => {
      const db = BunSqlite.deserialize(nwBytes);
      const v = db.query(sql).values();
      db.close();
      return v;
    },
    1,
    3
  );
  const cRes = timeIt(
    () => {
      const db = new CustomSqliteDatabase(nwBytes);
      const [r] = db.exec(sql);
      db.close();
      return r.values;
    },
    1,
    3
  );
  const bv = bRes.lastResult as unknown[][];
  const cv = cRes.lastResult as unknown[][];
  record('Northwind Cold', 'Cold LIMIT 50 OFFSET 50000 on "Order Details"', bRes.ms, cRes.ms, 3, bv.length, bv.length === cv.length);
}

// ============================================================================
// 2. NORTHWIND — WARM QUERIES
// ============================================================================
const bunNw = BunSqlite.deserialize(nwBytes);
const customNw = new CustomSqliteDatabase(nwBytes);

function benchNorthwindQuery(name: string, sql: string, iters = 5, warmup = 1) {
  const bRes = timeIt(() => bunNw.query(sql).values(), warmup, iters);
  const cRes = timeIt(() => customNw.exec(sql)[0].values, warmup, iters);
  const bv = bRes.lastResult as unknown[][];
  const cv = cRes.lastResult as unknown[][];
  const match = bv.length === cv.length;
  record('Northwind Warm', name, bRes.ms, cRes.ms, iters, bv.length, match);
}

benchNorthwindQuery(
  'COUNT(*) on "Order Details" (warm)',
  'SELECT COUNT(*) FROM "Order Details"',
  10
);

benchNorthwindQuery(
  'WHERE selective (UnitPrice > 100) on OD',
  'SELECT OrderID, ProductID, UnitPrice, Quantity FROM "Order Details" WHERE UnitPrice > 100',
  5
);

benchNorthwindQuery(
  'WHERE broad (Quantity >= 20) on OD',
  'SELECT OrderID, ProductID, Quantity FROM "Order Details" WHERE Quantity >= 20',
  3
);

benchNorthwindQuery(
  'ORDER BY UnitPrice DESC LIMIT 50 (Top-K) on OD',
  'SELECT OrderID, ProductID, UnitPrice, Quantity FROM "Order Details" ORDER BY UnitPrice DESC, OrderID ASC LIMIT 50',
  3
);

benchNorthwindQuery(
  'GROUP BY ProductID (low-card agg) on OD',
  'SELECT ProductID, COUNT(*), SUM(Quantity), ROUND(AVG(UnitPrice), 2), MIN(UnitPrice), MAX(UnitPrice) FROM "Order Details" GROUP BY ProductID ORDER BY ProductID',
  3
);

benchNorthwindQuery(
  'GROUP BY OrderID (high-card) + LIMIT 20 on OD',
  'SELECT OrderID, COUNT(*) AS cnt, ROUND(SUM(UnitPrice * Quantity * (1 - Discount)), 2) AS total FROM "Order Details" GROUP BY OrderID ORDER BY total DESC, OrderID ASC LIMIT 20',
  3
);

benchNorthwindQuery(
  '2-way JOIN Orders x OD + GROUP BY ShipCountry',
  `SELECT o.ShipCountry, COUNT(*) AS lines, ROUND(SUM(od.UnitPrice * od.Quantity), 2) AS rev
   FROM Orders o
   INNER JOIN "Order Details" od ON o.OrderID = od.OrderID
   GROUP BY o.ShipCountry
   ORDER BY rev DESC`,
  3
);

benchNorthwindQuery(
  '3-way JOIN Customers x Orders x OD + GROUP BY',
  `SELECT c.Country, COUNT(DISTINCT o.OrderID) AS orders, ROUND(SUM(od.UnitPrice * od.Quantity), 2) AS rev
   FROM Customers c
   INNER JOIN Orders o ON c.CustomerID = o.CustomerID
   INNER JOIN "Order Details" od ON o.OrderID = od.OrderID
   GROUP BY c.Country
   ORDER BY rev DESC
   LIMIT 15`,
  3
);

benchNorthwindQuery(
  'LIKE "%a%" text scan on Orders',
  `SELECT OrderID, ShipName, ShipCity FROM Orders WHERE ShipName LIKE '%a%' AND ShipCountry = 'Germany'`,
  5
);

benchNorthwindQuery(
  'SELECT DISTINCT ShipCountry, ShipCity on Orders',
  'SELECT DISTINCT ShipCountry, ShipCity FROM Orders ORDER BY ShipCountry, ShipCity',
  5
);

benchNorthwindQuery(
  'Subquery IN (SELECT ...) Orders -> Customers',
  `SELECT OrderID, CustomerID, Freight FROM Orders
   WHERE CustomerID IN (SELECT CustomerID FROM Customers WHERE Country IN ('Germany', 'France', 'USA'))
   ORDER BY Freight DESC LIMIT 50`,
  5
);

benchNorthwindQuery(
  'Window ROW_NUMBER() PARTITION BY ShipCountry',
  `SELECT OrderID, ShipCountry, Freight,
          ROW_NUMBER() OVER (PARTITION BY ShipCountry ORDER BY Freight DESC, OrderID ASC) AS rn
   FROM Orders
   LIMIT 200`,
  3
);

benchNorthwindQuery(
  'CTE + GROUP BY + HAVING on Orders',
  `WITH high_freight AS (
     SELECT CustomerID, ShipCountry, Freight FROM Orders WHERE Freight > 50
   )
   SELECT ShipCountry, COUNT(*) AS cnt, ROUND(AVG(Freight), 2) AS avg_f
   FROM high_freight
   GROUP BY ShipCountry
   HAVING COUNT(*) > 100
   ORDER BY avg_f DESC`,
  5
);

bunNw.close();
customNw.close();

// ============================================================================
// 3. HEAVY SYNTHETIC WORKLOAD — WRITES, INDEXES, UPDATES, DELETES, SERIALIZE
// ============================================================================
const categories = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];

// 3a. Bulk INSERT 10,000 rows via prepared statement in a transaction
{
  const N = 10_000;
  const schemaSql = `CREATE TABLE bench (id INTEGER PRIMARY KEY, cat TEXT, score REAL, label TEXT, active INTEGER);`;

  const bRes = timeIt(
    () => {
      const db = new BunSqlite(':memory:');
      db.exec(schemaSql);
      const stmt = db.prepare('INSERT INTO bench (id, cat, score, label, active) VALUES (?, ?, ?, ?, ?)');
      const tx = db.transaction(() => {
        for (let i = 1; i <= N; i++) {
          stmt.run(i, categories[i % 5], (i * 1.37) % 1000, `item_${i}`, i % 2);
        }
      });
      tx();
      db.close();
      return N;
    },
    1,
    3
  );

  const cRes = timeIt(
    () => {
      const db = CustomSqliteDatabase.createEmpty();
      db.exec(schemaSql);
      const stmt = db.prepare('INSERT INTO bench (id, cat, score, label, active) VALUES (?, ?, ?, ?, ?)');
      const tx = db.transaction(() => {
        for (let i = 1; i <= N; i++) {
          stmt.run(i, categories[i % 5], (i * 1.37) % 1000, `item_${i}`, i % 2);
        }
      });
      tx();
      db.close();
      return N;
    },
    1,
    3
  );

  record('Synthetic Write', 'Bulk INSERT 10k rows (prepared stmt in tx)', bRes.ms, cRes.ms, 3, N, true);
}

// 3b. Bulk INSERT 50,000 rows via batched multi-row INSERT (100 rows/stmt) in tx
function buildBatchedInsertSqls(totalRows: number, batchSize = 100): string[] {
  const sqls: string[] = [];
  for (let start = 1; start <= totalRows; start += batchSize) {
    const end = Math.min(start + batchSize - 1, totalRows);
    const tuples: string[] = [];
    for (let i = start; i <= end; i++) {
      tuples.push(`(${i}, '${categories[i % 5]}', ${((i * 1.37) % 1000).toFixed(2)}, 'item_${i}', ${i % 2})`);
    }
    sqls.push(`INSERT INTO bench (id, cat, score, label, active) VALUES ${tuples.join(',')};`);
  }
  return sqls;
}

const batch50kSqls = buildBatchedInsertSqls(50_000, 100);
const schemaBenchSql = `CREATE TABLE bench (id INTEGER PRIMARY KEY, cat TEXT, score REAL, label TEXT, active INTEGER);`;

{
  const bRes = timeIt(
    () => {
      const db = new BunSqlite(':memory:');
      db.exec(schemaBenchSql);
      db.exec('BEGIN');
      for (const s of batch50kSqls) db.exec(s);
      db.exec('COMMIT');
      db.close();
      return 50_000;
    },
    1,
    3
  );

  const cRes = timeIt(
    () => {
      const db = CustomSqliteDatabase.createEmpty();
      db.exec(schemaBenchSql);
      db.exec('BEGIN');
      for (const s of batch50kSqls) db.exec(s);
      db.exec('COMMIT');
      db.close();
      return 50_000;
    },
    1,
    3
  );

  record('Synthetic Write', 'Bulk INSERT 50k rows (batched 100/stmt in tx)', bRes.ms, cRes.ms, 3, 50_000, true);
}

// Build a persistent 50k-row DB for point lookup, update, delete, serialize, and expression tests
const bun50k = new BunSqlite(':memory:');
bun50k.exec(schemaBenchSql);
bun50k.exec('BEGIN');
for (const s of batch50kSqls) bun50k.exec(s);
bun50k.exec('COMMIT');
bun50k.exec('CREATE INDEX idx_bench_cat ON bench(cat)');

const custom50k = CustomSqliteDatabase.createEmpty();
custom50k.exec(schemaBenchSql);
custom50k.exec('BEGIN');
for (const s of batch50kSqls) custom50k.exec(s);
custom50k.exec('COMMIT');
custom50k.exec('CREATE INDEX idx_bench_cat ON bench(cat)');

// 3c. 1,000 PK point lookups
{
  const lookupIds = Array.from({ length: 1000 }, (_, i) => ((i * 97) % 50_000) + 1);
  const bStmt = bun50k.prepare('SELECT id, cat, score FROM bench WHERE id = ?');
  const cStmt = custom50k.prepare('SELECT id, cat, score FROM bench WHERE id = ?');

  const bRes = timeIt(
    () => {
      let sum = 0;
      for (const id of lookupIds) {
        const r = bStmt.get(id) as { id: number } | null;
        if (r) sum += r.id;
      }
      return sum;
    },
    1,
    3
  );

  const cRes = timeIt(
    () => {
      let sum = 0;
      for (const id of lookupIds) {
        const r = cStmt.get(id) as { id: number } | null;
        if (r) sum += r.id;
      }
      return sum;
    },
    1,
    3
  );

  record('Synthetic Read', '1,000 PK point lookups on 50k-row table', bRes.ms, cRes.ms, 3, 1000, bRes.lastResult === cRes.lastResult);
}

// 3d. Expression & scalar function stress over 50k rows
{
  const sql = `
    SELECT cat,
           COUNT(*) AS cnt,
           ROUND(SUM(CASE WHEN active = 1 THEN score * 1.15 ELSE score * 0.85 END), 2) AS weighted,
           MAX(LENGTH(UPPER(label))) AS max_len
    FROM bench
    GROUP BY cat
    ORDER BY weighted DESC
  `;
  const bRes = timeIt(() => bun50k.query(sql).values(), 1, 5);
  const cRes = timeIt(() => custom50k.exec(sql)[0].values, 1, 5);
  record(
    'Synthetic Read',
    '50k-row CASE + math + string funcs + GROUP BY',
    bRes.ms,
    cRes.ms,
    5,
    (bRes.lastResult as unknown[][]).length,
    (bRes.lastResult as unknown[][]).length === (cRes.lastResult as unknown[][]).length
  );
}

// 3e. Serialize 50,000-row database to Uint8Array
{
  const bRes = timeIt(() => bun50k.serialize(), 1, 3);
  const cRes = timeIt(() => {
    custom50k.isDirty = true;
    return custom50k.exportBytes();
  }, 1, 3);
  const bSize = (bRes.lastResult as Uint8Array).byteLength;
  const cSize = (cRes.lastResult as Uint8Array).byteLength;
  record('Synthetic Write', `Serialize 50k-row DB (${(cSize / 1024 / 1024).toFixed(1)} MB)`, bRes.ms, cRes.ms, 3, 50_000, bSize > 0 && cSize > 0);
}

// 3f. Bulk UPDATE 10,000 rows (1/5 of 50k)
{
  const sql = `UPDATE bench SET score = ROUND(score + 1.5, 2) WHERE cat = 'alpha'`;
  const bRes = timeIt(() => bun50k.run(sql).changes, 1, 5);
  const cRes = timeIt(() => custom50k.run(sql).changes, 1, 5);
  record('Synthetic Write', 'Bulk UPDATE 10k rows (out of 50k)', bRes.ms, cRes.ms, 5, Number(bRes.lastResult), bRes.lastResult === cRes.lastResult);
}

// 3g. Bulk DELETE 10,000 rows (fresh copy per iter via ROLLBACK)
{
  const bRes = timeIt(
    () => {
      bun50k.exec('BEGIN');
      const res = bun50k.run('DELETE FROM bench WHERE id > 40000');
      bun50k.exec('ROLLBACK');
      return res.changes;
    },
    1,
    3
  );
  const cRes = timeIt(
    () => {
      custom50k.exec('BEGIN');
      const res = custom50k.run('DELETE FROM bench WHERE id > 40000');
      custom50k.exec('ROLLBACK');
      return res.changes;
    },
    1,
    3
  );
  record('Synthetic Write', 'Bulk DELETE 10k rows + ROLLBACK (on 50k)', bRes.ms, cRes.ms, 3, Number(bRes.lastResult), bRes.lastResult === cRes.lastResult);
}

bun50k.close();
custom50k.close();

// ============================================================================
// 4. SYNTHETIC ANALYTICAL WORKLOAD (20k orders x 2k users x 500 products)
// ============================================================================
{
  const setupSqls: string[] = [
    'CREATE TABLE users (id INTEGER PRIMARY KEY, region TEXT, tier TEXT);',
    'CREATE TABLE products (id INTEGER PRIMARY KEY, category TEXT, price REAL);',
    'CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, product_id INTEGER, qty INTEGER, day INTEGER);',
  ];

  // Users (2,000)
  const regions = ['EU', 'US', 'APAC', 'LATAM'];
  const tiers = ['free', 'pro', 'enterprise'];
  for (let s = 1; s <= 2000; s += 200) {
    const vals: string[] = [];
    for (let i = s; i < s + 200; i++) {
      vals.push(`(${i}, '${regions[i % 4]}', '${tiers[i % 3]}')`);
    }
    setupSqls.push(`INSERT INTO users VALUES ${vals.join(',')};`);
  }

  // Products (500)
  const pCats = ['hardware', 'software', 'services', 'accessories', 'cloud'];
  for (let s = 1; s <= 500; s += 100) {
    const vals: string[] = [];
    for (let i = s; i < s + 100; i++) {
      vals.push(`(${i}, '${pCats[i % 5]}', ${(10 + (i % 90) * 3.5).toFixed(2)})`);
    }
    setupSqls.push(`INSERT INTO products VALUES ${vals.join(',')};`);
  }

  // Orders (20,000)
  for (let s = 1; s <= 20_000; s += 200) {
    const vals: string[] = [];
    for (let i = s; i < s + 200; i++) {
      vals.push(`(${i}, ${(i % 2000) + 1}, ${(i % 500) + 1}, ${(i % 10) + 1}, ${(i % 365) + 1})`);
    }
    setupSqls.push(`INSERT INTO orders VALUES ${vals.join(',')};`);
  }

  const bunAn = new BunSqlite(':memory:');
  bunAn.exec('BEGIN');
  for (const s of setupSqls) bunAn.exec(s);
  bunAn.exec('COMMIT');

  const customAn = CustomSqliteDatabase.createEmpty();
  customAn.exec('BEGIN');
  for (const s of setupSqls) customAn.exec(s);
  customAn.exec('COMMIT');

  // 4a. 3-way JOIN + GROUP BY + HAVING + ORDER BY
  const joinSql = `
    SELECT u.region, p.category, COUNT(*) AS orders, ROUND(SUM(o.qty * p.price), 2) AS revenue
    FROM orders o
    INNER JOIN users u ON o.user_id = u.id
    INNER JOIN products p ON o.product_id = p.id
    WHERE u.tier != 'free'
    GROUP BY u.region, p.category
    HAVING COUNT(*) > 100
    ORDER BY revenue DESC
  `;
  {
    const bRes = timeIt(() => bunAn.query(joinSql).values(), 1, 5);
    const cRes = timeIt(() => customAn.exec(joinSql)[0].values, 1, 5);
    record(
      'Analytics',
      '3-way JOIN (20k x 2k x 500) + GROUP BY',
      bRes.ms,
      cRes.ms,
      5,
      (bRes.lastResult as unknown[][]).length,
      (bRes.lastResult as unknown[][]).length === (cRes.lastResult as unknown[][]).length
    );
  }

  // 4b. Window running SUM over 20k orders partitioned by user_id
  const winSql = `
    SELECT id, user_id, day,
           SUM(qty) OVER (PARTITION BY user_id ORDER BY day ASC, id ASC) AS running_qty
    FROM orders
    LIMIT 500
  `;
  {
    const bRes = timeIt(() => bunAn.query(winSql).values(), 1, 3);
    const cRes = timeIt(() => customAn.exec(winSql)[0].values, 1, 3);
    record(
      'Analytics',
      'Window running SUM() over 20k rows (2k parts)',
      bRes.ms,
      cRes.ms,
      3,
      (bRes.lastResult as unknown[][]).length,
      (bRes.lastResult as unknown[][]).length === (cRes.lastResult as unknown[][]).length
    );
  }

  bunAn.close();
  customAn.close();
}

// Summary stats
console.log('\n=== SUMMARY ===');
const slowerRatios = results.map((r) => r.ratio).filter((r) => r > 0);
const geoMean = Math.exp(slowerRatios.reduce((a, b) => a + Math.log(b), 0) / slowerRatios.length);
const fastest = results.reduce((a, b) => (a.ratio < b.ratio ? a : b));
const slowest = results.reduce((a, b) => (a.ratio > b.ratio ? a : b));
const allMatch = results.every((r) => r.match);

console.log(`Total benchmarks: ${results.length} | All row counts matched: ${allMatch}`);
console.log(`Geometric mean ratio (custom / bun:sqlite): ${geoMean.toFixed(1)}x`);
console.log(`Best case for custom:  ${fastest.name} (${fastest.ratio.toFixed(2)}x)`);
console.log(`Worst case for custom: ${slowest.name} (${slowest.ratio.toFixed(1)}x)`);
