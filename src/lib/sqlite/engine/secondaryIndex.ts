import type {
  CellValue,
  ColumnInfo,
  CompiledSource,
  TableData,
} from '../core/types';
import { compareValues } from '../core/values';
import {
  evalExpr,
  isConstantExpr,
  resolveColumnRef,
  type SubqueryExecutor,
} from '../eval/expressions';
import { splitTopLevelCommas, unquoteIdent } from '../schema/sqlFormat';
import type { Expr } from '../sql/ast';
import type {
  EngineContext,
  SecondaryIndexEntry,
  SortedColumnSlice,
} from './types';

export interface SecondaryIndexDef {
  name: string;
  colIndices: number[];
  dirs: (1 | -1)[];
}

export function parseTableSecondaryIndexDefs(
  ctx: EngineContext,
  tableName: string,
  cols: ColumnInfo[],
): SecondaryIndexDef[] {
  const tblKey = tableName.toLowerCase();
  const defs: SecondaryIndexDef[] = [];
  let colMap: Map<string, number> | null = null;

  for (let i = 0; i < ctx.masterRows.length; i++) {
    const m = ctx.masterRows[i];
    if (m.type !== 'index' || !m.sql) continue;
    if (m.tbl_name.toLowerCase() !== tblKey) continue;

    const cleaned = m.sql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ');
    const openIdx = cleaned.indexOf('(');
    const closeIdx = cleaned.lastIndexOf(')');
    if (openIdx === -1 || closeIdx <= openIdx) continue;
    // Skip partial indexes (WHERE ...)
    if (/\bWHERE\b/i.test(cleaned.slice(closeIdx + 1))) continue;

    const parts = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx));
    if (parts.length === 0) continue;

    if (!colMap) {
      colMap = new Map<string, number>();
      for (let c = 0; c < cols.length; c++) {
        colMap.set(cols[c].name.toLowerCase(), c);
      }
    }

    const colIndices: number[] = [];
    const dirs: (1 | -1)[] = [];
    let supported = true;

    for (let p = 0; p < parts.length; p++) {
      const part = parts[p].trim();
      if (!part || part.includes('(') || /\bCOLLATE\b/i.test(part)) {
        supported = false;
        break;
      }
      const match = part.match(
        /^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\s+(ASC|DESC))?$/i,
      );
      if (!match) {
        supported = false;
        break;
      }
      const colName = unquoteIdent(match[1]).toLowerCase();
      const ci = colMap.get(colName);
      if (ci === undefined) {
        supported = false;
        break;
      }
      // Skip columns with non-BINARY collation so SQLite collation semantics stay exact
      if (cols[ci].collation && cols[ci].collation !== 'BINARY') {
        supported = false;
        break;
      }
      colIndices.push(ci);
      dirs.push(match[2] && match[2].toUpperCase() === 'DESC' ? -1 : 1);
    }

    if (supported && colIndices.length > 0) {
      defs.push({ name: m.name.toLowerCase(), colIndices, dirs });
    }
  }

  return defs;
}

function buildSortedSlice(
  rows: CellValue[][],
  indices: number[] | null,
  colIdx: number,
): SortedColumnSlice {
  const n = indices ? indices.length : rows.length;
  const rowIndices = new Int32Array(n);
  let allNumeric = true;

  if (indices) {
    for (let i = 0; i < n; i++) {
      const ri = indices[i];
      rowIndices[i] = ri;
      const v = rows[ri][colIdx];
      if (typeof v !== 'number' || Number.isNaN(v)) allNumeric = false;
    }
  } else {
    for (let i = 0; i < n; i++) {
      rowIndices[i] = i;
      const v = rows[i][colIdx];
      if (typeof v !== 'number' || Number.isNaN(v)) allNumeric = false;
    }
  }

  if (allNumeric) {
    if (indices) {
      rowIndices.sort((a, b) => {
        const diff = (rows[a][colIdx] as number) - (rows[b][colIdx] as number);
        return diff !== 0 ? diff : a - b;
      });
    } else {
      const raw = new Float64Array(n);
      for (let i = 0; i < n; i++) raw[i] = rows[i][colIdx] as number;
      rowIndices.sort((a, b) => {
        const diff = raw[a] - raw[b];
        return diff !== 0 ? diff : a - b;
      });
    }
    const numKeys = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      numKeys[i] = rows[rowIndices[i]][colIdx] as number;
    }
    return { rowIndices, numKeys, keys: null, firstNonNull: 0 };
  }

  rowIndices.sort((a, b) => {
    const cmp = compareValues(rows[a][colIdx], rows[b][colIdx]);
    return cmp !== 0 ? cmp : a - b;
  });

  const keys = new Array<CellValue>(n);
  let firstNonNull = n;
  for (let i = 0; i < n; i++) {
    const v = rows[rowIndices[i]][colIdx];
    keys[i] = v;
    if (firstNonNull === n && v !== null && v !== undefined) {
      firstNonNull = i;
    }
  }

  return { rowIndices, numKeys: null, keys, firstNonNull };
}

function getTableIndexCache(
  ctx: EngineContext,
  tblKey: string,
): Map<string, SecondaryIndexEntry> {
  let map = ctx.secondaryIndexCache.get(tblKey);
  if (!map) {
    map = new Map<string, SecondaryIndexEntry>();
    ctx.secondaryIndexCache.set(tblKey, map);
  }
  return map;
}

export function getOrBuildSingleColIndex(
  ctx: EngineContext,
  tableName: string,
  colIdx: number,
  data: TableData,
  cols: ColumnInfo[],
): SecondaryIndexEntry | null {
  const tblKey = tableName.toLowerCase();
  const tableMap = getTableIndexCache(ctx, tblKey);

  // Fast check in cache first
  for (const entry of tableMap.values()) {
    if (entry.colIndices[0] === colIdx && entry.dirs[0] === 1) {
      if (entry.rowCount === data.rows.length) {
        if (!entry.col0Slice) {
          entry.col0Slice = buildSortedSlice(data.rows, null, colIdx);
        }
        return entry;
      }
    }
  }

  const defs = parseTableSecondaryIndexDefs(ctx, tableName, cols);
  // Prefer a single-column index over a multi-column index if both lead with colIdx
  let chosen: SecondaryIndexDef | null = null;
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i];
    if (d.colIndices[0] === colIdx && d.dirs[0] === 1) {
      if (!chosen || d.colIndices.length < chosen.colIndices.length) {
        chosen = d;
      }
    }
  }
  if (!chosen) return null;

  const existing = tableMap.get(chosen.name);
  if (existing && existing.rowCount === data.rows.length) {
    if (!existing.col0Slice) {
      existing.col0Slice = buildSortedSlice(data.rows, null, colIdx);
    }
    return existing;
  }

  const entry: SecondaryIndexEntry = {
    name: chosen.name,
    colIndices: chosen.colIndices,
    dirs: chosen.dirs,
    rowCount: data.rows.length,
    col0Slice: buildSortedSlice(data.rows, null, colIdx),
    prefixGroups: null,
  };
  tableMap.set(chosen.name, entry);
  return entry;
}

export function getOrBuildCompositeIndex(
  ctx: EngineContext,
  tableName: string,
  eqColIdx: number,
  rangeColIdx: number,
  data: TableData,
  cols: ColumnInfo[],
): SecondaryIndexEntry | null {
  const tblKey = tableName.toLowerCase();
  const tableMap = getTableIndexCache(ctx, tblKey);

  for (const entry of tableMap.values()) {
    if (
      entry.colIndices.length >= 2 &&
      entry.colIndices[0] === eqColIdx &&
      entry.colIndices[1] === rangeColIdx &&
      entry.dirs[1] === 1 &&
      entry.rowCount === data.rows.length
    ) {
      if (!entry.prefixGroups) {
        entry.prefixGroups = buildPrefixGroups(
          data.rows,
          eqColIdx,
          rangeColIdx,
        );
      }
      return entry;
    }
  }

  const defs = parseTableSecondaryIndexDefs(ctx, tableName, cols);
  let chosen: SecondaryIndexDef | null = null;
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i];
    if (
      d.colIndices.length >= 2 &&
      d.colIndices[0] === eqColIdx &&
      d.colIndices[1] === rangeColIdx &&
      d.dirs[1] === 1
    ) {
      chosen = d;
      break;
    }
  }
  if (!chosen) return null;

  const existing = tableMap.get(chosen.name);
  if (existing && existing.rowCount === data.rows.length) {
    if (!existing.prefixGroups) {
      existing.prefixGroups = buildPrefixGroups(
        data.rows,
        eqColIdx,
        rangeColIdx,
      );
    }
    return existing;
  }

  const entry: SecondaryIndexEntry = {
    name: chosen.name,
    colIndices: chosen.colIndices,
    dirs: chosen.dirs,
    rowCount: data.rows.length,
    col0Slice: null,
    prefixGroups: buildPrefixGroups(data.rows, eqColIdx, rangeColIdx),
  };
  tableMap.set(chosen.name, entry);
  return entry;
}

function buildPrefixGroups(
  rows: CellValue[][],
  eqColIdx: number,
  rangeColIdx: number,
): Map<CellValue, SortedColumnSlice> {
  const buckets = new Map<CellValue, number[]>();
  const n = rows.length;
  for (let i = 0; i < n; i++) {
    const rawKey = rows[i][eqColIdx];
    if (rawKey === null || rawKey === undefined) continue;
    const key = rawKey === 0 ? 0 : rawKey;
    let list = buckets.get(key);
    if (!list) {
      list = [i];
      buckets.set(key, list);
    } else {
      list.push(i);
    }
  }
  const groups = new Map<CellValue, SortedColumnSlice>();
  for (const [k, indices] of buckets.entries()) {
    groups.set(k, buildSortedSlice(rows, indices, rangeColIdx));
  }
  return groups;
}

export function findNumericRangeBounds(
  keys: Float64Array,
  minVal: number | null,
  minInc: boolean,
  maxVal: number | null,
  maxInc: boolean,
): [number, number] {
  const n = keys.length;
  let lo = 0;
  let hi = n;

  if (minVal !== null) {
    let l = 0;
    let r = n;
    if (minInc) {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (keys[m] < minVal) l = m + 1;
        else r = m;
      }
    } else {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (keys[m] <= minVal) l = m + 1;
        else r = m;
      }
    }
    lo = l;
  }

  if (maxVal !== null) {
    let l = lo;
    let r = n;
    if (maxInc) {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (keys[m] <= maxVal) l = m + 1;
        else r = m;
      }
    } else {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (keys[m] < maxVal) l = m + 1;
        else r = m;
      }
    }
    hi = l;
  }

  return [lo, hi];
}

export function lookupSliceRange(
  slice: SortedColumnSlice,
  minVal: CellValue | null,
  minInc: boolean,
  maxVal: CellValue | null,
  maxInc: boolean,
): [number, number] | null {
  if (slice.numKeys !== null) {
    const minNum =
      minVal === null ? null : typeof minVal === 'number' ? minVal : NaN;
    const maxNum =
      maxVal === null ? null : typeof maxVal === 'number' ? maxVal : NaN;
    if (
      (minNum !== null && Number.isNaN(minNum)) ||
      (maxNum !== null && Number.isNaN(maxNum))
    ) {
      return null;
    }
    return findNumericRangeBounds(
      slice.numKeys,
      minNum,
      minInc,
      maxNum,
      maxInc,
    );
  }

  const keys = slice.keys;
  if (!keys) return null;
  const n = keys.length;
  let lo = slice.firstNonNull;
  let hi = n;

  if (minVal !== null) {
    let l = lo;
    let r = n;
    if (minInc) {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (compareValues(keys[m], minVal) < 0) l = m + 1;
        else r = m;
      }
    } else {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (compareValues(keys[m], minVal) <= 0) l = m + 1;
        else r = m;
      }
    }
    lo = l;
  }

  if (maxVal !== null) {
    let l = lo;
    let r = n;
    if (maxInc) {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (compareValues(keys[m], maxVal) <= 0) l = m + 1;
        else r = m;
      }
    } else {
      while (l < r) {
        const m = (l + r) >>> 1;
        if (compareValues(keys[m], maxVal) < 0) l = m + 1;
        else r = m;
      }
    }
    hi = l;
  }

  return [lo, hi];
}

export interface CachedIndexMatch {
  slice: SortedColumnSlice;
  lo: number;
  hi: number;
  orderedColIdx: number;
  coveredAll: boolean;
}

export function tryMatchCachedTableIndex(
  ctx: EngineContext,
  tableName: string,
  cachedData: TableData,
  cols: ColumnInfo[],
  exprs: Expr[],
  singleSrc: CompiledSource[],
  execSubquery: SubqueryExecutor,
  preferredOrderColIdx = -1,
): CachedIndexMatch | null {
  if (exprs.length === 0) return null;

  const eqMap = new Map<number, { val: CellValue; exprIdx: number }>();
  const rangeMap = new Map<
    number,
    {
      minVal: CellValue | null;
      minInc: boolean;
      maxVal: CellValue | null;
      maxInc: boolean;
      exprIndices: number[];
    }
  >();

  const updateBound = (
    colIdx: number,
    isMin: boolean,
    val: CellValue,
    inc: boolean,
    exprIdx: number,
  ) => {
    if (val === null) return;
    let entry = rangeMap.get(colIdx);
    if (!entry) {
      entry = {
        minVal: null,
        minInc: true,
        maxVal: null,
        maxInc: true,
        exprIndices: [],
      };
      rangeMap.set(colIdx, entry);
    }
    entry.exprIndices.push(exprIdx);
    if (isMin) {
      if (
        entry.minVal === null ||
        compareValues(val, entry.minVal) > 0 ||
        (compareValues(val, entry.minVal) === 0 && !inc)
      ) {
        entry.minVal = val;
        entry.minInc = inc;
      }
    } else {
      if (
        entry.maxVal === null ||
        compareValues(val, entry.maxVal) < 0 ||
        (compareValues(val, entry.maxVal) === 0 && !inc)
      ) {
        entry.maxVal = val;
        entry.maxInc = inc;
      }
    }
  };

  for (let i = 0; i < exprs.length; i++) {
    const e = exprs[i];
    if (e.kind === 'binary' && e.op === '=') {
      if (e.left.kind === 'column' && isConstantExpr(e.right)) {
        const ref = resolveColumnRef(e.left.table, e.left.name, singleSrc);
        if (ref && ref.kind === 'source') {
          const v = evalExpr(e.right, {}, undefined, execSubquery);
          if (v !== null && !eqMap.has(ref.colIdx))
            eqMap.set(ref.colIdx, { val: v, exprIdx: i });
        }
      } else if (e.right.kind === 'column' && isConstantExpr(e.left)) {
        const ref = resolveColumnRef(e.right.table, e.right.name, singleSrc);
        if (ref && ref.kind === 'source') {
          const v = evalExpr(e.left, {}, undefined, execSubquery);
          if (v !== null && !eqMap.has(ref.colIdx))
            eqMap.set(ref.colIdx, { val: v, exprIdx: i });
        }
      }
    } else if (
      e.kind === 'between' &&
      !e.negated &&
      e.expr.kind === 'column' &&
      isConstantExpr(e.low) &&
      isConstantExpr(e.high)
    ) {
      const ref = resolveColumnRef(e.expr.table, e.expr.name, singleSrc);
      if (ref && ref.kind === 'source') {
        const lo = evalExpr(e.low, {}, undefined, execSubquery);
        const hi = evalExpr(e.high, {}, undefined, execSubquery);
        if (lo !== null && hi !== null) {
          updateBound(ref.colIdx, true, lo, true, i);
          updateBound(ref.colIdx, false, hi, true, i);
        }
      }
    } else if (
      e.kind === 'binary' &&
      (e.op === '>' || e.op === '>=' || e.op === '<' || e.op === '<=')
    ) {
      if (e.left.kind === 'column' && isConstantExpr(e.right)) {
        const ref = resolveColumnRef(e.left.table, e.left.name, singleSrc);
        if (ref && ref.kind === 'source') {
          const v = evalExpr(e.right, {}, undefined, execSubquery);
          if (v !== null) {
            updateBound(
              ref.colIdx,
              e.op === '>' || e.op === '>=',
              v,
              e.op === '>=' || e.op === '<=',
              i,
            );
          }
        }
      } else if (e.right.kind === 'column' && isConstantExpr(e.left)) {
        const ref = resolveColumnRef(e.right.table, e.right.name, singleSrc);
        if (ref && ref.kind === 'source') {
          const v = evalExpr(e.left, {}, undefined, execSubquery);
          if (v !== null) {
            updateBound(
              ref.colIdx,
              e.op === '<' || e.op === '<=',
              v,
              e.op === '<=' || e.op === '>=',
              i,
            );
          }
        }
      }
    }
  }

  // 1. Try composite equality + range index (e.g. WHERE cat = 'alpha' AND score BETWEEN 100 AND 300)
  if (eqMap.size > 0 && rangeMap.size > 0) {
    for (const [eqColIdx, eqInfo] of eqMap.entries()) {
      for (const [rColIdx, rBounds] of rangeMap.entries()) {
        if (eqColIdx === rColIdx) continue;
        if (preferredOrderColIdx >= 0 && preferredOrderColIdx !== rColIdx)
          continue;
        const idx = getOrBuildCompositeIndex(
          ctx,
          tableName,
          eqColIdx,
          rColIdx,
          cachedData,
          cols,
        );
        if (!idx?.prefixGroups) continue;
        const normEq = eqInfo.val === 0 ? 0 : eqInfo.val;
        const slice = idx.prefixGroups.get(normEq);
        const covered = new Set<number>(rBounds.exprIndices);
        covered.add(eqInfo.exprIdx);
        if (!slice) {
          return {
            slice: {
              rowIndices: new Int32Array(0),
              numKeys: null,
              keys: null,
              firstNonNull: 0,
            },
            lo: 0,
            hi: 0,
            orderedColIdx: rColIdx,
            coveredAll: covered.size === exprs.length,
          };
        }
        const bounds = lookupSliceRange(
          slice,
          rBounds.minVal,
          rBounds.minInc,
          rBounds.maxVal,
          rBounds.maxInc,
        );
        if (!bounds) continue;
        return {
          slice,
          lo: bounds[0],
          hi: bounds[1],
          orderedColIdx: rColIdx,
          coveredAll: covered.size === exprs.length,
        };
      }
    }
  }

  // 2. Try single-column range index (e.g. WHERE score BETWEEN 200 AND 220)
  for (const [rColIdx, rBounds] of rangeMap.entries()) {
    if (preferredOrderColIdx >= 0 && preferredOrderColIdx !== rColIdx) continue;
    const idx = getOrBuildSingleColIndex(
      ctx,
      tableName,
      rColIdx,
      cachedData,
      cols,
    );
    if (!idx?.col0Slice) continue;
    const bounds = lookupSliceRange(
      idx.col0Slice,
      rBounds.minVal,
      rBounds.minInc,
      rBounds.maxVal,
      rBounds.maxInc,
    );
    if (!bounds) continue;
    const covered = new Set<number>(rBounds.exprIndices);
    return {
      slice: idx.col0Slice,
      lo: bounds[0],
      hi: bounds[1],
      orderedColIdx: rColIdx,
      coveredAll: covered.size === exprs.length,
    };
  }

  // 3. Try single-column equality index
  if (preferredOrderColIdx < 0) {
    for (const [eqColIdx, eqInfo] of eqMap.entries()) {
      const idx = getOrBuildSingleColIndex(
        ctx,
        tableName,
        eqColIdx,
        cachedData,
        cols,
      );
      if (!idx?.col0Slice) continue;
      const bounds = lookupSliceRange(
        idx.col0Slice,
        eqInfo.val,
        true,
        eqInfo.val,
        true,
      );
      if (!bounds) continue;
      return {
        slice: idx.col0Slice,
        lo: bounds[0],
        hi: bounds[1],
        orderedColIdx: eqColIdx,
        coveredAll: exprs.length === 1,
      };
    }
  }

  return null;
}
