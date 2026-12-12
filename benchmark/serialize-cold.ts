import { Database as BunSqlite } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { Database } from '../src/lib/sqlite/node';

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function timeIt(
  fn: () => Uint8Array,
  warmup: number,
  iters: number,
): { ms: number; bytes: Uint8Array } {
  let last!: Uint8Array;
  for (let i = 0; i < warmup; i++) last = fn();
  const times: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    last = fn();
    times.push(performance.now() - t0);
  }
  return { ms: median(times), bytes: last };
}

function report(
  name: string,
  bunMs: number,
  customMs: number,
  bytes: Uint8Array,
  verifyTable: string,
  expectedCount: number,
) {
  const ratio = customMs / bunMs;
  const ratioStr =
    ratio >= 1
      ? `${ratio.toFixed(1)}x slower`
      : `${(1 / ratio).toFixed(1)}x faster`;
  const checkDb = BunSqlite.deserialize(bytes);
  const [[cnt]] = checkDb
    .query(`SELECT COUNT(*) FROM "${verifyTable}"`)
    .values() as [[number]];
  const [[integrity]] = checkDb.query('PRAGMA integrity_check').values() as [
    [string],
  ];
  checkDb.close();
  const ok = cnt === expectedCount && integrity === 'ok';
  console.log(
    `${name.padEnd(54)} | bun: ${bunMs.toFixed(2).padStart(7)} ms | custom: ${customMs.toFixed(2).padStart(7)} ms | ${ratioStr.padStart(12)} | ${(bytes.byteLength / 1024 / 1024).toFixed(2)} MB | ${ok ? 'OK' : `FAIL(cnt=${cnt},int=${integrity})`}`,
  );
}

// 1. Build 50k-row synthetic DB
const categories = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
const schemaBenchSql = `CREATE TABLE bench (id INTEGER PRIMARY KEY, cat TEXT, score REAL, label TEXT, active INTEGER);`;
const batch50kSqls: string[] = [];
for (let start = 1; start <= 50_000; start += 100) {
  const end = Math.min(start + 99, 50_000);
  const tuples: string[] = [];
  for (let i = start; i <= end; i++) {
    tuples.push(
      `(${i}, '${categories[i % 5]}', ${((i * 1.37) % 1000).toFixed(2)}, 'item_${i}', ${i % 2})`,
    );
  }
  batch50kSqls.push(
    `INSERT INTO bench (id, cat, score, label, active) VALUES ${tuples.join(',')};`,
  );
}

const bun50k = new BunSqlite(':memory:');
bun50k.exec(schemaBenchSql);
bun50k.exec('BEGIN');
for (const s of batch50kSqls) bun50k.exec(s);
bun50k.exec('COMMIT');
bun50k.exec('CREATE INDEX idx_bench_cat ON bench(cat)');

const custom50k = new Database(':memory:');
custom50k.exec(schemaBenchSql);
custom50k.exec('BEGIN');
for (const s of batch50kSqls) custom50k.exec(s);
custom50k.exec('COMMIT');
custom50k.exec('CREATE INDEX idx_bench_cat ON bench(cat)');

// 1a. Truly cold first-ever serialize() on freshly created 50k DB
{
  const t0 = performance.now();
  bun50k.serialize();
  const bFirstMs = performance.now() - t0;

  const t1 = performance.now();
  const cFirst = custom50k.serialize();
  const cFirstMs = performance.now() - t1;
  report(
    '50k DB: 1st-ever cold serialize (unwarmed)',
    bFirstMs,
    cFirstMs,
    cFirst,
    'bench',
    50_000,
  );
}

// 1b. Cold dirty-table serialize (mutate 1 row in bench before each serialize, timed excluding UPDATE)
{
  let k = 1;
  const bTimes: number[] = [];
  for (let i = 0; i < 6; i++) {
    bun50k.run(`UPDATE bench SET score = ${k++} WHERE id = 1`);
    const t0 = performance.now();
    bun50k.serialize();
    if (i >= 1) bTimes.push(performance.now() - t0);
  }
  const cTimes: number[] = [];
  let lastCustom!: Uint8Array;
  for (let i = 0; i < 6; i++) {
    custom50k.run(`UPDATE bench SET score = ${k++} WHERE id = 1`);
    const t0 = performance.now();
    lastCustom = custom50k.serialize();
    if (i >= 1) cTimes.push(performance.now() - t0);
  }
  report(
    '50k DB: Dirty-table serialize (1-row UPDATE)',
    median(bTimes),
    median(cTimes),
    lastCustom,
    'bench',
    50_000,
  );
}

// 1c. Warm cached-page reuse (clean serialize)
{
  const bRes = timeIt(() => bun50k.serialize(), 1, 5);
  const cRes = timeIt(() => custom50k.serialize(), 1, 5);
  report(
    '50k DB: Clean serialize (no table modified)',
    bRes.ms,
    cRes.ms,
    cRes.bytes,
    'bench',
    50_000,
  );
}

bun50k.close();
custom50k.close();

// 2. Northwind 24.7 MB
const northwindPath = new URL('../public/northwind.db', import.meta.url);
const nwBytes = new Uint8Array(readFileSync(northwindPath));

// 2a. Northwind: 1-row edit on tiny table (Categories, 8 rows) -> tests per-table page reuse on 24.7 MB DB
{
  const bunNw = BunSqlite.deserialize(nwBytes);
  const customNw = Database.deserialize(nwBytes);

  let k = 1;
  const bTimes: number[] = [];
  for (let i = 0; i < 4; i++) {
    bunNw.run(
      `UPDATE Categories SET Description = 'desc_${k++}' WHERE CategoryID = 1`,
    );
    const t0 = performance.now();
    bunNw.serialize();
    if (i >= 1) bTimes.push(performance.now() - t0);
  }

  const cTimes: number[] = [];
  let lastCustom!: Uint8Array;
  for (let i = 0; i < 4; i++) {
    customNw.run(
      `UPDATE Categories SET Description = 'desc_${k++}' WHERE CategoryID = 1`,
    );
    const t0 = performance.now();
    lastCustom = customNw.serialize();
    if (i >= 1) cTimes.push(performance.now() - t0);
  }
  report(
    'Northwind 24.7 MB: 1-row edit on Categories (8 rows)',
    median(bTimes),
    median(cTimes),
    lastCustom,
    'Order Details',
    609_283,
  );

  bunNw.close();
  customNw.close();
}

// 2b. Northwind: 1-row edit on huge table ("Order Details", 609k rows) -> full re-encode of largest table
{
  const bunNw = BunSqlite.deserialize(nwBytes);
  const customNw = Database.deserialize(nwBytes);

  let k = 1;
  const bTimes: number[] = [];
  for (let i = 0; i < 3; i++) {
    bunNw.run(
      `UPDATE "Order Details" SET Quantity = ${10 + (k++ % 5)} WHERE OrderID = 10248 AND ProductID = 11`,
    );
    const t0 = performance.now();
    bunNw.serialize();
    if (i >= 1) bTimes.push(performance.now() - t0);
  }

  const cTimes: number[] = [];
  let lastCustom!: Uint8Array;
  for (let i = 0; i < 3; i++) {
    customNw.run(
      `UPDATE "Order Details" SET Quantity = ${10 + (k++ % 5)} WHERE OrderID = 10248 AND ProductID = 11`,
    );
    const t0 = performance.now();
    lastCustom = customNw.serialize();
    if (i >= 1) cTimes.push(performance.now() - t0);
  }
  report(
    'Northwind 24.7 MB: 1-row edit on Order Details (609k)',
    median(bTimes),
    median(cTimes),
    lastCustom,
    'Order Details',
    609_283,
  );

  bunNw.close();
  customNw.close();
}
