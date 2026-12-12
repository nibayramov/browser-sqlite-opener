![sqlite-ts-engine — Pure TypeScript SQLite 3 Binary Engine](./docs/images/hero-banner.svg)

[Quick Start](#quick-start) · [Why sqlite-ts-engine](#why-sqlite-ts-engine) · [API Reference](#bunsqlite-api-reference) · [Persistence](#persistence-adapters) · [Benchmarks](#benchmarks-vs-bunsqlite) · [Architecture](#architecture) · [SQL Coverage](#sql-coverage)

**`sqlite-ts-engine`** is a zero-dependency, pure TypeScript SQLite 3 binary engine with a drop-in **`bun:sqlite`-compatible API**. It reads and writes standard `.sqlite` / `.db` binary files directly in TypeScript — no WebAssembly, no native C++ addons, no `node-gyp`, and no runtime-specific binaries.

Run the exact same `bun:sqlite` code across **Node.js**, **Bun**, **Deno**, **Edge runtimes**, and **browsers** (main thread or Web Workers with OPFS / IndexedDB).

## Why sqlite-ts-engine

- **Drop-in `bun:sqlite` API**: `Database`, `Statement`, `SQLiteError`, `constants`, `query()`, `prepare()`, `run()`, `exec()`, `transaction()` (`.deferred`, `.immediate`, `.exclusive`), `function()`, `aggregate()`, `onInsert` / `onUpdate` / `onDelete`, `as(Class)`, `safeIntegers`, `strict`, `serialize()`, `deserialize()`, and `Symbol.dispose`.
- **100% Standard SQLite 3 Binary Compatibility**: Opens real SQLite 3 `.db` files lazily (zero-copy B-Tree page scanning) and writes valid SQLite 3 binaries verified with native `PRAGMA integrity_check = ok`. Round-trips cleanly with native `sqlite3` and `bun:sqlite` in both directions.
- **Zero WASM, Zero Native Toolchains**: Ships as ~149 KB gzipped pure ESM TypeScript. No `.wasm` asset hosting, no COOP/COEP headers required for basic use, and instant cold startup (`0.06 ms` to open a 24.7 MB database).
- **Fast Execution & Incremental 4 KB Page Patching**: Compiled expression evaluator, hash joins, Top-K heaps, secondary & composite index range scans, per-table dirty tracking, and in-place 4 KB leaf-page patching.
- **Built-In Server & Browser Persistence**: Atomic filesystem writes + 4 KB random-access `pwrite` + advisory `.lock` files on Node/Bun/Deno, and OPFS / Web Worker `FileSystemSyncAccessHandle` / IndexedDB + Web Locks in browsers.

## Quick Start

### Install

```bash
bun add sqlite-ts-engine
# or
npm install sqlite-ts-engine
```

### Drop-In Replacement for `bun:sqlite`

Swap a single import line to run `bun:sqlite` code anywhere:

```ts
// Before (Bun-only native binding):
// import { Database } from "bun:sqlite";

// After (pure TypeScript — works in Node, Bun, Deno, Edge, and Browsers):
import { Database } from 'sqlite-ts-engine';

const db = new Database(':memory:', { strict: true });

db.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    role TEXT DEFAULT 'member',
    score REAL DEFAULT 0
  );
  CREATE INDEX idx_users_role_score ON users (role, score);
`);

const insert = db.prepare(
  'INSERT INTO users (name, role, score) VALUES ($name, $role, $score)',
);
const seedUsers = db.transaction(
  (rows: Array<{ name: string; role: string; score: number }>) => {
    for (const row of rows) {
      insert.run(row);
    }
  },
);

seedUsers([
  { name: 'Ada', role: 'admin', score: 98.5 },
  { name: 'Grace', role: 'admin', score: 95.0 },
  { name: 'Linus', role: 'member', score: 91.2 },
]);

const topAdmins = db
  .query<
    { id: number; name: string; score: number },
    [{ role: string; minScore: number }]
  >(
    'SELECT id, name, score FROM users WHERE role = $role AND score >= $minScore ORDER BY score DESC',
  )
  .all({ role: 'admin', minScore: 90 });

console.log(topAdmins);
// [ { id: 1, name: "Ada", score: 98.5 }, { id: 2, name: "Grace", score: 95 } ]

// Export a valid SQLite 3 binary buffer readable by native sqlite3 / bun:sqlite
const bytes: Uint8Array = db.serialize();
db.close();
```

## Package Entrypoints

`sqlite-ts-engine` provides three tree-shakable ESM entrypoints with full TypeScript declarations:

| Entrypoint                 | Size (Gzipped) | Target                     | Included Capabilities                                                                                                                                                     |
| -------------------------- | -------------: | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sqlite-ts-engine`         |        ~149 KB | Universal (Any JS runtime) | `Database`, `Statement`, `SQLiteError`, `constants`, `PersistentSqliteDatabase`, `serialize()` / `deserialize()`                                                          |
| `sqlite-ts-engine/node`    |        ~150 KB | Node.js, Bun, Deno         | Everything in core + automatic sync file hooks for `new Database("app.db")`, `NodeFileStorageAdapter`, `openFileDatabase`, `openFileDatabaseSync`, `saveFileDatabaseSync` |
| `sqlite-ts-engine/browser` |        ~151 KB | Browsers & Web Workers     | Everything in core + `OpfsStorageAdapter`, `OpfsSyncStorageAdapter`, `IndexedDbStorageAdapter`, `createBrowserStorageAdapter`, `openBrowserDatabase`                      |

## `bun:sqlite` API Reference

### Opening & Deserializing Databases

```ts
import { Database, constants } from 'sqlite-ts-engine';

// In-memory databases
const mem1 = new Database();
const mem2 = new Database(':memory:');
const mem3 = Database.open(':memory:', { strict: true, safeIntegers: false });

// Open from existing SQLite 3 bytes (Uint8Array / ArrayBuffer / Buffer)
const fromDisk = Database.deserialize(sqliteBytes);
const readOnly = Database.deserialize(sqliteBytes, { readonly: true });

// Bitmask flags from sqlite3.h constants are supported identically to bun:sqlite
const flagged = new Database(
  ':memory:',
  constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE,
);
```

### Prepared Statements, Caching & Execution Modes

- `db.query(sql)` — Compiles and caches the `Statement` in an LRU cache (`Database.MAX_QUERY_CACHE_SIZE`). Call `db.clearQueryCache()` to flush.
- `db.prepare(sql, initialParams?)` — Compiles an uncached `Statement` (ideal for one-off or custom-lifecycle queries).
- `db.run(sql, ...params)` / `db.exec(sql, ...params)` — Executes one or more SQL statements and returns `{ changes, lastInsertRowid }`.

```ts
const stmt = db.query('SELECT id, name FROM users WHERE id = ?');

stmt.all(1); // [{ id: 1, name: "Ada" }]
stmt.get(1); // { id: 1, name: "Ada" } | null
stmt.values(1); // [[1, "Ada"]]
stmt.raw(1); // [[Uint8Array, Uint8Array]]
for (const row of stmt.iterate(1)) {
  /* lazy iterator */
}

// Statement metadata
stmt.columnNames; // ["id", "name"]
stmt.columnTypes; // ["INTEGER", "TEXT"]
stmt.declaredTypes; // ["INTEGER", "TEXT"]
stmt.paramsCount; // 1
stmt.reader; // true
stmt.readonly; // true
```

### Parameter Binding & `strict` Mode

Supports positional (`?`, `?1`) and named (`$name`, `:name`, `@name`) placeholders, plus `ArrayBuffer`, `TypedArray`, and `DataView` BLOB bindings.

```ts
// Default mode: prefixed keys ($id, :id, @id)
db.query('SELECT * FROM users WHERE id = $id').get({ $id: 1 });

// Strict mode: bare keys allowed, throws on missing parameters
const strictDb = new Database(':memory:', { strict: true });
strictDb.query('SELECT $a + $b AS sum').get({ a: 10, b: 32 }); // { sum: 42 }
```

### Hydrating Class Instances (`stmt.as(Class)`)

Maps query rows directly onto class prototypes without invoking the constructor, matching `bun:sqlite`:

```ts
class User {
  id!: number;
  name!: string;
  label() {
    return `${this.name} (#${this.id})`;
  }
}

const users = db.query('SELECT id, name FROM users').as(User).all();
console.log(users[0].label()); // "Ada (#1)"
```

### 64-Bit Safe Integers (`BigInt`)

Enable at the `Database` level or per `Statement`:

```ts
const db = new Database(':memory:', { safeIntegers: true });
const row = db.query('SELECT 9007199254740993 AS big').get() as { big: bigint };
// row.big === 9007199254740993n

// Or toggle per statement:
const stmt = db.prepare('SELECT id FROM users').safeIntegers(true);
```

### Transactions & Nested Savepoints

Transactions automatically commit on return, roll back on thrown errors, and use nested `SAVEPOINT`s when called recursively:

```ts
const transfer = db.transaction(
  (fromId: number, toId: number, amount: number) => {
    db.run(
      'UPDATE accounts SET balance = balance - ? WHERE id = ?',
      amount,
      fromId,
    );
    db.run(
      'UPDATE accounts SET balance = balance + ? WHERE id = ?',
      amount,
      toId,
    );
  },
);

transfer(1, 2, 100); // DEFERRED (default)
transfer.deferred(1, 2, 100); // BEGIN DEFERRED
transfer.immediate(1, 2, 100); // BEGIN IMMEDIATE
transfer.exclusive(1, 2, 100); // BEGIN EXCLUSIVE
```

### Custom Scalar, Aggregate & Window Functions

```ts
// Scalar function (supports arity overloading, varargs, deterministic, safeIntegers)
db.function('slugify', { deterministic: true }, (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
);

// Aggregate & Window function (with optional inverse for sliding window frames)
db.aggregate('sum_squares', {
  start: 0,
  step: (acc: number, x: number) => acc + x * x,
  inverse: (acc: number, x: number) => acc - x * x,
  result: (acc: number) => acc,
});
```

### Row Change Hooks & Resource Disposal

```ts
db.onInsert = (database, table, rowid, schema) => {
  console.log(`Inserted row ${rowid} into ${schema}.${table}`);
};
db.onUpdate = (database, table, rowid) => {
  /* ... */
};
db.onDelete = (database, table, rowid) => {
  /* ... */
};

// Explicit Resource Management (TC39 `using`)
{
  using tempDb = new Database(':memory:');
  using stmt = tempDb.prepare('SELECT 1');
  stmt.get();
} // automatically finalized and closed
```

## Persistence Adapters

### Server: Node.js, Bun & Deno (`sqlite-ts-engine/node`)

#### Option A: Synchronous File-Backed `Database` (Exact `bun:sqlite` Ergonomics)

Importing `sqlite-ts-engine/node` automatically registers synchronous filesystem hooks so `new Database("app.db")` loads from and persists to disk atomically:

```ts
import { Database } from 'sqlite-ts-engine/node';

const db = new Database('./data/app.db', { create: true });
db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
db.run('INSERT OR REPLACE INTO kv VALUES (?, ?)', 'theme', 'dark');
db.close();
```

#### Option B: Async Persistent Database with 4 KB Page-Level Writes & Advisory Locking

For larger files, `openFileDatabase` uses incremental 4 KB random-access `pwrite` (`savePages`) with an exclusive `.lock` file and optional debounced auto-save:

```ts
import { openFileDatabase } from 'sqlite-ts-engine/node';

const pdb = await openFileDatabase('./data/app.db', {
  create: true,
  autoSave: true,
  autoSaveDebounceMs: 100,
});

pdb.run('UPDATE users SET score = score + 1 WHERE id = ?', 1);
await pdb.save(); // writes only modified 4 KB pages via pwrite + fsync
await pdb.close();
```

### Browser: OPFS, Web Workers & IndexedDB (`sqlite-ts-engine/browser`)

`openBrowserDatabase` automatically selects **Origin Private File System (OPFS)** when available and falls back to **IndexedDB**, coordinating writes across tabs with the **Web Locks API**.

```ts
import { openBrowserDatabase } from 'sqlite-ts-engine/browser';

// Main thread (OPFS with automatic IndexedDB fallback)
const db = await openBrowserDatabase('local-app.sqlite', {
  autoSave: true,
  autoSaveDebounceMs: 150,
});

db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT)');
db.run('INSERT INTO notes (body) VALUES (?)', 'Persisted locally in OPFS');
await db.save();
await db.close();
```

Inside a **Dedicated Web Worker**, pass `prefer: "opfs-sync"` to use `FileSystemSyncAccessHandle` for true random-access 4 KB page-level writes:

```ts
import { openBrowserDatabase } from 'sqlite-ts-engine/browser';

const workerDb = await openBrowserDatabase('local-app.sqlite', {
  prefer: 'opfs-sync',
});
```

## Benchmarks vs `bun:sqlite`

Benchmarked against Bun's native C `bun:sqlite` (`Bun 1.4.5`, Apple M1, macOS arm64) on the 24.7 MB Northwind database (`Order Details`: 609,283 rows; `Orders`: 16,282 rows) plus 50k-row synthetic write, lookup, and secondary index suites. Every single benchmark asserts exact row-count parity with `bun:sqlite` (**33 / 33 matched**).

![Query Benchmarks vs bun:sqlite](./docs/images/benchmark-queries.svg)

### Memory & Binary Serialization

![Memory and Serialization Benchmarks](./docs/images/benchmark-memory-serialize.svg)

### Key Highlights & Trade-Offs

| Category         | Benchmark                              | `bun:sqlite` | `sqlite-ts-engine` |            Result |
| ---------------- | -------------------------------------- | -----------: | -----------------: | ----------------: |
| Cold Open        | Open/parse 24.7 MB Northwind DB        |      0.89 ms |            0.06 ms |  **15.2x faster** |
| Cold Read        | `COUNT(*)` on 609k `Order Details`     |      3.37 ms |            0.26 ms |  **13.0x faster** |
| Aggregation      | `GROUP BY ProductID` (609k rows)       |    191.96 ms |           27.36 ms |   **7.0x faster** |
| Multi-Join       | 2-way `JOIN Orders x Order Details`    |    206.37 ms |           31.99 ms |   **6.5x faster** |
| Multi-Join       | 3-way `JOIN Customers x Orders x OD`   |    337.88 ms |           89.17 ms |   **3.8x faster** |
| Bulk Write       | `INSERT` 50k rows (batched tx)         |     27.32 ms |           13.43 ms |   **2.0x faster** |
| Point Lookup     | 1,000 PK lookups on 50k rows           |      0.63 ms |            0.29 ms |   **2.2x faster** |
| Secondary Index  | Moderate range scan (5k of 50k rows)   |      1.70 ms |            0.24 ms |   **7.1x faster** |
| Memory           | Peak JS heap on 24.7 MB lazy open      |     47.12 MB |            0.03 MB | **Lower JS heap** |
| Incremental Save | 1-row edit on 609k-row `Order Details` |      2.21 ms |            0.88 ms |   **2.5x faster** |
| Cold Serialize   | 1st-ever unwarmed serialize of 50k DB  |      0.42 ms |           33.27 ms |  **79.4x slower** |

See [docs/benchmarks.md](./docs/benchmarks.md) for all 33 query/write/index benchmarks, memory metrics, serialization integrity checks, and reproduction instructions (`bun run bench` and `bun run bench:serialize`).

## Architecture

![sqlite-ts-engine Architecture](./docs/images/architecture.svg)

### Engine Module Layout

```text
src/lib/sqlite/
├── index.ts                  # Universal ESM entrypoint (sqlite-ts-engine)
├── node.ts                   # Node/Bun/Deno entrypoint + sync file hooks (sqlite-ts-engine/node)
├── browser.ts                # Browser OPFS / IndexedDB entrypoint (sqlite-ts-engine/browser)
├── core/                     # Types, SQLiteError, sqlite3.h constants, values, Top-K heap
├── sql/                      # Tokenizer, recursive-descent AST parser, parameter binding
├── eval/                     # Compiled expression evaluator, scalar/math/string/date/JSON1/window funcs
├── schema/                   # DDL parser, column constraints, SQL formatting
├── engine/                   # Database, Statement, query planner, joins, aggregates, DML, DDL, indexes
├── binary/                   # SQLite 3 header, varint, B-Tree table/index scanner, record codec, 4 KB page writer
└── adapters/                 # PersistentSqliteDatabase, NodeFileStorageAdapter, OPFS & IndexedDB adapters
```

## SQL Coverage

| Area                             | Supported Features                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Queries (`SELECT`)**           | `DISTINCT`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY` (`NULLS FIRST/LAST`), `LIMIT`/`OFFSET`, `INNER`/`LEFT`/`RIGHT`/`FULL`/`CROSS`/`NATURAL` joins, `USING`, correlated & scalar subqueries, `EXISTS`, `IN (SELECT ...)`, CTEs (`WITH`, `WITH RECURSIVE`), compound queries (`UNION`, `UNION ALL`, `INTERSECT`, `EXCEPT`)                                                                                                      |
| **Window & Aggregate Functions** | `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `TOTAL`, `GROUP_CONCAT`, `FILTER (WHERE ...)`, `ROW_NUMBER`, `RANK`, `DENSE_RANK`, `NTILE`, `LAG`, `LEAD`, `FIRST_VALUE`, `LAST_VALUE`, `NTH_VALUE`, `PERCENT_RANK`, `CUME_DIST`, `ROWS`/`RANGE`/`GROUPS` frames                                                                                                                                                                           |
| **DML & Transactions**           | `INSERT` (`VALUES`, `SELECT`, `DEFAULT VALUES`, `OR REPLACE/IGNORE/ABORT/ROLLBACK/FAIL`), `ON CONFLICT DO UPDATE/NOTHING`, `UPDATE` (with `FROM`, `ORDER BY`, `LIMIT`), `DELETE` (with `ORDER BY`, `LIMIT`), `RETURNING`, `BEGIN [DEFERRED\|IMMEDIATE\|EXCLUSIVE]`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `ROLLBACK TO`                                                                                                 |
| **DDL & Constraints**            | `CREATE`/`ALTER`/`DROP` for `TABLE`, `VIEW`, `INDEX`, `TRIGGER`; `PRIMARY KEY` (`AUTOINCREMENT`, composite), `UNIQUE`, `NOT NULL`, `CHECK`, `DEFAULT`, `GENERATED ALWAYS AS (... ) STORED/VIRTUAL`, `FOREIGN KEY` (`CASCADE`, `SET NULL`, `RESTRICT`), collations (`BINARY`, `NOCASE`, `RTRIM`)                                                                                                                                 |
| **Functions & Types**            | Type affinity coercion, `CAST`, `BLOB` literals, `HEX`/`ZEROBLOB`/`QUOTE`, `TYPEOF`, `COALESCE`/`IFNULL`/`NULLIF`/`IIF`, `LIKE`/`GLOB`/`REGEXP`, bitwise ops, row-value tuples, `DATE`/`TIME`/`DATETIME`/`JULIANDAY`/`UNIXEPOCH`/`STRFTIME`, JSON1 (`json`, `json_extract`, `json_object`, `json_array`, `json_set`, `json_insert`, `json_replace`, `json_remove`, `json_type`, `json_valid`, `json_array_length`, `->`, `->>`) |
| **PRAGMAs & Binary Format**      | `table_info`, `table_xinfo`, `index_list`, `index_info`, `foreign_key_list`, `foreign_keys`, `user_version`, `application_id`, `page_size`, `page_count`, `journal_mode`, `integrity_check`, `VACUUM`, `sqlite_master` / `sqlite_schema`                                                                                                                                                                                        |

## Development & Verification

```bash
# Install dependencies
bun install

# Run the full test suite (245 tests, 1,421 assertions verified against native bun:sqlite)
bun test

# Type-check the entire codebase
bun run typecheck

# Build ESM library bundles and .d.ts declarations into dist-lib/
bun run build:lib

# Run the full benchmark suite against native bun:sqlite
bun run bench

# Run cold and incremental binary serialization benchmarks
bun run bench:serialize
```

## License

[MIT](./LICENSE)
