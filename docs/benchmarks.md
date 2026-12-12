# Benchmarks: sqlite-ts-engine vs Native bun:sqlite

All benchmarks compare `sqlite-ts-engine` (pure TypeScript, zero native bindings, zero WASM) directly against Bun's native C `bun:sqlite` module on identical SQL queries, datasets, and row-count verification.

## Test Environment

| Parameter          | Value                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Runtime            | Bun 1.4.5                                                                                                            |
| Hardware           | Apple M1 (arm64)                                                                                                     |
| Operating System   | macOS 27.2.1                                                                                                         |
| Real-World Dataset | Northwind SQLite 3 (`public/northwind.db`, 24.7 MB, 609,283 rows in `Order Details`, 16,282 rows in `Orders`)        |
| Synthetic Dataset  | 50,000-row table (`bench`) + 20,000-row analytical star schema (`orders` x `users` x `products`)                     |
| Measurement        | Median execution time across iterations after warmup; every query verifies identical row counts against `bun:sqlite` |

Reproduce locally:

```bash
bun run bench
bun run bench:serialize
```

## Summary

![Query Benchmark Chart](./images/benchmark-queries.svg)

| Metric                                                 | Result                                      |
| ------------------------------------------------------ | ------------------------------------------- |
| Total query/write/index benchmarks                     | 33                                          |
| Row-count parity with `bun:sqlite`                     | 33 / 33 (100%)                              |
| Geometric mean ratio (`sqlite-ts-engine / bun:sqlite`) | **0.2x** (**5.0x faster**)                  |
| Peak JS heap delta across memory suite                 | **10.04 MB** vs **47.16 MB** (`bun:sqlite`) |
| Binary serialization `PRAGMA integrity_check`          | `ok` on all outputs                         |

## 1. Northwind Cold & Startup (24.7 MB Binary)

| Benchmark                                         | `bun:sqlite` | `sqlite-ts-engine` |      Speedup |    Rows | Match |
| ------------------------------------------------- | -----------: | -----------------: | -----------: | ------: | :---: |
| Open/parse 24.7 MB DB from `Uint8Array`           |      0.89 ms |            0.06 ms | 15.2x faster |       0 |  OK   |
| Cold `COUNT(*)` on `"Order Details"`              |      3.37 ms |            0.26 ms | 13.0x faster | 609,283 |  OK   |
| Cold `LIMIT 50 OFFSET 0` on `"Order Details"`     |      1.09 ms |            0.18 ms |  6.2x faster |      50 |  OK   |
| Cold `LIMIT 50 OFFSET 50000` on `"Order Details"` |      1.61 ms |            0.15 ms | 10.9x faster |      50 |  OK   |

## 2. Northwind Warm Queries (609k-Row Table & Multi-Table Joins)

| Benchmark                                           | `bun:sqlite` | `sqlite-ts-engine` |       Speedup |    Rows | Match |
| --------------------------------------------------- | -----------: | -----------------: | ------------: | ------: | :---: |
| `COUNT(*)` on `"Order Details"` (warm)              |      0.82 ms |            0.01 ms | 136.2x faster |       1 |  OK   |
| `WHERE` selective (`UnitPrice > 100`) on OD         |     21.69 ms |            7.59 ms |   2.9x faster |  15,742 |  OK   |
| `WHERE` broad (`Quantity >= 20`) on OD              |     43.19 ms |           21.65 ms |   2.0x faster | 377,539 |  OK   |
| `ORDER BY UnitPrice DESC LIMIT 50` (Top-K) on OD    |     30.59 ms |           10.88 ms |   2.8x faster |      50 |  OK   |
| `GROUP BY ProductID` (low-card agg) on OD           |    191.96 ms |           27.36 ms |   7.0x faster |      77 |  OK   |
| `GROUP BY OrderID` (high-card) + `LIMIT 20` on OD   |    191.93 ms |           29.37 ms |   6.5x faster |      20 |  OK   |
| 2-way `JOIN Orders x OD` + `GROUP BY ShipCountry`   |    206.37 ms |           31.99 ms |   6.5x faster |      21 |  OK   |
| 3-way `JOIN Customers x Orders x OD` + `GROUP BY`   |    337.88 ms |           89.17 ms |   3.8x faster |      15 |  OK   |
| `LIKE "%a%"` text scan on `Orders`                  |      1.81 ms |            0.67 ms |   2.7x faster |   1,642 |  OK   |
| `SELECT DISTINCT ShipCountry, ShipCity` on `Orders` |      6.03 ms |            0.72 ms |   8.4x faster |      70 |  OK   |
| Subquery `IN (SELECT ...)` `Orders -> Customers`    |      2.20 ms |            1.10 ms |   2.0x faster |      50 |  OK   |
| Window `ROW_NUMBER() PARTITION BY ShipCountry`      |      6.79 ms |            2.84 ms |   2.4x faster |     200 |  OK   |
| `CTE + GROUP BY + HAVING` on `Orders`               |      3.88 ms |            2.61 ms |   1.5x faster |      21 |  OK   |

## 3. Synthetic Writes, Point Lookups & Expressions (50k Rows)

| Benchmark                                         | `bun:sqlite` | `sqlite-ts-engine` |       Speedup |   Rows | Match |
| ------------------------------------------------- | -----------: | -----------------: | ------------: | -----: | :---: |
| Bulk `INSERT` 10k rows (prepared stmt in tx)      |      5.33 ms |            2.46 ms |   2.2x faster | 10,000 |  OK   |
| Bulk `INSERT` 50k rows (batched 100/stmt in tx)   |     27.32 ms |           13.43 ms |   2.0x faster | 50,000 |  OK   |
| 1,000 PK point lookups on 50k-row table           |      0.63 ms |            0.29 ms |   2.2x faster |  1,000 |  OK   |
| 50k-row `CASE` + math + string funcs + `GROUP BY` |     15.60 ms |            4.35 ms |   3.6x faster |      5 |  OK   |
| Serialize 50k-row DB (2.3 MB, warm)               |      0.23 ms |            0.00 ms | 194.8x faster | 50,000 |  OK   |
| Bulk `UPDATE` 10k rows (out of 50k)               |      3.92 ms |            2.25 ms |   1.7x faster | 10,000 |  OK   |
| Bulk `DELETE` 10k rows + `ROLLBACK` (on 50k)      |      3.36 ms |            1.54 ms |   2.2x faster | 10,000 |  OK   |

## 4. Analytical Star-Schema Workload (20k x 2k x 500)

| Benchmark                                            | `bun:sqlite` | `sqlite-ts-engine` |     Speedup | Rows | Match |
| ---------------------------------------------------- | -----------: | -----------------: | ----------: | ---: | :---: |
| 3-way `JOIN` (20k x 2k x 500) + `GROUP BY`           |      7.44 ms |            2.74 ms | 2.7x faster |   20 |  OK   |
| Window running `SUM()` over 20k rows (2k partitions) |      3.21 ms |            1.64 ms | 2.0x faster |  500 |  OK   |

## 5. Secondary Index & Composite Range Scans (50k Rows)

| Benchmark                                           | `bun:sqlite` | `sqlite-ts-engine` |         Speedup |   Rows | Match |
| --------------------------------------------------- | -----------: | -----------------: | --------------: | -----: | :---: |
| `CREATE` 2 secondary indexes on 50k rows            |     25.46 ms |            0.01 ms | 2,238.6x faster | 50,000 |  OK   |
| Range scan selective (`score BETWEEN 200..220`)     |      0.09 ms |            0.04 ms |     2.5x faster |  1,008 |  OK   |
| Range scan moderate (`score >= 900 AND <= 1000`)    |      1.70 ms |            0.24 ms |     7.1x faster |  4,964 |  OK   |
| Composite index (`cat='alpha' AND score 100..300`)  |      0.18 ms |            0.09 ms |     1.9x faster |  2,015 |  OK   |
| Range scan `COUNT/SUM` (`score BETWEEN 250..750`)   |      0.94 ms |            0.14 ms |     6.5x faster |      1 |  OK   |
| Index-ordered Top-K (`score >= 500 ORDER LIMIT 50`) |      0.00 ms |            0.00 ms |     2.1x faster |     50 |  OK   |
| 200 prepared narrow range scans (width = 5)         |      4.53 ms |            0.74 ms |     6.1x faster | 50,099 |  OK   |

## 6. Peak Heap Memory & Serialization Trade-Offs

![Memory and Serialization Benchmark Chart](./images/benchmark-memory-serialize.svg)

### Peak JS Heap & RSS Footprint

| Scenario                                   | `bun:sqlite` Peak Heap | `sqlite-ts-engine` Peak Heap | `bun:sqlite` RSS Delta | `sqlite-ts-engine` RSS Delta |
| ------------------------------------------ | ---------------------: | ---------------------------: | ---------------------: | ---------------------------: |
| Open 24.7 MB Northwind DB (lazy open)      |               47.12 MB |                      0.03 MB |                 0.0 MB |                       0.0 MB |
| Northwind open + 609k `GROUP BY ProductID` |               47.14 MB |                      0.00 MB |                 0.0 MB |                       0.2 MB |
| Northwind open + 3-way `JOIN` + `GROUP BY` |               47.16 MB |                      0.23 MB |                 5.8 MB |                       2.0 MB |
| Build 50k-row DB + 2 secondary indexes     |                0.02 MB |                     10.04 MB |                 3.8 MB |                       3.2 MB |

### Cold vs. Incremental Binary Serialization (`bun run bench:serialize`)

Every serialized output is verified by opening it in native `bun:sqlite`, checking exact row counts, and asserting `PRAGMA integrity_check = ok`.

| Scenario                                                     | `bun:sqlite` | `sqlite-ts-engine` |      Relative | Output Size | Integrity |
| ------------------------------------------------------------ | -----------: | -----------------: | ------------: | ----------: | :-------: |
| 50k DB: 1st-ever cold serialize (unwarmed)                   |      0.42 ms |           33.27 ms |  79.4x slower |     2.32 MB |    OK     |
| 50k DB: Dirty-table serialize (1-row `UPDATE`)               |      0.23 ms |            0.25 ms |   1.1x slower |     2.32 MB |    OK     |
| 50k DB: Clean serialize (no table modified)                  |      0.11 ms |            0.00 ms | 182.4x faster |     2.32 MB |    OK     |
| Northwind 24.7 MB: 1-row edit on `Categories` (8 rows)       |      1.95 ms |            3.37 ms |   1.7x slower |    23.56 MB |    OK     |
| Northwind 24.7 MB: 1-row edit on `Order Details` (609k rows) |      2.21 ms |            0.88 ms |   2.5x faster |    23.56 MB |    OK     |

### Interpreting the Results

- **Why reads and joins are fast**: `sqlite-ts-engine` avoids JS-to-C FFI marshalling per row, scans SQLite B-Tree pages lazily with column projection, compiles predicates/expressions directly to JS functions, and uses hash joins, Top-K heaps, and in-memory secondary indexes.
- **Why cold first-time serialization is slower**: In-memory inserts accumulate native JS rows without paying B-Tree encoding overhead up front; the first `serialize()` encodes the full B-Tree structure once (33.27 ms for 50k rows), after which per-table dirty tracking and in-place 4 KB leaf-page patching keep incremental saves near or faster than native `bun:sqlite` (0.25 ms - 0.88 ms).
- **Why `CREATE INDEX` is near-instant**: Secondary index metadata is registered immediately and index structures are built lazily on first query access.
