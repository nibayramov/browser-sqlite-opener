import type { MasterRow } from '../binary/types';
import type {
  CellValue,
  ColumnInfo,
  CompiledExprFn,
  CompiledSource,
  RowTuple,
} from '../core/types';
import { isTruthy } from '../core/values';
import { compileTupleExpr } from '../eval/compiler';
import {
  collectExprSources,
  defaultColumnLabel,
  hasAggregate,
  resolveColumnRef,
  type SubqueryExecutor,
} from '../eval/expressions';
import { getRowidAliasIndex } from '../schema/constraints';
import type { Expr } from '../sql/ast';
import { SqlParser } from '../sql/parser';
import { tokenize } from '../sql/tokenizer';
import type {
  EngineContext,
  ExternalKeyFilter,
  LazyViewPlan,
  StreamingJoinViewPlan,
} from './types';

/**
 * Extracts a view's output column names from its SELECT AST without executing the view.
 */
export function getViewColumnNames(
  ctx: EngineContext,
  viewName: string,
  sql: string | null,
): string[] {
  const key = viewName.toLowerCase();
  const cachedView = ctx.viewCache.get(key);
  if (cachedView) return cachedView.columns;
  const cachedStreaming = ctx.streamingJoinViewCache.get(key);
  if (cachedStreaming) return cachedStreaming.columns;
  const cachedLazy = ctx.lazyViewCache.get(key);
  if (cachedLazy) return cachedLazy.columns;
  if (!sql) return [];
  const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
  if (!asMatch) return [];
  try {
    const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
    const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
    if (stmt?.kind !== 'select') return [];
    const sources: { alias: string; columns: string[] }[] = [];
    if (stmt.from) {
      sources.push({
        alias: (stmt.from.alias ?? stmt.from.name).toLowerCase(),
        columns: ctx.getSourceColumnNames(stmt.from.name),
      });
      for (const join of stmt.joins) {
        sources.push({
          alias: (join.table.alias ?? join.table.name).toLowerCase(),
          columns: ctx.getSourceColumnNames(join.table.name),
        });
      }
    }
    const labels: string[] = [];
    for (let i = 0; i < stmt.items.length; i++) {
      const item = stmt.items[i];
      if (item.expr.kind === 'star') {
        const targetAlias = item.expr.table?.toLowerCase();
        const matching = targetAlias
          ? sources.filter((s) => s.alias === targetAlias)
          : sources;
        for (const src of matching) {
          for (const col of src.columns) labels.push(col);
        }
      } else {
        labels.push(item.alias ?? defaultColumnLabel(item.expr, i));
      }
    }
    return labels;
  } catch {
    return ctx.readTableData(viewName).columns;
  }
}

/**
 * Extracts a view's output column metadata (including declared types traced back
 * to underlying table/view columns, matching SQLite's PRAGMA table_info for views).
 */
export function getViewColumnInfos(
  ctx: EngineContext,
  viewName: string,
  sql: string | null,
  visited: Set<string> = new Set(),
): ColumnInfo[] {
  const key = viewName.toLowerCase();
  if (visited.has(key)) return [];
  visited.add(key);

  const normalizeType = (t: string | undefined): string => {
    if (!t || t.toUpperCase() === 'ANY') return '';
    return t;
  };

  if (sql) {
    const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
    if (asMatch) {
      try {
        const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
        const stmt = new SqlParser(
          tokenize(selectSql),
          selectSql,
        ).parseSingle();
        if (stmt && stmt.kind === 'select') {
          const sources: {
            alias: string;
            tableName: string;
            cols: ColumnInfo[];
          }[] = [];
          const addSrc = (ref: NonNullable<typeof stmt.from>) => {
            const alias = (ref.alias ?? ref.name).toLowerCase();
            const tblLower = ref.name.toLowerCase();
            const cols = visited.has(tblLower)
              ? []
              : ctx.getTableColumns(ref.name);
            sources.push({ alias, tableName: tblLower, cols });
          };
          if (stmt.from) {
            addSrc(stmt.from);
            for (const join of stmt.joins) addSrc(join.table);
          }

          const out: ColumnInfo[] = [];
          for (let i = 0; i < stmt.items.length; i++) {
            const item = stmt.items[i];
            if (item.expr.kind === 'star') {
              const targetAlias = item.expr.table?.toLowerCase();
              const matching = targetAlias
                ? sources.filter(
                    (s) =>
                      s.alias === targetAlias || s.tableName === targetAlias,
                  )
                : sources;
              for (const src of matching) {
                for (const col of src.cols) {
                  out.push({
                    cid: out.length,
                    name: col.name,
                    type: normalizeType(col.type),
                    notnull: false,
                    dflt_value: null,
                    pk: false,
                  });
                }
              }
            } else {
              const label = item.alias ?? defaultColumnLabel(item.expr, i);
              let resolvedType = '';
              if (item.expr.kind === 'column') {
                const colLower = item.expr.name.toLowerCase();
                const tblFilter = item.expr.table?.toLowerCase();
                for (const src of sources) {
                  if (
                    tblFilter &&
                    src.alias !== tblFilter &&
                    src.tableName !== tblFilter
                  )
                    continue;
                  const hit = src.cols.find(
                    (c) => c.name.toLowerCase() === colLower,
                  );
                  if (hit) {
                    resolvedType = normalizeType(hit.type);
                    break;
                  }
                }
              }
              out.push({
                cid: out.length,
                name: label,
                type: resolvedType,
                notnull: false,
                dflt_value: null,
                pk: false,
              });
            }
          }
          return out;
        }
      } catch {
        // Fall through to column names fallback
      }
    }
  }

  const colNames = getViewColumnNames(ctx, viewName, sql);
  return colNames.map((name, cid) => ({
    cid,
    name,
    type: '',
    notnull: false,
    dflt_value: null,
    pk: false,
  }));
}

/**
 * Builds a StreamingJoinViewPlan for non-aggregated, non-ordered star-join views
 * (such as Northwind's Invoices & Order Details Extended) where one large fact table
 * joins 1-to-1 against small dimension tables. Instead of materializing 609k joined
 * RowTuple arrays upfront, pagination streams the fact B-Tree with key-only probing
 * and only decodes full rows for the requested [offset, offset + limit) slice.
 */
export function getOrBuildStreamingJoinViewPlan(
  ctx: EngineContext,
  viewName: string,
  sql: string,
): StreamingJoinViewPlan | null {
  const key = viewName.toLowerCase();
  if (ctx.streamingJoinViewCache.has(key)) {
    return ctx.streamingJoinViewCache.get(key) ?? null;
  }

  const fail = (): null => {
    ctx.streamingJoinViewCache.set(key, null);
    return null;
  };

  const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
  if (!asMatch) return fail();
  const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
  const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
  if (
    stmt?.kind !== 'select' ||
    !stmt.from ||
    stmt.joins.length === 0 ||
    (stmt.unions && stmt.unions.length > 0) ||
    stmt.distinct ||
    stmt.orderBy.length > 0 ||
    stmt.groupBy.length > 0 ||
    stmt.limit !== undefined ||
    stmt.offset !== undefined
  ) {
    return fail();
  }

  for (const jn of stmt.joins) {
    if (
      jn.type !== 'INNER' ||
      !jn.on ||
      jn.on.kind !== 'binary' ||
      jn.on.op !== '='
    )
      return fail();
    if (jn.on.left.kind !== 'column' || jn.on.right.kind !== 'column')
      return fail();
  }

  const sources: CompiledSource[] = [];
  const masters: MasterRow[] = [];
  const rowCounts: number[] = [];

  const addSrc = (name: string, alias?: string): boolean => {
    const k = name.toLowerCase();
    const m = ctx.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === k,
    );
    if (!m || m.rootpage <= 0) return false;
    const cols = ctx.getSourceColumnNames(m.name);
    const colMap = new Map<string, number>();
    cols.forEach((c, i) => {
      colMap.set(c.toLowerCase(), i);
    });
    sources.push({
      alias: (alias ?? name).toLowerCase(),
      tableName: m.name,
      columns: cols,
      colMap,
    });
    masters.push(m);
    rowCounts.push(ctx.getCachedRowCount(m.name, m.rootpage));
    return true;
  };

  if (!addSrc(stmt.from.name, stmt.from.alias)) return fail();
  for (const jn of stmt.joins) {
    if (!addSrc(jn.table.name, jn.table.alias)) return fail();
  }

  let factSrcIdx = -1;
  let maxRows = 0;
  for (let s = 0; s < rowCounts.length; s++) {
    if (rowCounts[s] > maxRows) {
      maxRows = rowCounts[s];
      factSrcIdx = s;
    }
  }
  if (factSrcIdx <= 0 || maxRows < 10000) return fail();
  for (let s = 0; s < rowCounts.length; s++) {
    if (s !== factSrcIdx && rowCounts[s] >= maxRows * 0.25) return fail();
  }
  if (ctx.tableCache.has(masters[factSrcIdx].name.toLowerCase())) return fail();

  const expandedItems: { expr: Expr; label: string }[] = [];
  for (let i = 0; i < stmt.items.length; i++) {
    const item = stmt.items[i];
    if (item.expr.kind === 'star') {
      const targetAlias = item.expr.table?.toLowerCase();
      const matching = targetAlias
        ? sources.filter((s) => s.alias === targetAlias)
        : sources;
      for (const src of matching) {
        for (const col of src.columns) {
          expandedItems.push({
            expr: { kind: 'column', table: src.alias, name: col },
            label: col,
          });
        }
      }
    } else {
      if (hasAggregate(item.expr)) return fail();
      expandedItems.push({
        expr: item.expr,
        label: item.alias ?? defaultColumnLabel(item.expr, i),
      });
    }
  }

  if (stmt.where) {
    const whereRefs = collectExprSources(stmt.where, sources);
    if (whereRefs.has(factSrcIdx)) return fail();
  }

  const joinOrder: number[] = [];
  const joinedSet = new Set<number>([0]);
  const remaining: number[] = [];
  for (let k = 0; k < stmt.joins.length; k++) remaining.push(k);
  while (remaining.length > 0) {
    let bestPos = 0;
    let bestSize = Infinity;
    for (let idx = 0; idx < remaining.length; idx++) {
      const jIdx = remaining[idx];
      const rSrc = jIdx + 1;
      const onExpr = stmt.joins[jIdx].on;
      if (!onExpr) continue;
      const refs = collectExprSources(onExpr, sources);
      let ready = true;
      for (const s of refs) {
        if (s !== rSrc && !joinedSet.has(s)) {
          ready = false;
          break;
        }
      }
      if (!ready) continue;
      const est = rowCounts[rSrc];
      if (est < bestSize) {
        bestSize = est;
        bestPos = idx;
      }
    }
    const chosen = remaining.splice(bestPos, 1)[0];
    joinOrder.push(chosen);
    joinedSet.add(chosen + 1);
  }

  const factPosInOrder = joinOrder.indexOf(factSrcIdx - 1);
  if (factPosInOrder < 0) return fail();
  const postJoinIndices = joinOrder.slice(factPosInOrder + 1);
  if (postJoinIndices.length > 1) return fail();

  const neededColsBySource = new Map<number, Set<number>>();
  const collectCols = (expr: Expr) => {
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
      case 'inSubquery':
        collectCols(expr.expr);
        break;
      case 'binary':
        collectCols(expr.left);
        collectCols(expr.right);
        break;
      case 'between':
        collectCols(expr.expr);
        collectCols(expr.low);
        collectCols(expr.high);
        break;
      case 'inList':
        collectCols(expr.expr);
        for (const it of expr.list) collectCols(it);
        break;
      case 'case':
        for (const w of expr.whens) {
          collectCols(w.cond);
          collectCols(w.then);
        }
        if (expr.elseExpr) collectCols(expr.elseExpr);
        break;
      case 'func':
        for (const a of expr.args) collectCols(a);
        break;
    }
  };
  for (const it of expandedItems) collectCols(it.expr);
  for (const jn of stmt.joins) if (jn.on) collectCols(jn.on);
  if (stmt.where) collectCols(stmt.where);

  const totalSources = sources.length;
  const baseRows = ctx.readTableRowsForQuery(
    masters[0].name,
    neededColsBySource.get(0) ?? new Set<number>(),
  );
  let tuples: RowTuple[] = new Array<RowTuple>(baseRows.length);
  for (let i = 0; i < baseRows.length; i++) {
    const t = new Array<CellValue[] | null>(totalSources);
    t[0] = baseRows[i];
    tuples[i] = t;
  }

  const activeJoined = new Set<number>([0]);
  for (let p = 0; p < factPosInOrder; p++) {
    const j = joinOrder[p];
    const rightSrcIdx = j + 1;
    const onBin = stmt.joins[j].on as Extract<Expr, { kind: 'binary' }>;
    const lCol = onBin.left as Extract<Expr, { kind: 'column' }>;
    const rCol = onBin.right as Extract<Expr, { kind: 'column' }>;
    const lRef = resolveColumnRef(lCol.table, lCol.name, sources);
    const rRef = resolveColumnRef(rCol.table, rCol.name, sources);
    if (lRef?.kind !== 'source' || !rRef || rRef.kind !== 'source')
      return fail();

    let hLeftSrc = -1,
      hLeftCol = -1,
      hRightCol = -1;
    if (rRef.srcIdx === rightSrcIdx && activeJoined.has(lRef.srcIdx)) {
      hLeftSrc = lRef.srcIdx;
      hLeftCol = lRef.colIdx;
      hRightCol = rRef.colIdx;
    } else if (lRef.srcIdx === rightSrcIdx && activeJoined.has(rRef.srcIdx)) {
      hLeftSrc = rRef.srcIdx;
      hLeftCol = rRef.colIdx;
      hRightCol = lRef.colIdx;
    } else {
      return fail();
    }
    activeJoined.add(rightSrcIdx);

    const rightRows = ctx.readTableRowsForQuery(
      masters[rightSrcIdx].name,
      neededColsBySource.get(rightSrcIdx) ?? new Set<number>(),
    );

    if (tuples.length <= rightRows.length) {
      const leftMap = new Map<CellValue, RowTuple[]>();
      for (let i = 0; i < tuples.length; i++) {
        const lt = tuples[i];
        const k = lt[hLeftSrc]?.[hLeftCol] ?? null;
        if (k === null) continue;
        const b = leftMap.get(k);
        if (b) b.push(lt);
        else leftMap.set(k, [lt]);
      }
      const next: RowTuple[] = [];
      for (let i = 0; i < rightRows.length; i++) {
        const r = rightRows[i];
        const k = r[hRightCol];
        if (k === null) continue;
        const matches = leftMap.get(k);
        if (!matches) continue;
        for (let m = 0; m < matches.length; m++) {
          const combined = matches[m].slice();
          combined[rightSrcIdx] = r;
          next.push(combined);
        }
      }
      tuples = next;
    } else {
      const rightMap = new Map<CellValue, CellValue[][]>();
      for (let i = 0; i < rightRows.length; i++) {
        const r = rightRows[i];
        const k = r[hRightCol];
        if (k === null) continue;
        const b = rightMap.get(k);
        if (b) b.push(r);
        else rightMap.set(k, [r]);
      }
      const next: RowTuple[] = [];
      for (let i = 0; i < tuples.length; i++) {
        const lt = tuples[i];
        const k = lt[hLeftSrc]?.[hLeftCol] ?? null;
        if (k === null) continue;
        const matches = rightMap.get(k);
        if (!matches) continue;
        for (let m = 0; m < matches.length; m++) {
          const combined = lt.slice();
          combined[rightSrcIdx] = matches[m];
          next.push(combined);
        }
      }
      tuples = next;
    }
  }

  const start = performance.now();
  const execSubquery: SubqueryExecutor = (q) => ctx.executeSelect(q, start);
  if (stmt.where) {
    const whereFn = compileTupleExpr(
      stmt.where,
      sources,
      undefined,
      undefined,
      execSubquery,
    );
    tuples = tuples.filter((t) => isTruthy(whereFn(t)));
  }

  const factJoin = stmt.joins[factSrcIdx - 1];
  const fOn = factJoin.on as Extract<Expr, { kind: 'binary' }>;
  const fLCol = fOn.left as Extract<Expr, { kind: 'column' }>;
  const fRCol = fOn.right as Extract<Expr, { kind: 'column' }>;
  const fLRef = resolveColumnRef(fLCol.table, fLCol.name, sources);
  const fRRef = resolveColumnRef(fRCol.table, fRCol.name, sources);
  if (fLRef?.kind !== 'source' || !fRRef || fRRef.kind !== 'source')
    return fail();

  let preKeySrc = -1,
    preKeyCol = -1,
    factKeyCol0 = -1;
  if (fRRef.srcIdx === factSrcIdx && activeJoined.has(fLRef.srcIdx)) {
    preKeySrc = fLRef.srcIdx;
    preKeyCol = fLRef.colIdx;
    factKeyCol0 = fRRef.colIdx;
  } else if (fLRef.srcIdx === factSrcIdx && activeJoined.has(fRRef.srcIdx)) {
    preKeySrc = fRRef.srcIdx;
    preKeyCol = fRRef.colIdx;
    factKeyCol0 = fLRef.colIdx;
  } else {
    return fail();
  }

  const uniqueLeft = new Map<CellValue, RowTuple>();
  for (let i = 0; i < tuples.length; i++) {
    const lt = tuples[i];
    const k = lt[preKeySrc]?.[preKeyCol] ?? null;
    if (k === null) continue;
    if (uniqueLeft.has(k)) return fail();
    uniqueLeft.set(k, lt);
  }

  let postDim: StreamingJoinViewPlan['postDim'];
  if (postJoinIndices.length === 1) {
    const pj = postJoinIndices[0];
    const postSrcIdx = pj + 1;
    const pOn = stmt.joins[pj].on as Extract<Expr, { kind: 'binary' }>;
    const pLCol = pOn.left as Extract<Expr, { kind: 'column' }>;
    const pRCol = pOn.right as Extract<Expr, { kind: 'column' }>;
    const pLRef = resolveColumnRef(pLCol.table, pLCol.name, sources);
    const pRRef = resolveColumnRef(pRCol.table, pRCol.name, sources);
    if (pLRef?.kind !== 'source' || !pRRef || pRRef.kind !== 'source')
      return fail();

    let postKeyCol = -1,
      factKeyCol1 = -1;
    if (pRRef.srcIdx === postSrcIdx && pLRef.srcIdx === factSrcIdx) {
      postKeyCol = pRRef.colIdx;
      factKeyCol1 = pLRef.colIdx;
    } else if (pLRef.srcIdx === postSrcIdx && pRRef.srcIdx === factSrcIdx) {
      postKeyCol = pLRef.colIdx;
      factKeyCol1 = pRRef.colIdx;
    } else {
      return fail();
    }

    const postRows = ctx.readTableRowsForQuery(
      masters[postSrcIdx].name,
      neededColsBySource.get(postSrcIdx) ?? new Set<number>(),
    );
    const uniqueRight = new Map<CellValue, CellValue[]>();
    for (let i = 0; i < postRows.length; i++) {
      const r = postRows[i];
      const k = r[postKeyCol];
      if (k === null) continue;
      if (uniqueRight.has(k)) return fail();
      uniqueRight.set(k, r);
    }
    postDim = { srcIdx: postSrcIdx, factKeyCol: factKeyCol1, uniqueRight };
  }

  const factMaster = masters[factSrcIdx];
  const factColInfos = ctx.getTableColumns(factMaster.name);
  const factColCount = factColInfos.length;
  const factRowidAliasIdx = getRowidAliasIndex(factColInfos);
  const factNeededSet = neededColsBySource.get(factSrcIdx) ?? new Set<number>();
  let factColMask: Uint8Array | undefined;
  let factMaxNeededCol: number | undefined;
  if (factColCount > 0 && factNeededSet.size < factColCount) {
    factColMask = new Uint8Array(factColCount);
    factMaxNeededCol = -1;
    for (const c of factNeededSet) {
      if (c >= 0 && c < factColCount) {
        factColMask[c] = 1;
        if (c > factMaxNeededCol) factMaxNeededCol = c;
      }
    }
  }

  const itemFns = expandedItems.map((item) =>
    compileTupleExpr(item.expr, sources, undefined, undefined, execSubquery),
  );

  const leftOnlyItemFns: CompiledExprFn[] = [];
  const postDimOnlyItemFns: CompiledExprFn[] = [];
  const factDirectCols: number[] = [];
  const factNumericFns: CompiledExprFn[] = [];
  const factOtherFns: CompiledExprFn[] = [];

  const collectSources = (e: Expr, out: Set<number>): boolean => {
    switch (e.kind) {
      case 'literal':
        return true;
      case 'column': {
        const ref = resolveColumnRef(e.table, e.name, sources);
        if (ref?.kind !== 'source') return false;
        out.add(ref.srcIdx);
        return true;
      }
      case 'unary':
        return collectSources(e.expr, out);
      case 'binary':
        return collectSources(e.left, out) && collectSources(e.right, out);
      case 'between':
        return (
          collectSources(e.expr, out) &&
          collectSources(e.low, out) &&
          collectSources(e.high, out)
        );
      case 'isNull':
        return collectSources(e.expr, out);
      case 'inList':
        return (
          collectSources(e.expr, out) &&
          e.list.every((x) => collectSources(x, out))
        );
      case 'func':
        return e.args.every((a) => collectSources(a, out));
      case 'cast':
        return collectSources(e.expr, out);
      case 'case':
        return (
          (!e.baseExpr || collectSources(e.baseExpr, out)) &&
          e.whens.every(
            (w) => collectSources(w.cond, out) && collectSources(w.then, out),
          ) &&
          (e.elseExpr ? collectSources(e.elseExpr, out) : true)
        );
      default:
        return false;
    }
  };

  const isPureNumericExpr = (e: Expr): boolean => {
    if (e.kind === 'binary') {
      return (
        e.op === '+' ||
        e.op === '-' ||
        e.op === '*' ||
        e.op === '/' ||
        e.op === '%'
      );
    }
    if (e.kind === 'unary') {
      return e.op === '-' || e.op === '+';
    }
    if (e.kind === 'func') {
      const fn = e.name.toUpperCase();
      return (
        fn === 'ROUND' ||
        fn === 'ABS' ||
        fn === 'FLOOR' ||
        fn === 'CEIL' ||
        fn === 'CEILING'
      );
    }
    return false;
  };

  const itemKinds = new Array<'left' | 'post' | 'factCol' | 'other'>(
    expandedItems.length,
  ).fill('other');
  const itemFactCols = new Array<number>(expandedItems.length).fill(-1);

  for (let i = 0; i < expandedItems.length; i++) {
    const expr = expandedItems[i].expr;
    const fn = itemFns[i];
    const used = new Set<number>();
    const resolvedAll = collectSources(expr, used);
    if (!resolvedAll) {
      factOtherFns.push(fn);
      continue;
    }
    const usesFact = used.has(factSrcIdx);
    const usesPost = postDim !== undefined && used.has(postDim.srcIdx);
    if (!usesFact && !usesPost) {
      leftOnlyItemFns.push(fn);
      itemKinds[i] = 'left';
    } else if (!usesFact && usesPost && used.size === 1) {
      postDimOnlyItemFns.push(fn);
      itemKinds[i] = 'post';
    } else if (expr.kind === 'column') {
      const ref = resolveColumnRef(expr.table, expr.name, sources);
      if (ref && ref.kind === 'source' && ref.srcIdx === factSrcIdx) {
        factDirectCols.push(ref.colIdx);
        itemKinds[i] = 'factCol';
        itemFactCols[i] = ref.colIdx;
      } else {
        factOtherFns.push(fn);
      }
    } else if (isPureNumericExpr(expr)) {
      factNumericFns.push(fn);
    } else {
      factOtherFns.push(fn);
    }
  }

  const plan: StreamingJoinViewPlan = {
    columns: expandedItems.map((i) => i.label),
    itemFns,
    itemKinds,
    itemFactCols,
    leftOnlyItemFns,
    postDimOnlyItemFns,
    factDirectCols,
    factNumericFns,
    factOtherFns,
    totalSources,
    factSrcIdx,
    factRootPage: factMaster.rootpage,
    factColCount,
    factRowidAliasIdx,
    factColMask,
    factMaxNeededCol,
    factKeyCol0,
    uniqueLeft,
    postDim,
    totalRows: null,
  };
  ctx.streamingJoinViewCache.set(key, plan);
  return plan;
}

/**
 * Builds or returns a cached lazy view plan (joined tuples + compiled item projection)
 * for non-aggregated, non-distinct, non-ordered views so pagination only projects the
 * visible page.
 */
export function getOrBuildLazyViewPlan(
  ctx: EngineContext,
  viewName: string,
  sql: string,
): LazyViewPlan | null {
  const key = viewName.toLowerCase();
  const existing = ctx.lazyViewCache.get(key);
  if (existing) return existing;

  const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
  if (!asMatch) return null;
  const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
  const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
  if (stmt?.kind !== 'select') return null;
  if (
    (stmt.unions && stmt.unions.length > 0) ||
    stmt.distinct ||
    stmt.orderBy.length > 0 ||
    stmt.groupBy.length > 0 ||
    stmt.limit !== undefined ||
    stmt.offset !== undefined
  ) {
    return null;
  }

  const start = performance.now();
  const execSubquery: SubqueryExecutor = (q) => ctx.executeSelect(q, start);
  const prepared = ctx.prepareSelectTuples(stmt, execSubquery);
  if (prepared.needsAggregation) return null;

  const tuples: RowTuple[] = prepared.singleTableRows
    ? prepared.singleTableRows.map((r) => [r])
    : prepared.tuples;
  const itemFns = prepared.expandedItems.map((item) =>
    compileTupleExpr(
      item.expr,
      prepared.sources,
      undefined,
      undefined,
      execSubquery,
    ),
  );
  const plan: LazyViewPlan = {
    columns: prepared.expandedItems.map((i) => i.label),
    tuples,
    itemFns,
  };
  ctx.lazyViewCache.set(key, plan);
  return plan;
}

/**
 * Executes a non-aggregated, non-distinct, non-union view with pushed-down semi-join
 * key filters applied directly to its underlying INNER JOIN table(s) before joining
 * or evaluating computed expressions.
 */
export function readViewFiltered(
  ctx: EngineContext,
  viewName: string,
  keyFilters: ExternalKeyFilter[],
  execSubquery: SubqueryExecutor,
  neededColIndices?: Set<number>,
): CellValue[][] | null {
  const key = viewName.toLowerCase();
  if (ctx.viewCache.has(key)) return null;

  const master = ctx.masterRows.find(
    (r) => r.type === 'view' && r.name.toLowerCase() === key,
  );
  if (!master?.sql) return null;

  const asMatch = master.sql.match(/\bAS\s+([\s\S]+)$/i);
  if (!asMatch) return null;
  const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
  const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
  if (stmt?.kind !== 'select' || !stmt.from) return null;
  if (
    (stmt.unions && stmt.unions.length > 0) ||
    stmt.distinct ||
    stmt.limit !== undefined ||
    stmt.offset !== undefined
  ) {
    return null;
  }

  const viewSources: CompiledSource[] = [];
  const viewTableRefs: { name: string; alias: string; isInner: boolean }[] = [];
  const baseAlias = (stmt.from.alias ?? stmt.from.name).toLowerCase();
  viewTableRefs.push({ name: stmt.from.name, alias: baseAlias, isInner: true });
  const baseCols = ctx.getSourceColumnNames(stmt.from.name);
  const baseColMap = new Map<string, number>();
  baseCols.forEach((c, i) => {
    baseColMap.set(c.toLowerCase(), i);
  });
  viewSources.push({
    alias: baseAlias,
    tableName: stmt.from.name,
    columns: baseCols,
    colMap: baseColMap,
  });

  for (const join of stmt.joins) {
    const rightAlias = (join.table.alias ?? join.table.name).toLowerCase();
    viewTableRefs.push({
      name: join.table.name,
      alias: rightAlias,
      isInner: join.type === 'INNER',
    });
    const rightCols = ctx.getSourceColumnNames(join.table.name);
    const rColMap = new Map<string, number>();
    rightCols.forEach((c, i) => {
      rColMap.set(c.toLowerCase(), i);
    });
    viewSources.push({
      alias: rightAlias,
      tableName: join.table.name,
      columns: rightCols,
      colMap: rColMap,
    });
  }

  let viewHasAgg = stmt.groupBy.length > 0;
  const viewExpandedItems: { expr: Expr; label: string }[] = [];
  for (let i = 0; i < stmt.items.length; i++) {
    const item = stmt.items[i];
    if (item.expr.kind === 'star') {
      const targetAlias = item.expr.table?.toLowerCase();
      const matching = targetAlias
        ? viewSources.filter((s) => s.alias === targetAlias)
        : viewSources;
      for (const src of matching) {
        for (const col of src.columns) {
          viewExpandedItems.push({
            expr: { kind: 'column', table: src.alias, name: col },
            label: col,
          });
        }
      }
    } else {
      if (hasAggregate(item.expr)) viewHasAgg = true;
      viewExpandedItems.push({
        expr: item.expr,
        label: item.alias ?? defaultColumnLabel(item.expr, i),
      });
    }
  }

  if (viewHasAgg && stmt.groupBy.length === 0) return null;

  const groupByColKeys = new Set<string>();
  if (viewHasAgg) {
    for (const g of stmt.groupBy) {
      if (g.kind === 'column') {
        const gRef = resolveColumnRef(g.table, g.name, viewSources);
        if (gRef && gRef.kind === 'source') {
          groupByColKeys.add(`${gRef.srcIdx}:${gRef.colIdx}`);
        }
      }
    }
  }

  const innerExternalFilters = new Map<number, ExternalKeyFilter[]>();
  for (let f = 0; f < keyFilters.length; f++) {
    const kf = keyFilters[f];
    const targetColLower = kf.colName.toLowerCase();
    const matchedItem = viewExpandedItems.find(
      (it) => it.label.toLowerCase() === targetColLower,
    );
    if (matchedItem?.expr.kind !== 'column') continue;
    const ref = resolveColumnRef(
      matchedItem.expr.table,
      matchedItem.expr.name,
      viewSources,
    );
    if (ref?.kind !== 'source') continue;
    if (!viewTableRefs[ref.srcIdx]?.isInner) continue;
    if (viewHasAgg && !groupByColKeys.has(`${ref.srcIdx}:${ref.colIdx}`))
      continue;
    const list = innerExternalFilters.get(ref.srcIdx);
    const entry: ExternalKeyFilter = {
      colIdx: ref.colIdx,
      colName: viewSources[ref.srcIdx].columns[ref.colIdx],
      allowedKeys: kf.allowedKeys,
    };
    if (list) list.push(entry);
    else innerExternalFilters.set(ref.srcIdx, [entry]);
  }

  if (innerExternalFilters.size === 0) return null;

  if (viewHasAgg) {
    return ctx.executeSelectCore(
      stmt,
      performance.now(),
      true,
      innerExternalFilters,
    ).values;
  }

  const prepared = ctx.prepareSelectTuples(
    stmt,
    execSubquery,
    innerExternalFilters,
    neededColIndices,
  );
  if (prepared.needsAggregation) return null;

  const numItems = prepared.expandedItems.length;
  const activeCols: number[] = [];
  const activeFns: CompiledExprFn[] = [];
  for (let c = 0; c < numItems; c++) {
    if (!neededColIndices || neededColIndices.has(c)) {
      activeCols.push(c);
      activeFns.push(
        compileTupleExpr(
          prepared.expandedItems[c].expr,
          prepared.sources,
          undefined,
          undefined,
          execSubquery,
        ),
      );
    }
  }
  const activeLen = activeCols.length;
  if (prepared.singleTableRows) {
    const sRows = prepared.singleTableRows;
    const outRows = new Array<CellValue[]>(sRows.length);
    const tmpTuple: RowTuple = [null];
    for (let i = 0; i < sRows.length; i++) {
      tmpTuple[0] = sRows[i];
      const vals = new Array<CellValue>(numItems);
      for (let a = 0; a < activeLen; a++) {
        const colIdx = activeCols[a];
        vals[colIdx] = activeFns[a](tmpTuple, vals);
      }
      outRows[i] = vals;
    }
    return outRows;
  }
  const outRows = new Array<CellValue[]>(prepared.tuples.length);
  for (let i = 0; i < prepared.tuples.length; i++) {
    const t = prepared.tuples[i];
    const vals = new Array<CellValue>(numItems);
    for (let a = 0; a < activeLen; a++) {
      const colIdx = activeCols[a];
      vals[colIdx] = activeFns[a](t, vals);
    }
    outRows[i] = vals;
  }
  return outRows;
}
