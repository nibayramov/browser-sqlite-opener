import { Database as NativeBunSqlite } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  createEmptyDatabase,
  executeSql,
  openDatabaseFromBytes,
  queryTablePage,
  readSchema,
} from '../src/lib/sqlite/sqliteEngine';
import { createSampleTestDbBytes } from './helpers';

describe('Engine pagination, Top-K sorting, search, and cache invalidation', () => {
  test('queryTablePage paginates, searches, and sorts physical tables via fast paths', async () => {
    const native = new NativeBunSqlite(':memory:');
    native.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score INTEGER);
      INSERT INTO items (name, score) VALUES
        ('delta', 40),
        ('alpha', 10),
        ('charlie', 30),
        ('bravo', 20),
        ('echo', NULL),
        ('alpha_2', 10);
    `);
    const custom = await openDatabaseFromBytes(
      new Uint8Array(native.serialize()),
    );
    native.close();

    // Unsorted page
    const p1 = queryTablePage(custom, 'items', { limit: 2, offset: 1 });
    expect(p1.totalRows).toBe(6);
    expect(p1.result.values).toEqual([
      [2, 'alpha', 10],
      [3, 'charlie', 30],
    ]);
    expect(p1.result.rowIndices).toEqual([1, 2]);

    // Search filter
    const searched = queryTablePage(custom, 'items', {
      limit: 10,
      offset: 0,
      searchTerm: 'ALPHA',
    });
    expect(searched.totalRows).toBe(2);
    expect(searched.result.values.map((r) => r[1])).toEqual([
      'alpha',
      'alpha_2',
    ]);

    // Sort ASC (NULLs first in SQLite)
    const sortedAsc = queryTablePage(custom, 'items', {
      limit: 6,
      offset: 0,
      sortColumn: 'score',
      sortDirection: 'ASC',
    });
    expect(sortedAsc.result.values.map((r) => r[2])).toEqual([
      null,
      10,
      10,
      20,
      30,
      40,
    ]);

    // Sort DESC with search
    const sortedSearch = queryTablePage(custom, 'items', {
      limit: 10,
      offset: 0,
      sortColumn: 'name',
      sortDirection: 'DESC',
      searchTerm: 'alpha',
    });
    expect(sortedSearch.result.values.map((r) => r[1])).toEqual([
      'alpha_2',
      'alpha',
    ]);

    custom.close();
  });

  test('queryTablePage handles large dataset Top-K heap sort and deep page fallback', () => {
    const db = createEmptyDatabase();
    db.exec(
      'CREATE TABLE big (id INTEGER PRIMARY KEY, val INTEGER, label TEXT);',
    );
    const values: string[] = [];
    for (let i = 1; i <= 600; i++) {
      values.push(`(${(i * 37) % 100}, 'row_${i}')`);
    }
    db.exec(`INSERT INTO big (val, label) VALUES ${values.join(',')};`);

    // Early page (triggers Top-K heap)
    const early = queryTablePage(db, 'big', {
      limit: 5,
      offset: 0,
      sortColumn: 'val',
      sortDirection: 'DESC',
    });
    expect(early.totalRows).toBe(600);
    expect(early.result.values.length).toBe(5);
    for (let i = 1; i < early.result.values.length; i++) {
      expect(Number(early.result.values[i - 1][1])).toBeGreaterThanOrEqual(
        Number(early.result.values[i][1]),
      );
    }

    // Deep page (offset + limit > 500)
    const deep = queryTablePage(db, 'big', {
      limit: 10,
      offset: 550,
      sortColumn: 'val',
      sortDirection: 'ASC',
    });
    expect(deep.totalRows).toBe(600);
    expect(deep.result.values.length).toBe(10);

    db.close();
  });

  test('invalidates caches properly after mutations and supports views in queryTablePage', async () => {
    const db = await openDatabaseFromBytes(createSampleTestDbBytes());
    const schema = readSchema(db);
    expect(schema.length).toBeGreaterThan(0);

    const viewPage1 = queryTablePage(db, 'v_project_summary', {
      limit: 2,
      offset: 0,
      sortColumn: 'budget',
      sortDirection: 'DESC',
    });
    expect(viewPage1.totalRows).toBe(4);
    expect(viewPage1.result.values.length).toBe(2);

    // Mutate underlying table and verify view page reflects updated data
    executeSql(
      db,
      `UPDATE users SET username = 'leyla_page_mut' WHERE id = 1;`,
    );
    const viewPage2 = queryTablePage(db, 'v_project_summary', {
      limit: 4,
      offset: 0,
      searchTerm: 'leyla_page_mut',
    });
    expect(viewPage2.totalRows).toBe(1);
    expect(viewPage2.result.values[0][4]).toBe('leyla_page_mut');

    db.close();
  });
});
