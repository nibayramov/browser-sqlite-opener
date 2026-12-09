import { expect } from 'bun:test';
import { Database as NativeBunSqlite } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CustomSqliteDatabase } from '../src/lib/sqlite/engine/database';
import type { CellValue, QueryResult } from '../src/lib/sqlite/core/types';

export function loadPublicDbBytes(filename: 'test.sqlite' | 'northwind.db'): Uint8Array {
  const dbPath = join(import.meta.dir, '..', 'public', filename);
  return new Uint8Array(readFileSync(dbPath));
}

export function normalizeCell(v: unknown): unknown {
  if (v === undefined) return null;
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return Array.from(v);
  }
  if (typeof v === 'bigint') {
    return Number(v);
  }
  if (typeof v === 'number' && Object.is(v, -0)) {
    return 0;
  }
  return v;
}

export function normalizeRows(rows: unknown[][]): unknown[][] {
  return rows.map((r) => r.map(normalizeCell));
}

export function createCustomFromNative(setupSql: string): {
  custom: CustomSqliteDatabase;
  native: NativeBunSqlite;
} {
  const native = new NativeBunSqlite(':memory:');
  native.exec(setupSql);
  const bytes = native.serialize();
  const custom = new CustomSqliteDatabase(new Uint8Array(bytes));
  return { custom, native };
}

export function createDualDb(setupSql?: string): {
  custom: CustomSqliteDatabase;
  native: NativeBunSqlite;
  execBoth: (sql: string) => void;
  assertQueryMatches: (sql: string, opts?: { unordered?: boolean; floatTolerance?: number }) => QueryResult;
  close: () => void;
} {
  const custom = CustomSqliteDatabase.createEmpty();
  const native = new NativeBunSqlite(':memory:');

  const execBoth = (sql: string) => {
    custom.exec(sql);
    native.exec(sql);
  };

  if (setupSql) {
    execBoth(setupSql);
  }

  const assertQueryMatches = (
    sql: string,
    opts?: { unordered?: boolean; floatTolerance?: number }
  ): QueryResult => {
    const [customRes] = custom.exec(sql);
    const stmt = native.query(sql);
    const nativeCols = stmt.columnNames;
    const nativeVals = stmt.values() as unknown[][];

    expect(customRes.columns.length).toBe(nativeCols.length);

    const normCustom = normalizeRows(customRes.values);
    const normNative = normalizeRows(nativeVals);

    if (opts?.unordered) {
      const sortKey = (row: unknown[]) => JSON.stringify(row);
      normCustom.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
      normNative.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    }

    if (opts?.floatTolerance !== undefined) {
      expect(normCustom.length).toBe(normNative.length);
      for (let r = 0; r < normCustom.length; r++) {
        for (let c = 0; c < normCustom[r].length; c++) {
          const cv = normCustom[r][c];
          const nv = normNative[r][c];
          if (typeof cv === 'number' && typeof nv === 'number') {
            expect(Math.abs(cv - nv)).toBeLessThanOrEqual(opts.floatTolerance);
          } else {
            expect(cv).toEqual(nv);
          }
        }
      }
    } else {
      expect(normCustom).toEqual(normNative);
    }

    return customRes;
  };

  return {
    custom,
    native,
    execBoth,
    assertQueryMatches,
    close: () => {
      custom.close();
      native.close();
    },
  };
}

export function verifyRoundTripIntegrity(custom: CustomSqliteDatabase): NativeBunSqlite {
  const exported = custom.exportBytes();
  const nativeDb = NativeBunSqlite.deserialize(exported);
  const integrity = nativeDb.query('PRAGMA integrity_check;').all() as { integrity_check: string }[];
  expect(integrity).toEqual([{ integrity_check: 'ok' }]);
  return nativeDb;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function assertCellRowsEqual(actual: CellValue[][], expected: CellValue[][]): void {
  expect(normalizeRows(actual)).toEqual(normalizeRows(expected));
}
