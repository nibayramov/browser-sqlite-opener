import {
  findRowidsByIndexKey,
  findRowidsByIndexRange,
} from '../binary/indexBTree';
import { findRowsByRowidRange, findRowsByRowids } from '../binary/tableBTree';
import {
  readTableRowsFiltered,
  scanTableRowsDirect,
} from '../binary/tableScanner';
import type {
  CellValue,
  CompiledSource,
  RowScope,
  RowTuple,
} from '../core/types';
import { compareValues, isTruthy } from '../core/values';
import { compileTupleExpr } from '../eval/compiler';
import {
  collectExprSources,
  collectSubqueryCols,
  defaultColumnLabel,
  evalExpr,
  hasAggregate,
  isConstantExpr,
  resolveColumnRef,
  type SubqueryExecutor,
  splitAndConjuncts,
} from '../eval/expressions';
import { getRowidAliasIndex } from '../schema/constraints';
import type { Expr, SelectStatement, TableRef } from '../sql/ast';
import { getOrBuildPkIndex } from './constraintsEnforcer';
import { executeJoins, type LoadedSourceRows } from './joinExecutor';
import { tryMatchCachedTableIndex } from './secondaryIndex';
import type {
  EngineContext,
  ExternalKeyFilter,
  PreparedSelectTuples,
} from './types';
import { readViewFiltered } from './viewPlanner';

export function prepareSelectTuples(
  ctx: EngineContext,
  stmt: SelectStatement,
  execSubquery: SubqueryExecutor,
  externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
  projectedOutputIndices?: Set<number>,
  outerScope?: RowScope,
): PreparedSelectTuples {
  const sources: CompiledSource[] = [];
  const tableRefs: { name: string; alias: string; isInner: boolean }[] = [];
  const prefilteredRows = new Map<number, CellValue[][]>();
  const hasOuterRightOrFull = stmt.joins.some(
    (j) => j.type === 'RIGHT' || j.type === 'FULL',
  );

  const loadTableRefSource = (ref: TableRef, isInner: boolean): void => {
    const alias = (ref.alias ?? ref.name).toLowerCase();
    const srcIdx = sources.length;
    if (ref.subquery) {
      const subRes = execSubquery(ref.subquery, outerScope);
      const cols = ref.columnAliases
        ? ref.columnAliases.slice()
        : subRes.columns.slice();
      const colMap = new Map<string, number>();
      cols.forEach((c, i) => {
        colMap.set(c.toLowerCase(), i);
      });
      tableRefs.push({ name: ref.name, alias, isInner });
      sources.push({ alias, tableName: ref.name, columns: cols, colMap });
      prefilteredRows.set(srcIdx, subRes.values);
      return;
    }
    const cte = ctx.getActiveCte(ref.name);
    if (cte) {
      const cols = ref.columnAliases
        ? ref.columnAliases.slice()
        : cte.columns.slice();
      const colMap = new Map<string, number>();
      cols.forEach((c, i) => {
        colMap.set(c.toLowerCase(), i);
      });
      tableRefs.push({ name: ref.name, alias, isInner });
      sources.push({ alias, tableName: ref.name, columns: cols, colMap });
      prefilteredRows.set(srcIdx, cte.rows);
      return;
    }
    tableRefs.push({ name: ref.name, alias, isInner });
    const cols = ctx.getSourceColumnNames(ref.name);
    const collations = ctx.getSourceColumnCollations(ref.name);
    const colMap = new Map<string, number>();
    cols.forEach((c, i) => {
      colMap.set(c.toLowerCase(), i);
    });
    sources.push({
      alias,
      tableName: ref.name,
      columns: cols,
      colMap,
      collations,
    });
  };

  const joinOnExprs: (Expr | undefined)[] = stmt.joins.map((j) => j.on);
  const hiddenRightCols = new Map<number, Set<string>>();
  const coalescedLeftCols = new Map<string, Expr>();

  if (stmt.from) {
    loadTableRefSource(stmt.from, !hasOuterRightOrFull);

    for (let jIdx = 0; jIdx < stmt.joins.length; jIdx++) {
      const join = stmt.joins[jIdx];
      const rightSrcIdx = jIdx + 1;
      const isInner =
        !hasOuterRightOrFull &&
        (join.type === 'INNER' || join.type === 'CROSS');
      loadTableRefSource(join.table, isInner);

      let effectiveUsing = join.using;
      if (join.natural) {
        const priorCols = new Set<string>();
        for (let p = 0; p < rightSrcIdx; p++) {
          for (const c of sources[p].columns) priorCols.add(c.toLowerCase());
        }
        effectiveUsing = sources[rightSrcIdx].columns.filter((c) =>
          priorCols.has(c.toLowerCase()),
        );
      }

      if (effectiveUsing && effectiveUsing.length > 0) {
        const onConjuncts: Expr[] = [];
        let hidden = hiddenRightCols.get(rightSrcIdx);
        if (!hidden) {
          hidden = new Set<string>();
          hiddenRightCols.set(rightSrcIdx, hidden);
        }
        for (const colName of effectiveUsing) {
          const colLower = colName.toLowerCase();
          let leftSrc: CompiledSource | undefined;
          for (let p = 0; p < rightSrcIdx; p++) {
            if (sources[p].colMap.has(colLower)) {
              leftSrc = sources[p];
              break;
            }
          }
          if (!leftSrc) {
            throw new Error(
              `cannot join using column ${colName} - column not present in both tables`,
            );
          }
          const rightSrc = sources[rightSrcIdx];
          if (!rightSrc.colMap.has(colLower)) {
            throw new Error(
              `cannot join using column ${colName} - column not present in both tables`,
            );
          }
          const lExpr: Expr = {
            kind: 'column',
            table: leftSrc.alias,
            name: colName,
          };
          const rExpr: Expr = {
            kind: 'column',
            table: rightSrc.alias,
            name: colName,
          };
          onConjuncts.push({
            kind: 'binary',
            op: '=',
            left: lExpr,
            right: rExpr,
          });
          hidden.add(colLower);
          if (join.type === 'RIGHT' || join.type === 'FULL') {
            coalescedLeftCols.set(`${leftSrc.alias}.${colLower}`, {
              kind: 'func',
              name: 'COALESCE',
              args: [lExpr, rExpr],
            });
          }
        }
        if (onConjuncts.length > 0) {
          let combined = onConjuncts[0];
          for (let k = 1; k < onConjuncts.length; k++) {
            combined = {
              kind: 'binary',
              op: 'AND',
              left: combined,
              right: onConjuncts[k],
            };
          }
          joinOnExprs[jIdx] = combined;
        }
      }
    }
  }

  const expandedItems: { expr: Expr; label: string }[] = [];
  for (let i = 0; i < stmt.items.length; i++) {
    const item = stmt.items[i];
    if (item.expr.kind === 'star') {
      const targetAlias = item.expr.table?.toLowerCase();
      const matchingSources = targetAlias
        ? sources.filter((s) => s.alias === targetAlias)
        : sources;
      for (let sIdx = 0; sIdx < sources.length; sIdx++) {
        const src = sources[sIdx];
        if (!matchingSources.includes(src)) continue;
        const hidden = targetAlias ? undefined : hiddenRightCols.get(sIdx);
        for (const col of src.columns) {
          const colLower = col.toLowerCase();
          if (hidden?.has(colLower)) continue;
          const coalesced = coalescedLeftCols.get(`${src.alias}.${colLower}`);
          expandedItems.push({
            expr: coalesced ?? { kind: 'column', table: src.alias, name: col },
            label: col,
          });
        }
      }
    } else {
      expandedItems.push({
        expr: item.expr,
        label: item.alias ?? defaultColumnLabel(item.expr, i),
      });
    }
  }

  const needsAggregation =
    stmt.groupBy.length > 0 ||
    expandedItems.some((item) => hasAggregate(item.expr));

  const pushedPredicates = new Map<number, Expr[]>();
  const residualWhere: Expr[] = [];
  if (stmt.where) {
    for (const conjunct of splitAndConjuncts(stmt.where)) {
      const refs = collectExprSources(
        conjunct,
        sources,
        new Set<number>(),
        execSubquery.resolveSourceCols,
      );
      if (refs.size === 1) {
        const [srcIdx] = refs;
        if (srcIdx >= 0 && tableRefs[srcIdx]?.isInner) {
          const list = pushedPredicates.get(srcIdx);
          if (list) list.push(conjunct);
          else pushedPredicates.set(srcIdx, [conjunct]);
          continue;
        }
      }
      residualWhere.push(conjunct);
    }
  }

  const prefilteredSelective = new Set<number>();
  let shortCircuitEmpty = false;
  const isViewSource = (srcIdx: number): boolean => {
    if (prefilteredRows.has(srcIdx)) return false;
    const nameLower = tableRefs[srcIdx].name.toLowerCase();
    return ctx.masterRows.some(
      (r) => r.type === 'view' && r.name.toLowerCase() === nameLower,
    );
  };
  const deferredViewPredicates: [number, Expr[]][] = [];
  const predicateCost = (e: Expr): number => {
    if (e.kind === 'isNull') return 0;
    if (e.kind === 'binary') {
      if (e.op === '=' || e.op === 'IS') return 0;
      if (
        e.op === '!=' ||
        e.op === '<>' ||
        e.op === '<' ||
        e.op === '<=' ||
        e.op === '>' ||
        e.op === '>='
      )
        return 1;
      if (
        e.op === 'LIKE' ||
        e.op === 'NOT LIKE' ||
        e.op === 'GLOB' ||
        e.op === 'NOT GLOB' ||
        e.op === 'REGEXP' ||
        e.op === 'NOT REGEXP'
      )
        return 3;
      return 2;
    }
    if (e.kind === 'between' || e.kind === 'inList') return 1;
    if (e.kind === 'inSubquery' || e.kind === 'exists' || e.kind === 'subquery')
      return 4;
    return 2;
  };
  const applySingleSourcePredicates = (
    srcIdx: number,
    rawRows: CellValue[][],
    exprs: Expr[],
  ): CellValue[][] => {
    const singleSrc = [sources[srcIdx]];
    const orderedExprs =
      exprs.length > 1
        ? exprs.slice().sort((a, b) => predicateCost(a) - predicateCost(b))
        : exprs;
    const predFns = orderedExprs.map((e) =>
      compileTupleExpr(
        e,
        singleSrc,
        undefined,
        undefined,
        execSubquery,
        outerScope,
      ),
    );
    const filtered: CellValue[][] = [];
    const tmpTuple: RowTuple = [null];
    if (predFns.length === 1) {
      const p0 = predFns[0];
      for (let i = 0; i < rawRows.length; i++) {
        const r = rawRows[i];
        tmpTuple[0] = r;
        if (isTruthy(p0(tmpTuple))) filtered.push(r);
      }
      return filtered;
    }
    const pLen = predFns.length;
    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      tmpTuple[0] = r;
      let pass = true;
      for (let p = 0; p < pLen; p++) {
        if (!isTruthy(predFns[p](tmpTuple))) {
          pass = false;
          break;
        }
      }
      if (pass) filtered.push(r);
    }
    return filtered;
  };

  const neededColsBySource = new Map<number, Set<number>>();
  const collectUsedCols = (expr: Expr) => {
    switch (expr.kind) {
      case 'column': {
        const ref = resolveColumnRef(expr.table, expr.name, sources);
        if (ref && ref.kind === 'source') {
          let s = neededColsBySource.get(ref.srcIdx);
          if (!s) {
            s = new Set<number>();
            neededColsBySource.set(ref.srcIdx, s);
          }
          s.add(ref.colIdx);
        }
        break;
      }
      case 'unary':
      case 'isNull':
      case 'cast':
        collectUsedCols(expr.expr);
        break;
      case 'inSubquery':
        collectUsedCols(expr.expr);
        collectSubqueryCols(expr.query, sources, (ref) => {
          let s = neededColsBySource.get(ref.srcIdx);
          if (!s) {
            s = new Set<number>();
            neededColsBySource.set(ref.srcIdx, s);
          }
          s.add(ref.colIdx);
        });
        break;
      case 'subquery':
      case 'exists':
        collectSubqueryCols(expr.query, sources, (ref) => {
          let s = neededColsBySource.get(ref.srcIdx);
          if (!s) {
            s = new Set<number>();
            neededColsBySource.set(ref.srcIdx, s);
          }
          s.add(ref.colIdx);
        });
        break;
      case 'binary':
        collectUsedCols(expr.left);
        collectUsedCols(expr.right);
        if (expr.escape) collectUsedCols(expr.escape);
        break;
      case 'between':
        collectUsedCols(expr.expr);
        collectUsedCols(expr.low);
        collectUsedCols(expr.high);
        break;
      case 'inList':
        collectUsedCols(expr.expr);
        for (const it of expr.list) collectUsedCols(it);
        break;
      case 'case':
        if (expr.baseExpr) collectUsedCols(expr.baseExpr);
        for (const w of expr.whens) {
          collectUsedCols(w.cond);
          collectUsedCols(w.then);
        }
        if (expr.elseExpr) collectUsedCols(expr.elseExpr);
        break;
      case 'rowValue':
        for (const it of expr.items) collectUsedCols(it);
        break;
      case 'collate':
        collectUsedCols(expr.expr);
        break;
      case 'func':
        for (const a of expr.args) collectUsedCols(a);
        if (expr.filter) collectUsedCols(expr.filter);
        if (expr.over) {
          for (const p of expr.over.partitionBy) collectUsedCols(p);
          for (const o of expr.over.orderBy) collectUsedCols(o.expr);
        }
        break;
    }
  };
  for (let i = 0; i < expandedItems.length; i++) {
    if (!projectedOutputIndices || projectedOutputIndices.has(i)) {
      collectUsedCols(expandedItems[i].expr);
    }
  }
  for (const jOn of joinOnExprs) if (jOn) collectUsedCols(jOn);
  if (stmt.where) collectUsedCols(stmt.where);
  for (const g of stmt.groupBy) collectUsedCols(g);
  if (stmt.having) collectUsedCols(stmt.having);
  if (stmt.windows) {
    for (const w of stmt.windows.values()) {
      for (const p of w.partitionBy) collectUsedCols(p);
      for (const o of w.orderBy) collectUsedCols(o.expr);
    }
  }
  for (const o of stmt.orderBy) collectUsedCols(o.expr);
  if (externalKeyFilters) {
    for (const [srcIdx, list] of externalKeyFilters.entries()) {
      let s = neededColsBySource.get(srcIdx);
      if (!s) {
        s = new Set<number>();
        neededColsBySource.set(srcIdx, s);
      }
      for (let f = 0; f < list.length; f++) s.add(list[f].colIdx);
    }
  }

  const extractLiteralFilter = (
    srcIdx: number,
    exprs: Expr[],
  ): {
    colIdx: number;
    lookupSet: Set<CellValue>;
    allNonNegInts: boolean;
    intKeys: number[];
  } | null => {
    const singleSrc = [sources[srcIdx]];
    for (let i = 0; i < exprs.length; i++) {
      const e = exprs[i];
      let colExpr: Extract<Expr, { kind: 'column' }> | null = null;
      let literals: CellValue[] | null = null;
      if (e.kind === 'binary' && e.op === '=') {
        if (e.left.kind === 'column' && isConstantExpr(e.right)) {
          colExpr = e.left;
          const v = evalExpr(e.right, {}, undefined, execSubquery);
          if (v !== null) literals = [v];
        } else if (e.right.kind === 'column' && isConstantExpr(e.left)) {
          colExpr = e.right;
          const v = evalExpr(e.left, {}, undefined, execSubquery);
          if (v !== null) literals = [v];
        }
      } else if (
        e.kind === 'inList' &&
        !e.negated &&
        e.expr.kind === 'column' &&
        e.list.length > 0
      ) {
        if (e.list.every(isConstantExpr)) {
          colExpr = e.expr;
          literals = [];
          for (let k = 0; k < e.list.length; k++) {
            const v = evalExpr(e.list[k], {}, undefined, execSubquery);
            if (v !== null) literals.push(v);
          }
        }
      }
      if (!colExpr || !literals || literals.length === 0) continue;
      const ref = resolveColumnRef(colExpr.table, colExpr.name, singleSrc);
      if (ref?.kind !== 'source') continue;
      const lookupSet = new Set<CellValue>();
      const intKeySet = new Set<number>();
      let allNonNegInts = true;
      for (let k = 0; k < literals.length; k++) {
        const v = literals[k];
        lookupSet.add(v);
        if (typeof v === 'number') {
          lookupSet.add(String(v));
          if (v >= 0 && Number.isSafeInteger(v)) intKeySet.add(v);
          else allNonNegInts = false;
        } else if (typeof v === 'string') {
          const trimmed = v.trim();
          if (trimmed !== '' && !Number.isNaN(Number(trimmed))) {
            const num = Number(trimmed);
            lookupSet.add(num);
            if (num >= 0 && Number.isSafeInteger(num)) intKeySet.add(num);
            else allNonNegInts = false;
          } else {
            allNonNegInts = false;
          }
        } else {
          allNonNegInts = false;
        }
      }
      const intKeys = allNonNegInts
        ? Array.from(intKeySet).sort((a, b) => a - b)
        : [];
      return { colIdx: ref.colIdx, lookupSet, allNonNegInts, intKeys };
    }
    return null;
  };

  // Fused B-Tree Scan or Cached Table Stream -> Single-Table GROUP BY / Aggregate / DISTINCT
  if (
    stmt.from &&
    stmt.joins.length === 0 &&
    (needsAggregation || stmt.distinct) &&
    !prefilteredRows.has(0)
  ) {
    const baseName = tableRefs[0].name;
    const baseKey = baseName.toLowerCase();
    const neededSet = neededColsBySource.get(0) ?? new Set<number>();

    // Cached table / projected table streaming path (avoids tuple/projection allocs & sorts after DISTINCT!)
    let cachedRows: CellValue[][] | null = null;
    const fullCached = ctx.tableCache.get(baseKey);
    if (fullCached) {
      cachedRows = fullCached.rows;
    } else {
      const projCached = ctx.projectedTableCache.get(baseKey);
      if (projCached) {
        let allCovered = true;
        for (const c of neededSet) {
          if (c >= projCached.colMask.length || projCached.colMask[c] === 0) {
            allCovered = false;
            break;
          }
        }
        if (allCovered) cachedRows = projCached.rows;
      }
    }

    if (cachedRows !== null) {
      const extFilters = externalKeyFilters?.get(0);
      if (fullCached && stmt.where && !extFilters) {
        const cols = ctx.getTableColumns(baseName);
        const idxMatch = tryMatchCachedTableIndex(
          ctx,
          baseName,
          fullCached,
          cols,
          splitAndConjuncts(stmt.where),
          sources,
          execSubquery,
        );
        if (idxMatch) {
          const rowsRef = fullCached.rows;
          const rowIndices = idxMatch.slice.rowIndices;
          const lo = idxMatch.lo;
          const hi = idxMatch.hi;
          if (idxMatch.coveredAll) {
            const streamSingleTable = (onRow: (row: CellValue[]) => void) => {
              for (let i = lo; i < hi; i++) onRow(rowsRef[rowIndices[i]]);
            };
            return {
              sources,
              expandedItems,
              needsAggregation,
              tuples: [],
              streamSingleTable,
            };
          }
          const whereFn = compileTupleExpr(
            stmt.where,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          );
          const streamSingleTable = (onRow: (row: CellValue[]) => void) => {
            const tmpTuple: RowTuple = [null];
            for (let i = lo; i < hi; i++) {
              const row = rowsRef[rowIndices[i]];
              tmpTuple[0] = row;
              if (isTruthy(whereFn(tmpTuple))) onRow(row);
            }
          };
          return {
            sources,
            expandedItems,
            needsAggregation,
            tuples: [],
            streamSingleTable,
          };
        }
      }
      const whereFn = stmt.where
        ? compileTupleExpr(
            stmt.where,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          )
        : null;
      const rowsRef = cachedRows;
      const streamSingleTable = (onRow: (row: CellValue[]) => void) => {
        const tmpTuple: RowTuple = [null];
        const len = rowsRef.length;
        for (let i = 0; i < len; i++) {
          const row = rowsRef[i];
          if (extFilters) {
            let ok = true;
            for (let f = 0; f < extFilters.length; f++) {
              if (!extFilters[f].allowedKeys.has(row[extFilters[f].colIdx])) {
                ok = false;
                break;
              }
            }
            if (!ok) continue;
          }
          if (whereFn) {
            tmpTuple[0] = row;
            if (!isTruthy(whereFn(tmpTuple))) continue;
          }
          onRow(row);
        }
      };
      return {
        sources,
        expandedItems,
        needsAggregation,
        tuples: [],
        streamSingleTable,
      };
    }

    if (!ctx.tableCache.has(baseKey) && !ctx.projectedTableCache.has(baseKey)) {
      const master = ctx.masterRows.find(
        (r) => r.type === 'table' && r.name.toLowerCase() === baseKey,
      );
      if (master && master.rootpage > 0) {
        const colInfos = ctx.getTableColumns(master.name);
        const colCount = colInfos.length;
        const rowidAliasIdx = getRowidAliasIndex(colInfos);
        let colMask: Uint8Array | undefined;
        let maxNeededCol: number | undefined;
        if (colCount > 0 && neededSet.size < colCount) {
          colMask = new Uint8Array(colCount);
          maxNeededCol = -1;
          for (const c of neededSet) {
            if (c >= 0 && c < colCount) {
              colMask[c] = 1;
              if (c > maxNeededCol) maxNeededCol = c;
            }
          }
        }
        const extFilters = externalKeyFilters?.get(0);
        let primaryFilter:
          | { colIdx: number; allowedKeys: Set<CellValue> }
          | undefined =
          extFilters && extFilters.length > 0 ? extFilters[0] : undefined;
        const extraFilters =
          extFilters && extFilters.length > 1 ? extFilters.slice(1) : undefined;
        if (!primaryFilter && stmt.where) {
          const litFlt = extractLiteralFilter(0, splitAndConjuncts(stmt.where));
          if (litFlt) {
            primaryFilter = {
              colIdx: litFlt.colIdx,
              allowedKeys: litFlt.lookupSet,
            };
          }
        }
        const whereFn = stmt.where
          ? compileTupleExpr(
              stmt.where,
              sources,
              undefined,
              undefined,
              execSubquery,
              outerScope,
            )
          : null;

        const streamSingleTable = (onRow: (row: CellValue[]) => void) => {
          const tmpTuple: RowTuple = [null];
          scanTableRowsDirect(
            ctx.rawBytes,
            ctx.header,
            master.rootpage,
            colCount,
            rowidAliasIdx,
            (row) => {
              if (extraFilters) {
                for (let f = 0; f < extraFilters.length; f++) {
                  if (
                    !extraFilters[f].allowedKeys.has(
                      row[extraFilters[f].colIdx],
                    )
                  )
                    return;
                }
              }
              if (whereFn) {
                tmpTuple[0] = row;
                if (!isTruthy(whereFn(tmpTuple))) return;
              }
              onRow(row);
            },
            colMask,
            maxNeededCol,
            primaryFilter ? primaryFilter.colIdx : -1,
            primaryFilter ? primaryFilter.allowedKeys : undefined,
          );
        };

        return {
          sources,
          expandedItems,
          needsAggregation,
          tuples: [],
          streamSingleTable,
        };
      }
    }
  }

  for (const [srcIdx, exprs] of pushedPredicates.entries()) {
    const existingRows = prefilteredRows.get(srcIdx);
    if (existingRows !== undefined) {
      const filtered = applySingleSourcePredicates(srcIdx, existingRows, exprs);
      prefilteredRows.set(srcIdx, filtered);
      if (filtered.length < existingRows.length * 0.5) {
        prefilteredSelective.add(srcIdx);
      }
      if (filtered.length === 0) {
        shortCircuitEmpty = true;
        break;
      }
      continue;
    }
    if (isViewSource(srcIdx)) {
      deferredViewPredicates.push([srcIdx, exprs]);
      continue;
    }
    const srcName = tableRefs[srcIdx].name;
    const srcKey = srcName.toLowerCase();
    const neededSet = neededColsBySource.get(srcIdx) ?? new Set<number>();

    let rawRows: CellValue[][] | null = null;
    let totalSourceRows = 0;
    if (!ctx.tableCache.has(srcKey) && !ctx.projectedTableCache.has(srcKey)) {
      const master = ctx.masterRows.find(
        (r) => r.type === 'table' && r.name.toLowerCase() === srcKey,
      );
      if (master && master.rootpage > 0) {
        const litFlt = extractLiteralFilter(srcIdx, exprs);
        if (litFlt) {
          const colInfos = ctx.getTableColumns(master.name);
          const colCount = colInfos.length;
          const rowidAliasIdx = getRowidAliasIndex(colInfos);
          let colMask: Uint8Array | undefined;
          let maxNeededCol: number | undefined;
          if (colCount > 0 && neededSet.size < colCount) {
            colMask = new Uint8Array(colCount);
            maxNeededCol = -1;
            for (const c of neededSet) {
              if (c >= 0 && c < colCount) {
                colMask[c] = 1;
                if (c > maxNeededCol) maxNeededCol = c;
              }
            }
          }
          if (
            litFlt.colIdx === rowidAliasIdx &&
            litFlt.allNonNegInts &&
            litFlt.intKeys.length > 0 &&
            litFlt.intKeys.length <= 64
          ) {
            rawRows = findRowsByRowids(
              ctx.rawBytes,
              ctx.header,
              master.rootpage,
              litFlt.intKeys,
              colCount,
              rowidAliasIdx,
              colMask,
              maxNeededCol,
            );
            totalSourceRows = ctx.getCachedRowCount(
              master.name,
              master.rootpage,
            );
          } else {
            let indexedRows: CellValue[][] | null = null;
            if (litFlt.lookupSet.size > 0 && litFlt.lookupSet.size <= 64) {
              const colName = sources[srcIdx].columns[litFlt.colIdx];
              const idxRoot = colName
                ? ctx.getIndexRootPage(master.name, colName)
                : null;
              if (idxRoot !== null) {
                const rowidSet = new Set<number>();
                let overflowed = false;
                for (const keyVal of litFlt.lookupSet) {
                  const ids = findRowidsByIndexKey(
                    ctx.rawBytes,
                    ctx.header,
                    idxRoot,
                    keyVal,
                    5000,
                  );
                  if (ids === null) {
                    overflowed = true;
                    break;
                  }
                  for (let j = 0; j < ids.length; j++) {
                    rowidSet.add(ids[j]);
                  }
                  if (rowidSet.size > 5000) {
                    overflowed = true;
                    break;
                  }
                }
                if (!overflowed) {
                  const sortedIds = Array.from(rowidSet).sort((a, b) => a - b);
                  indexedRows = findRowsByRowids(
                    ctx.rawBytes,
                    ctx.header,
                    master.rootpage,
                    sortedIds,
                    colCount,
                    rowidAliasIdx,
                    colMask,
                    maxNeededCol,
                  );
                }
              }
            }
            if (indexedRows !== null) {
              rawRows = indexedRows;
              totalSourceRows = ctx.getCachedRowCount(
                master.name,
                master.rootpage,
              );
            } else {
              rawRows = readTableRowsFiltered(
                ctx.rawBytes,
                ctx.header,
                master.rootpage,
                colCount,
                rowidAliasIdx,
                litFlt.colIdx,
                litFlt.lookupSet,
                colMask,
                maxNeededCol,
              );
              totalSourceRows = ctx.getCachedRowCount(
                master.name,
                master.rootpage,
              );
            }
          }
        } else {
          // Try B-Tree range scan (>, >=, <, <=, BETWEEN) on rowid PK or secondary index
          const singleSrc = [sources[srcIdx]];
          const rangeMap = new Map<
            number,
            {
              minVal: CellValue | null;
              minInc: boolean;
              maxVal: CellValue | null;
              maxInc: boolean;
            }
          >();
          const updateBound = (
            colIdx: number,
            isMin: boolean,
            val: CellValue,
            inc: boolean,
          ) => {
            if (val === null) return;
            let entry = rangeMap.get(colIdx);
            if (!entry) {
              entry = {
                minVal: null,
                minInc: true,
                maxVal: null,
                maxInc: true,
              };
              rangeMap.set(colIdx, entry);
            }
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
            if (
              e.kind === 'between' &&
              !e.negated &&
              e.expr.kind === 'column' &&
              isConstantExpr(e.low) &&
              isConstantExpr(e.high)
            ) {
              const ref = resolveColumnRef(
                e.expr.table,
                e.expr.name,
                singleSrc,
              );
              if (ref && ref.kind === 'source') {
                const lo = evalExpr(e.low, {}, undefined, execSubquery);
                const hi = evalExpr(e.high, {}, undefined, execSubquery);
                if (lo !== null) updateBound(ref.colIdx, true, lo, true);
                if (hi !== null) updateBound(ref.colIdx, false, hi, true);
              }
            } else if (
              e.kind === 'binary' &&
              (e.op === '>' || e.op === '>=' || e.op === '<' || e.op === '<=')
            ) {
              if (e.left.kind === 'column' && isConstantExpr(e.right)) {
                const ref = resolveColumnRef(
                  e.left.table,
                  e.left.name,
                  singleSrc,
                );
                if (ref && ref.kind === 'source') {
                  const v = evalExpr(e.right, {}, undefined, execSubquery);
                  if (v !== null) {
                    updateBound(
                      ref.colIdx,
                      e.op === '>' || e.op === '>=',
                      v,
                      e.op === '>=' || e.op === '<=',
                    );
                  }
                }
              } else if (e.right.kind === 'column' && isConstantExpr(e.left)) {
                const ref = resolveColumnRef(
                  e.right.table,
                  e.right.name,
                  singleSrc,
                );
                if (ref && ref.kind === 'source') {
                  const v = evalExpr(e.left, {}, undefined, execSubquery);
                  if (v !== null) {
                    updateBound(
                      ref.colIdx,
                      e.op === '<' || e.op === '<=',
                      v,
                      e.op === '<=' || e.op === '>=',
                    );
                  }
                }
              }
            }
          }

          if (rangeMap.size > 0) {
            const colInfos = ctx.getTableColumns(master.name);
            const colCount = colInfos.length;
            const rowidAliasIdx = getRowidAliasIndex(colInfos);
            let colMask: Uint8Array | undefined;
            let maxNeededCol: number | undefined;
            if (colCount > 0 && neededSet.size < colCount) {
              colMask = new Uint8Array(colCount);
              maxNeededCol = -1;
              for (const c of neededSet) {
                if (c >= 0 && c < colCount) {
                  colMask[c] = 1;
                  if (c > maxNeededCol) maxNeededCol = c;
                }
              }
            }

            const pkRange =
              rowidAliasIdx >= 0 ? rangeMap.get(rowidAliasIdx) : undefined;
            if (
              pkRange &&
              (pkRange.minVal === null || typeof pkRange.minVal === 'number') &&
              (pkRange.maxVal === null || typeof pkRange.maxVal === 'number')
            ) {
              let minRid: number | null = null;
              let maxRid: number | null = null;
              if (typeof pkRange.minVal === 'number') {
                minRid = pkRange.minInc
                  ? Math.ceil(pkRange.minVal)
                  : Math.floor(pkRange.minVal) + 1;
                if (minRid < 0) minRid = 0;
              }
              if (typeof pkRange.maxVal === 'number') {
                maxRid = pkRange.maxInc
                  ? Math.floor(pkRange.maxVal)
                  : Math.ceil(pkRange.maxVal) - 1;
              }
              const rangeRows = findRowsByRowidRange(
                ctx.rawBytes,
                ctx.header,
                master.rootpage,
                minRid,
                maxRid,
                colCount,
                rowidAliasIdx,
                colMask,
                maxNeededCol,
                10000,
              );
              if (rangeRows !== null) {
                rawRows = rangeRows;
                totalSourceRows = ctx.getCachedRowCount(
                  master.name,
                  master.rootpage,
                );
              }
            }

            if (rawRows === null) {
              for (const [rColIdx, rBounds] of rangeMap) {
                const colName = sources[srcIdx].columns[rColIdx];
                const idxRoot = colName
                  ? ctx.getIndexRootPage(master.name, colName)
                  : null;
                if (idxRoot === null) continue;
                const ids = findRowidsByIndexRange(
                  ctx.rawBytes,
                  ctx.header,
                  idxRoot,
                  rBounds.minVal,
                  rBounds.minInc,
                  rBounds.maxVal,
                  rBounds.maxInc,
                  5000,
                );
                if (ids !== null) {
                  const uniqueIds = Array.from(new Set(ids)).sort(
                    (a, b) => a - b,
                  );
                  rawRows = findRowsByRowids(
                    ctx.rawBytes,
                    ctx.header,
                    master.rootpage,
                    uniqueIds,
                    colCount,
                    rowidAliasIdx,
                    colMask,
                    maxNeededCol,
                  );
                  totalSourceRows = ctx.getCachedRowCount(
                    master.name,
                    master.rootpage,
                  );
                  break;
                }
              }
            }
          }
        }
      }
    }

    let indexCoveredAll = false;
    const cachedData =
      rawRows === null ? ctx.tableCache.get(srcKey) : undefined;
    if (cachedData) {
      const cols = ctx.getTableColumns(srcName);
      const litFlt = extractLiteralFilter(srcIdx, exprs);
      if (litFlt && litFlt.lookupSet.size > 0 && litFlt.lookupSet.size <= 64) {
        const pkIdx = getOrBuildPkIndex(ctx, srcName, cols, cachedData);
        if (pkIdx && pkIdx.colIdx === litFlt.colIdx) {
          const found: CellValue[][] = [];
          if (litFlt.lookupSet.size === 1) {
            for (const keyVal of litFlt.lookupSet) {
              const ri = pkIdx.map.get(keyVal === 0 ? 0 : keyVal);
              if (ri !== undefined) found.push(cachedData.rows[ri]);
            }
          } else {
            const seen = new Set<number>();
            for (const keyVal of litFlt.lookupSet) {
              const ri = pkIdx.map.get(keyVal === 0 ? 0 : keyVal);
              if (ri !== undefined && !seen.has(ri)) {
                seen.add(ri);
                found.push(cachedData.rows[ri]);
              }
            }
          }
          rawRows = found;
          totalSourceRows = cachedData.rows.length;
        }
      }
      if (rawRows === null) {
        const idxMatch = tryMatchCachedTableIndex(
          ctx,
          srcName,
          cachedData,
          cols,
          exprs,
          [sources[srcIdx]],
          execSubquery,
        );
        if (idxMatch) {
          const count = Math.max(0, idxMatch.hi - idxMatch.lo);
          const found = new Array<CellValue[]>(count);
          const rIdx = idxMatch.slice.rowIndices;
          const srcRows = cachedData.rows;
          const lo = idxMatch.lo;
          for (let k = 0; k < count; k++) {
            found[k] = srcRows[rIdx[lo + k]];
          }
          rawRows = found;
          totalSourceRows = srcRows.length;
          indexCoveredAll = idxMatch.coveredAll;
        }
      }
    }

    if (rawRows === null) {
      rawRows = ctx.readTableRowsForQuery(srcName, neededSet);
      totalSourceRows = rawRows.length;
    }
    const filtered = indexCoveredAll
      ? rawRows
      : applySingleSourcePredicates(srcIdx, rawRows, exprs);
    prefilteredRows.set(srcIdx, filtered);
    if (filtered.length < totalSourceRows * 0.5) {
      prefilteredSelective.add(srcIdx);
    }
    if (filtered.length === 0) {
      shortCircuitEmpty = true;
      break;
    }
  }

  // Derive semi-join key filters from selective (<50%) prefiltered INNER JOIN tables across equijoins
  const sourceKeyFilters = new Map<number, ExternalKeyFilter[]>();
  if (externalKeyFilters) {
    for (const [srcIdx, list] of externalKeyFilters.entries()) {
      sourceKeyFilters.set(srcIdx, list.slice());
    }
  }

  if (!shortCircuitEmpty && prefilteredSelective.size > 0) {
    for (let j = 0; j < stmt.joins.length; j++) {
      const join = stmt.joins[j];
      const jOn = joinOnExprs[j];
      if (join.type !== 'INNER' || !jOn) continue;
      if (jOn.kind !== 'binary' || jOn.op !== '=') continue;
      const { left, right } = jOn;
      if (left.kind !== 'column' || right.kind !== 'column') continue;
      const rightSrcIdx = j + 1;
      const prefixSources = sources.slice(0, rightSrcIdx + 1);
      const leftRef = resolveColumnRef(left.table, left.name, prefixSources);
      const rightRef = resolveColumnRef(right.table, right.name, prefixSources);
      if (leftRef?.kind !== 'source' || !rightRef || rightRef.kind !== 'source')
        continue;

      let filteredSide: { srcIdx: number; colIdx: number } | null = null;
      let targetSide: { srcIdx: number; colIdx: number } | null = null;
      if (
        prefilteredSelective.has(leftRef.srcIdx) &&
        !prefilteredRows.has(rightRef.srcIdx) &&
        tableRefs[leftRef.srcIdx]?.isInner &&
        tableRefs[rightRef.srcIdx]?.isInner
      ) {
        filteredSide = leftRef;
        targetSide = rightRef;
      } else if (
        prefilteredSelective.has(rightRef.srcIdx) &&
        !prefilteredRows.has(leftRef.srcIdx) &&
        tableRefs[rightRef.srcIdx]?.isInner &&
        tableRefs[leftRef.srcIdx]?.isInner
      ) {
        filteredSide = rightRef;
        targetSide = leftRef;
      }

      if (filteredSide && targetSide) {
        const fRows = prefilteredRows.get(filteredSide.srcIdx);
        if (!fRows) continue;
        const allowedKeys = new Set<CellValue>();
        const fCol = filteredSide.colIdx;
        for (let i = 0; i < fRows.length; i++) {
          const k = fRows[i][fCol];
          if (k !== null) allowedKeys.add(k);
        }
        if (allowedKeys.size === 0) {
          shortCircuitEmpty = true;
          break;
        }
        const entry: ExternalKeyFilter = {
          colIdx: targetSide.colIdx,
          colName: sources[targetSide.srcIdx].columns[targetSide.colIdx],
          allowedKeys,
        };
        const list = sourceKeyFilters.get(targetSide.srcIdx);
        if (list) list.push(entry);
        else sourceKeyFilters.set(targetSide.srcIdx, [entry]);
      }
    }
  }

  // Evaluate deferred view predicates with pushed semi-join + literal filters
  if (!shortCircuitEmpty && deferredViewPredicates.length > 0) {
    for (const [srcIdx, exprs] of deferredViewPredicates) {
      const existingFilters = sourceKeyFilters.get(srcIdx);
      const litFlt = extractLiteralFilter(srcIdx, exprs);
      const combinedFilters = existingFilters ? existingFilters.slice() : [];
      if (litFlt && litFlt.lookupSet.size > 0 && litFlt.lookupSet.size <= 256) {
        combinedFilters.push({
          colIdx: litFlt.colIdx,
          colName: sources[srcIdx].columns[litFlt.colIdx],
          allowedKeys: litFlt.lookupSet,
        });
      }
      let rawRows: CellValue[][] | null = null;
      if (combinedFilters.length > 0) {
        rawRows = readViewFiltered(
          ctx,
          tableRefs[srcIdx].name,
          combinedFilters,
          execSubquery,
        );
      }
      if (rawRows === null) {
        rawRows = ctx.readTableData(tableRefs[srcIdx].name).rows;
      }
      const filtered = applySingleSourcePredicates(srcIdx, rawRows, exprs);
      prefilteredRows.set(srcIdx, filtered);
      if (filtered.length === 0) {
        shortCircuitEmpty = true;
        break;
      }
    }
  }

  const loadSourceRows = (srcIdx: number): LoadedSourceRows => {
    const pre = prefilteredRows.get(srcIdx);
    if (pre) return { rows: pre };
    const neededSet = neededColsBySource.get(srcIdx) ?? new Set<number>();
    const filters = sourceKeyFilters.get(srcIdx);
    if (filters && filters.length > 0) {
      const srcName = tableRefs[srcIdx].name;
      const srcKey = srcName.toLowerCase();
      const viewFiltered = readViewFiltered(
        ctx,
        srcName,
        filters,
        execSubquery,
        neededSet,
      );
      if (viewFiltered !== null) {
        return { rows: viewFiltered };
      }
      if (!ctx.tableCache.has(srcKey)) {
        const master = ctx.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === srcKey,
        );
        if (master && master.rootpage > 0) {
          const colInfos = ctx.getTableColumns(master.name);
          const colCount = colInfos.length;
          const rowidAliasIdx = getRowidAliasIndex(colInfos);
          let colMask: Uint8Array | undefined;
          let maxNeededCol: number | undefined;
          if (colCount > 0 && neededSet.size < colCount) {
            colMask = new Uint8Array(colCount);
            maxNeededCol = -1;
            for (const c of neededSet) {
              if (c >= 0 && c < colCount) {
                colMask[c] = 1;
                if (c > maxNeededCol) maxNeededCol = c;
              }
            }
          }
          const f0 = filters[0];
          let rows: CellValue[][] | null = null;
          if (f0.allowedKeys.size > 0 && f0.allowedKeys.size <= 64) {
            if (f0.colIdx === rowidAliasIdx) {
              const intKeys = new Set<number>();
              let allInts = true;
              for (const v of f0.allowedKeys) {
                if (
                  typeof v === 'number' &&
                  v >= 0 &&
                  Number.isSafeInteger(v)
                ) {
                  intKeys.add(v);
                } else if (typeof v === 'string') {
                  const n = Number(v);
                  if (v.trim() !== '' && n >= 0 && Number.isSafeInteger(n))
                    intKeys.add(n);
                  else {
                    allInts = false;
                    break;
                  }
                } else {
                  allInts = false;
                  break;
                }
              }
              if (allInts && intKeys.size > 0) {
                rows = findRowsByRowids(
                  ctx.rawBytes,
                  ctx.header,
                  master.rootpage,
                  Array.from(intKeys).sort((a, b) => a - b),
                  colCount,
                  rowidAliasIdx,
                  colMask,
                  maxNeededCol,
                );
              }
            } else {
              const idxRoot = ctx.getIndexRootPage(master.name, f0.colName);
              if (idxRoot !== null) {
                const rowidSet = new Set<number>();
                let overflowed = false;
                for (const v of f0.allowedKeys) {
                  const ids = findRowidsByIndexKey(
                    ctx.rawBytes,
                    ctx.header,
                    idxRoot,
                    v,
                    5000,
                  );
                  if (ids === null) {
                    overflowed = true;
                    break;
                  }
                  for (let j = 0; j < ids.length; j++) rowidSet.add(ids[j]);
                  if (rowidSet.size > 5000) {
                    overflowed = true;
                    break;
                  }
                }
                if (!overflowed) {
                  rows = findRowsByRowids(
                    ctx.rawBytes,
                    ctx.header,
                    master.rootpage,
                    Array.from(rowidSet).sort((a, b) => a - b),
                    colCount,
                    rowidAliasIdx,
                    colMask,
                    maxNeededCol,
                  );
                }
              }
            }
          }
          if (rows === null) {
            rows = readTableRowsFiltered(
              ctx.rawBytes,
              ctx.header,
              master.rootpage,
              colCount,
              rowidAliasIdx,
              f0.colIdx,
              f0.allowedKeys,
              colMask,
              maxNeededCol,
            );
          }
          return {
            rows,
            inlineFilters: filters.length > 1 ? filters.slice(1) : undefined,
          };
        }
      }
    }
    return {
      rows: ctx.readTableRowsForQuery(tableRefs[srcIdx].name, neededSet),
      inlineFilters: filters && filters.length > 0 ? filters : undefined,
    };
  };

  let tuples: RowTuple[] = [];
  if (!stmt.from) {
    if (residualWhere.length === 0) {
      tuples = [[]];
    } else {
      const emptyTuple: RowTuple = [];
      let pass = true;
      for (let p = 0; p < residualWhere.length; p++) {
        const predFn = compileTupleExpr(
          residualWhere[p],
          sources,
          undefined,
          undefined,
          execSubquery,
          outerScope,
        );
        if (!isTruthy(predFn(emptyTuple))) {
          pass = false;
          break;
        }
      }
      tuples = pass ? [emptyTuple] : [];
    }
  } else if (!shortCircuitEmpty) {
    // Fused streaming 2-table INNER JOIN for aggregation when FROM table is larger & uncached:
    // Load smaller right table into a hash map and stream larger FROM table directly off B-Tree.
    if (
      needsAggregation &&
      stmt.joins.length === 1 &&
      stmt.joins[0].type === 'INNER' &&
      !prefilteredRows.has(0)
    ) {
      const jOn = joinOnExprs[0];
      if (
        jOn &&
        jOn.kind === 'binary' &&
        jOn.op === '=' &&
        jOn.left.kind === 'column' &&
        jOn.right.kind === 'column'
      ) {
        const leftRef = resolveColumnRef(
          jOn.left.table,
          jOn.left.name,
          sources,
        );
        const rightRef = resolveColumnRef(
          jOn.right.table,
          jOn.right.name,
          sources,
        );
        let col0 = -1;
        let col1 = -1;
        if (leftRef?.kind === 'source' && rightRef?.kind === 'source') {
          if (leftRef.srcIdx === 0 && rightRef.srcIdx === 1) {
            col0 = leftRef.colIdx;
            col1 = rightRef.colIdx;
          } else if (leftRef.srcIdx === 1 && rightRef.srcIdx === 0) {
            col0 = rightRef.colIdx;
            col1 = leftRef.colIdx;
          }
        }
        if (col0 >= 0 && col1 >= 0) {
          const baseName = tableRefs[0].name;
          const baseKey = baseName.toLowerCase();
          if (
            !ctx.tableCache.has(baseKey) &&
            !ctx.projectedTableCache.has(baseKey)
          ) {
            const master0 = ctx.masterRows.find(
              (r) => r.type === 'table' && r.name.toLowerCase() === baseKey,
            );
            if (master0 && master0.rootpage > 0) {
              const est0 = ctx.getCachedRowCount(
                master0.name,
                master0.rootpage,
              );
              let est1 = Infinity;
              const pre1 = prefilteredRows.get(1);
              if (pre1) {
                est1 = pre1.length;
              } else {
                const key1 = tableRefs[1].name.toLowerCase();
                const c1 =
                  ctx.tableCache.get(key1) ?? ctx.projectedTableCache.get(key1);
                if (c1) {
                  est1 = c1.rows.length;
                } else {
                  const m1 = ctx.masterRows.find(
                    (r) => r.type === 'table' && r.name.toLowerCase() === key1,
                  );
                  if (m1 && m1.rootpage > 0) {
                    est1 = ctx.getCachedRowCount(m1.name, m1.rootpage);
                  }
                }
              }

              if (est0 > est1) {
                const rightLoaded = loadSourceRows(1);
                const rightRows = rightLoaded.rows;
                const rFlts = rightLoaded.inlineFilters;
                const rFltLen = rFlts ? rFlts.length : 0;
                const uniqueRight = new Map<CellValue, CellValue[]>();
                let multiRight: Map<CellValue, CellValue[][]> | null = null;
                for (let i = 0; i < rightRows.length; i++) {
                  const r = rightRows[i];
                  if (rFlts && rFltLen > 0) {
                    let ok = true;
                    for (let f = 0; f < rFltLen; f++) {
                      if (!rFlts[f].allowedKeys.has(r[rFlts[f].colIdx])) {
                        ok = false;
                        break;
                      }
                    }
                    if (!ok) continue;
                  }
                  const k = r[col1];
                  if (k === null) continue;
                  if (multiRight !== null) {
                    const b = multiRight.get(k);
                    if (b) b.push(r);
                    else {
                      const prev = uniqueRight.get(k);
                      if (prev !== undefined) multiRight.set(k, [prev, r]);
                      else uniqueRight.set(k, r);
                    }
                  } else {
                    const prev = uniqueRight.get(k);
                    if (prev !== undefined) {
                      multiRight = new Map<CellValue, CellValue[][]>();
                      multiRight.set(k, [prev, r]);
                    } else {
                      uniqueRight.set(k, r);
                    }
                  }
                }

                if (uniqueRight.size === 0) {
                  return {
                    sources,
                    expandedItems,
                    needsAggregation,
                    tuples: [],
                  };
                }

                const colInfos0 = ctx.getTableColumns(master0.name);
                const colCount0 = colInfos0.length;
                const rowidAliasIdx0 = getRowidAliasIndex(colInfos0);
                const neededSet0 =
                  neededColsBySource.get(0) ?? new Set<number>();
                let colMask0: Uint8Array | undefined;
                let maxNeededCol0: number | undefined;
                if (colCount0 > 0 && neededSet0.size < colCount0) {
                  colMask0 = new Uint8Array(colCount0);
                  maxNeededCol0 = -1;
                  for (const c of neededSet0) {
                    if (c >= 0 && c < colCount0) {
                      colMask0[c] = 1;
                      if (c > maxNeededCol0) maxNeededCol0 = c;
                    }
                  }
                }

                const flts0 = sourceKeyFilters.get(0);
                const primaryFCol0 =
                  flts0 && flts0.length > 0 ? flts0[0].colIdx : col0;
                const primaryFSet0: { has(v: CellValue): boolean } =
                  flts0 && flts0.length > 0
                    ? flts0[0].allowedKeys
                    : uniqueRight;
                const extraFlts0 =
                  flts0 && flts0.length > 1 ? flts0.slice(1) : undefined;
                const resPredFns =
                  residualWhere.length > 0
                    ? residualWhere.map((e) =>
                        compileTupleExpr(
                          e,
                          sources,
                          undefined,
                          undefined,
                          execSubquery,
                          outerScope,
                        ),
                      )
                    : null;
                const mRight = multiRight;

                const streamTuples = (onTuple: (tuple: RowTuple) => void) => {
                  const tmpTuple: RowTuple = [null, null];
                  scanTableRowsDirect(
                    ctx.rawBytes,
                    ctx.header,
                    master0.rootpage,
                    colCount0,
                    rowidAliasIdx0,
                    (rowBuf) => {
                      if (extraFlts0) {
                        for (let f = 0; f < extraFlts0.length; f++) {
                          if (
                            !extraFlts0[f].allowedKeys.has(
                              rowBuf[extraFlts0[f].colIdx],
                            )
                          )
                            return;
                        }
                      }
                      const k = rowBuf[col0];
                      if (k === null) return;
                      if (mRight === null) {
                        const rMatch = uniqueRight.get(k);
                        if (rMatch === undefined) return;
                        tmpTuple[0] = rowBuf;
                        tmpTuple[1] = rMatch;
                        if (resPredFns) {
                          for (let p = 0; p < resPredFns.length; p++) {
                            if (!isTruthy(resPredFns[p](tmpTuple))) return;
                          }
                        }
                        onTuple(tmpTuple);
                      } else {
                        const matches = mRight.get(k);
                        if (matches !== undefined) {
                          tmpTuple[0] = rowBuf;
                          for (let m = 0; m < matches.length; m++) {
                            tmpTuple[1] = matches[m];
                            if (resPredFns) {
                              let pass = true;
                              for (let p = 0; p < resPredFns.length; p++) {
                                if (!isTruthy(resPredFns[p](tmpTuple))) {
                                  pass = false;
                                  break;
                                }
                              }
                              if (!pass) continue;
                            }
                            onTuple(tmpTuple);
                          }
                        } else {
                          const rMatch = uniqueRight.get(k);
                          if (rMatch !== undefined) {
                            tmpTuple[0] = rowBuf;
                            tmpTuple[1] = rMatch;
                            if (resPredFns) {
                              for (let p = 0; p < resPredFns.length; p++) {
                                if (!isTruthy(resPredFns[p](tmpTuple))) return;
                              }
                            }
                            onTuple(tmpTuple);
                          }
                        }
                      }
                    },
                    colMask0,
                    maxNeededCol0,
                    primaryFCol0,
                    primaryFSet0,
                    false,
                  );
                };

                return {
                  sources,
                  expandedItems,
                  needsAggregation,
                  tuples: [],
                  streamTuples,
                };
              }
            }
          }
        }
      }
    }

    const baseLoaded = loadSourceRows(0);
    let baseRows = baseLoaded.rows;
    if (baseLoaded.inlineFilters) {
      const flt = baseLoaded.inlineFilters;
      const filteredBase: CellValue[][] = [];
      if (flt.length === 1) {
        const c0 = flt[0].colIdx;
        const s0 = flt[0].allowedKeys;
        for (let i = 0; i < baseRows.length; i++) {
          if (s0.has(baseRows[i][c0])) filteredBase.push(baseRows[i]);
        }
      } else {
        for (let i = 0; i < baseRows.length; i++) {
          const r = baseRows[i];
          let ok = true;
          for (let f = 0; f < flt.length; f++) {
            if (!flt[f].allowedKeys.has(r[flt[f].colIdx])) {
              ok = false;
              break;
            }
          }
          if (ok) filteredBase.push(r);
        }
      }
      baseRows = filteredBase;
    }

    // Single-table fast path: avoid allocating baseRows.length 1-element RowTuple wrappers
    if (stmt.joins.length === 0) {
      let rowsOut = baseRows;
      if (residualWhere.length > 0 && rowsOut.length > 0) {
        const predFns = residualWhere.map((e) =>
          compileTupleExpr(
            e,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          ),
        );
        const filtered: CellValue[][] = [];
        const tmpTuple: RowTuple = [null];
        for (let i = 0; i < rowsOut.length; i++) {
          tmpTuple[0] = rowsOut[i];
          let pass = true;
          for (let p = 0; p < predFns.length; p++) {
            if (!isTruthy(predFns[p](tmpTuple))) {
              pass = false;
              break;
            }
          }
          if (pass) filtered.push(rowsOut[i]);
        }
        rowsOut = filtered;
      }
      return {
        sources,
        expandedItems,
        needsAggregation,
        tuples: [],
        singleTableRows: rowsOut,
      };
    }

    const totalSources = sources.length;
    const initialTuples = new Array<RowTuple>(baseRows.length);
    for (let i = 0; i < baseRows.length; i++) {
      const t = new Array<CellValue[] | null>(totalSources);
      t[0] = baseRows[i];
      initialTuples[i] = t;
    }

    if (stmt.joins.length > 0) {
      const joinRes = executeJoins({
        ctx,
        joins: stmt.joins,
        joinOnExprs,
        sources,
        tableRefs,
        prefilteredRows,
        sourceKeyFilters,
        neededColsBySource,
        loadSourceRows,
        initialTuples,
        execSubquery,
        outerScope,
        allowStreamFinal: needsAggregation,
      });
      if (joinRes.streamTuples) {
        let streamTuples = joinRes.streamTuples;
        if (residualWhere.length > 0) {
          const predFns = residualWhere.map((e) =>
            compileTupleExpr(
              e,
              sources,
              undefined,
              undefined,
              execSubquery,
              outerScope,
            ),
          );
          const rawStream = streamTuples;
          streamTuples = (onTuple) => {
            rawStream((t) => {
              for (let p = 0; p < predFns.length; p++) {
                if (!isTruthy(predFns[p](t))) return;
              }
              onTuple(t);
            });
          };
        }
        return {
          sources,
          expandedItems,
          needsAggregation,
          tuples: [],
          streamTuples,
        };
      }
      tuples = joinRes.tuples;
    } else {
      tuples = initialTuples;
    }

    if (residualWhere.length > 0 && tuples.length > 0) {
      const predFns = residualWhere.map((e) =>
        compileTupleExpr(
          e,
          sources,
          undefined,
          undefined,
          execSubquery,
          outerScope,
        ),
      );
      const filtered: RowTuple[] = [];
      for (let i = 0; i < tuples.length; i++) {
        const t = tuples[i];
        let pass = true;
        for (let p = 0; p < predFns.length; p++) {
          if (!isTruthy(predFns[p](t))) {
            pass = false;
            break;
          }
        }
        if (pass) filtered.push(t);
      }
      tuples = filtered;
    }
  }

  return { sources, expandedItems, needsAggregation, tuples };
}
