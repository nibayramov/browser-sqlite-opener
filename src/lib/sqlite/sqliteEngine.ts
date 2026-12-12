import { selectTopKRowIndices } from './core/topKHeap';
import type {
  CellValue,
  ColumnInfo,
  QueryResult,
  SchemaItem,
} from './core/types';
import { compareCellForSort } from './core/values';
import { Database } from './engine/database';

export async function openDatabaseFromBytes(
  bytes: Uint8Array,
): Promise<Database> {
  return Database.deserialize(bytes);
}

export function createEmptyDatabase(): Database {
  return new Database(':memory:');
}

export function readSchema(db: Database): SchemaItem[] {
  return db.getSchema();
}

export function executeSql(db: Database, sql: string): QueryResult[] {
  db.assertOpen();
  return db.execRaw(sql);
}

interface PageIndexCacheEntry {
  tableName: string;
  rowCount: number;
  searchTerm: string;
  sortColumn: string;
  sortDirection: 'ASC' | 'DESC' | '';
  indices: Int32Array | number[];
}

const pageIndexCache = new WeakMap<Database, PageIndexCacheEntry>();

export function queryTablePage(
  db: Database,
  tableName: string,
  options: {
    limit: number;
    offset: number;
    sortColumn?: string | null;
    sortDirection?: 'ASC' | 'DESC';
    searchTerm?: string;
    columns?: ColumnInfo[];
  },
): { result: QueryResult; totalRows: number } {
  db.assertOpen();
  const start = performance.now();
  const { limit, offset, sortColumn, sortDirection, searchTerm } = options;
  const trimmedSearch = searchTerm ? searchTerm.trim() : '';
  const hasSearch = trimmedSearch !== '';

  // Fast path: when browsing an uncached table/view with no filter/sort, only decode the visible page!
  if (!hasSearch && !sortColumn) {
    const fast = db.readTablePageFast(tableName, offset, limit);
    if (fast) {
      return {
        result: {
          columns: fast.columns,
          values: fast.rows,
          rowIndices: fast.rowIndices,
          executionTimeMs: performance.now() - start,
        },
        totalRows: fast.totalRows,
      };
    }
  }

  // Fast path: when searching an uncached table/view with no sort, stream B-Tree leaf pages directly!
  if (hasSearch && !sortColumn) {
    const fastSearch = db.searchTablePageFast(
      tableName,
      trimmedSearch,
      offset,
      limit,
    );
    if (fastSearch) {
      return {
        result: {
          columns: fastSearch.columns,
          values: fastSearch.rows,
          rowIndices: fastSearch.rowIndices,
          executionTimeMs: performance.now() - start,
        },
        totalRows: fastSearch.totalRows,
      };
    }
  }

  // Fast path: when sorting (with or without search) an uncached physical table/view for an early page,
  // stream single-pass Top-K directly off the B-Tree!
  if (sortColumn && sortDirection && offset + limit <= 500) {
    const fastSort = db.sortTablePageFast(
      tableName,
      sortColumn,
      sortDirection,
      offset,
      limit,
      hasSearch ? trimmedSearch : undefined,
    );
    if (fastSort) {
      return {
        result: {
          columns: fastSort.columns,
          values: fastSort.rows,
          rowIndices: fastSort.rowIndices,
          executionTimeMs: performance.now() - start,
        },
        totalRows: fastSort.totalRows,
      };
    }
  }

  const data = db.readTableData(tableName);
  const rows = data.rows;
  const rowCount = rows.length;

  // Fast path for cached tables/views with no search or sort: avoid allocating N wrapper objects
  if (!hasSearch && !sortColumn) {
    const pageRows = rows.slice(offset, offset + limit);
    const rowIndices = new Array<number>(pageRows.length);
    for (let i = 0; i < pageRows.length; i++) {
      rowIndices[i] = offset + i;
    }
    return {
      result: {
        columns: data.columns,
        values: pageRows,
        rowIndices,
        executionTimeMs: performance.now() - start,
      },
      totalRows: rowCount,
    };
  }

  const normSortCol = sortColumn ?? '';
  const normSortDir: 'ASC' | 'DESC' | '' =
    sortColumn && sortDirection ? sortDirection : '';

  // Check cached full index array (valid while DB is not mutated and rowCount matches)
  const cached = !db.isDirty ? pageIndexCache.get(db) : undefined;
  if (
    cached &&
    cached.tableName === tableName &&
    cached.rowCount === rowCount &&
    cached.searchTerm === trimmedSearch &&
    cached.sortColumn === normSortCol &&
    cached.sortDirection === normSortDir
  ) {
    const totalRows = cached.indices.length;
    const end = Math.min(offset + limit, totalRows);
    const count = Math.max(0, end - offset);
    const pageRows = new Array<CellValue[]>(count);
    const rowIndices = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const idx = cached.indices[offset + i];
      rowIndices[i] = idx;
      pageRows[i] = rows[idx];
    }
    return {
      result: {
        columns: data.columns,
        values: pageRows,
        rowIndices,
        executionTimeMs: performance.now() - start,
      },
      totalRows,
    };
  }

  // Zero-wrapper search: collect only matching row indices
  let matchedIndices: number[] | null = null;
  if (hasSearch) {
    const q = trimmedSearch.toLowerCase();
    const canMatchNumber = /^[0-9.+\-e]+$/.test(q);
    matchedIndices = [];
    for (let i = 0; i < rowCount; i++) {
      const row = rows[i];
      const len = row.length;
      for (let c = 0; c < len; c++) {
        const cell = row[c];
        if (cell === null) continue;
        if (typeof cell === 'number') {
          if (canMatchNumber && String(cell).includes(q)) {
            matchedIndices.push(i);
            break;
          }
        } else if (typeof cell === 'string') {
          if (cell.toLowerCase().includes(q)) {
            matchedIndices.push(i);
            break;
          }
        }
      }
    }
  }

  const totalRows = matchedIndices ? matchedIndices.length : rowCount;

  // Sort path
  if (sortColumn && sortDirection) {
    const colIdx = data.columns.findIndex((c) => c === sortColumn);
    if (colIdx !== -1) {
      const desc = sortDirection === 'DESC';
      const k = offset + limit;

      // Bounded Top-K heap when requesting an early page of a large dataset (O(N log K))
      if (k > 0 && k <= 2000 && k * 10 < totalRows) {
        const pageIndices = selectTopKRowIndices(
          rows,
          matchedIndices,
          colIdx,
          desc,
          offset,
          limit,
        );
        const pageRows = new Array<CellValue[]>(pageIndices.length);
        for (let i = 0; i < pageIndices.length; i++) {
          pageRows[i] = rows[pageIndices[i]];
        }
        return {
          result: {
            columns: data.columns,
            values: pageRows,
            rowIndices: pageIndices,
            executionTimeMs: performance.now() - start,
          },
          totalRows,
        };
      }

      // Full index sort (zero wrapper objects) + cache for instant subsequent page turns
      const sortedIndices = matchedIndices
        ? matchedIndices.slice()
        : Array.from({ length: rowCount }, (_, i) => i);
      sortedIndices.sort((ia, ib) => {
        const c = compareCellForSort(rows[ia][colIdx], rows[ib][colIdx], desc);
        return c !== 0 ? c : ia - ib;
      });

      if (!db.isDirty) {
        pageIndexCache.set(db, {
          tableName,
          rowCount,
          searchTerm: trimmedSearch,
          sortColumn: normSortCol,
          sortDirection: normSortDir,
          indices: sortedIndices,
        });
      }

      const end = Math.min(offset + limit, totalRows);
      const count = Math.max(0, end - offset);
      const pageRows = new Array<CellValue[]>(count);
      const rowIndices = new Array<number>(count);
      for (let i = 0; i < count; i++) {
        const idx = sortedIndices[offset + i];
        rowIndices[i] = idx;
        pageRows[i] = rows[idx];
      }

      return {
        result: {
          columns: data.columns,
          values: pageRows,
          rowIndices,
          executionTimeMs: performance.now() - start,
        },
        totalRows,
      };
    }
  }

  // Search-only (unsorted): cache matchedIndices for instant subsequent page turns
  if (matchedIndices && !db.isDirty) {
    pageIndexCache.set(db, {
      tableName,
      rowCount,
      searchTerm: trimmedSearch,
      sortColumn: '',
      sortDirection: '',
      indices: matchedIndices,
    });
  }

  const end = Math.min(offset + limit, totalRows);
  const count = Math.max(0, end - offset);
  const pageRows = new Array<CellValue[]>(count);
  const rowIndices = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const idx = matchedIndices ? matchedIndices[offset + i] : offset + i;
    rowIndices[i] = idx;
    pageRows[i] = rows[idx];
  }

  return {
    result: {
      columns: data.columns,
      values: pageRows,
      rowIndices,
      executionTimeMs: performance.now() - start,
    },
    totalRows,
  };
}
