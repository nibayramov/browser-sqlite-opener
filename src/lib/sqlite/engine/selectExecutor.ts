import { findIndexKeyExtreme } from '../binary/indexBTree';
import { findRowsByRowids, findTableRowidExtreme } from '../binary/tableBTree';
import {
  scanTableRowsDirect,
  sortTableRowsPageDirect,
} from '../binary/tableScanner';
import { TopKRowidHeap } from '../core/topKHeap';
import type {
  CellValue,
  CollationName,
  CompiledSource,
  QueryResult,
  RowScope,
  RowTuple,
} from '../core/types';
import {
  bytesToHex,
  cleanFloat,
  compareValues,
  isTruthy,
} from '../core/values';
import { compileTupleExpr } from '../eval/compiler';
import {
  type AggExprNode,
  collectAggNodes,
  collectExprSources,
  collectSubqueryCols,
  defaultColumnLabel,
  evalExpr,
  hasAggregate,
  isAggregateFunc,
  isConstantExpr,
  resolveColumnRef,
  resolveOrderCollation,
  type SubqueryExecutor,
  splitAndConjuncts,
} from '../eval/expressions';
import {
  collectWinNodes,
  evaluateWindowNodes,
  hasWindowFunc,
  type WinExprNode,
} from '../eval/windows';
import { getRowidAliasIndex } from '../schema/constraints';
import type { CompoundOp, Expr, SelectStatement } from '../sql/ast';
import { executeAggregatedSelect } from './aggregateExecutor';
import { readTablePageFast, sortTablePageFast } from './fastPagination';
import { tryMatchCachedTableIndex } from './secondaryIndex';
import type { EngineContext, ExternalKeyFilter, ProjectedEntry } from './types';

function serializeRowKey(r: CellValue[]): string {
  return r
    .map((v) =>
      v === null
        ? 'N'
        : v instanceof Uint8Array
          ? `B:${bytesToHex(v)}`
          : `${typeof v}:${String(v)}`,
    )
    .join('\0');
}

export function executeSelect(
  ctx: EngineContext,
  stmt: SelectStatement,
  start: number,
  outerScope?: RowScope,
): QueryResult {
  if (stmt.ctes && stmt.ctes.defs.length > 0) {
    const cteMap = new Map<
      string,
      { columns: string[]; rows: CellValue[][] }
    >();
    ctx.cteStack.push(cteMap);
    try {
      for (const def of stmt.ctes.defs) {
        const cteKey = def.name.toLowerCase();
        const compounds =
          def.query.compounds ??
          def.query.unions?.map((u) => ({
            op: (u.all ? 'UNION ALL' : 'UNION') as CompoundOp,
            query: u.query,
          }));
        if (
          stmt.ctes.recursive &&
          compounds &&
          compounds.length > 0 &&
          (compounds[0].op === 'UNION' || compounds[0].op === 'UNION ALL')
        ) {
          const isAll = compounds[0].op === 'UNION ALL';
          const baseRes = executeSelectCore(
            ctx,
            def.query,
            start,
            true,
            undefined,
            outerScope,
          );
          const cols = def.columns ? def.columns.slice() : baseRes.columns;
          const allRows: CellValue[][] = [];
          const seen = isAll ? null : new Set<string>();
          let working: CellValue[][] = [];
          for (const r of baseRes.values) {
            if (seen) {
              const k = serializeRowKey(r);
              if (seen.has(k)) continue;
              seen.add(k);
            }
            allRows.push(r);
            working.push(r);
          }
          const recQuery = compounds[0].query;
          let iter = 0;
          while (working.length > 0 && iter < 100000) {
            iter++;
            cteMap.set(cteKey, { columns: cols, rows: working });
            const stepRes = executeSelectCore(
              ctx,
              recQuery,
              start,
              true,
              undefined,
              outerScope,
            );
            const nextWorking: CellValue[][] = [];
            for (const r of stepRes.values) {
              if (seen) {
                const k = serializeRowKey(r);
                if (seen.has(k)) continue;
                seen.add(k);
              }
              allRows.push(r);
              nextWorking.push(r);
            }
            working = nextWorking;
          }
          let finalRows = allRows;
          if (
            def.query.orderBy.length > 0 ||
            def.query.limit !== undefined ||
            def.query.offset !== undefined
          ) {
            const colMap = new Map<string, number>();
            cols.forEach((c, i) => {
              colMap.set(c.toLowerCase(), i);
            });
            if (def.query.orderBy.length > 0) {
              const ordSpecs = def.query.orderBy.map((ord) => {
                let colIdx = -1;
                if (ord.expr.kind === 'column')
                  colIdx = colMap.get(ord.expr.name.toLowerCase()) ?? -1;
                else if (
                  ord.expr.kind === 'literal' &&
                  typeof ord.expr.value === 'number'
                ) {
                  colIdx = Math.floor(ord.expr.value) - 1;
                }
                return {
                  colIdx,
                  direction: ord.direction,
                  collation: (ord.collation ??
                    (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName,
                };
              });
              finalRows.sort((a, b) => {
                for (const spec of ordSpecs) {
                  if (spec.colIdx < 0 || spec.colIdx >= cols.length) continue;
                  const cmp = compareValues(
                    a[spec.colIdx],
                    b[spec.colIdx],
                    spec.collation,
                  );
                  if (cmp !== 0) return spec.direction === 'DESC' ? -cmp : cmp;
                }
                return 0;
              });
            }
            const off = def.query.offset ?? 0;
            if (def.query.limit !== undefined)
              finalRows = finalRows.slice(off, off + def.query.limit);
            else if (off > 0) finalRows = finalRows.slice(off);
          }
          cteMap.set(cteKey, { columns: cols, rows: finalRows });
        } else {
          const res = executeSelect(ctx, def.query, start, outerScope);
          const cols = def.columns ? def.columns.slice() : res.columns;
          cteMap.set(cteKey, { columns: cols, rows: res.values });
        }
      }
      const mainStmt: SelectStatement = { ...stmt, ctes: undefined };
      return executeSelect(ctx, mainStmt, start, outerScope);
    } finally {
      ctx.cteStack.pop();
    }
  }

  if (
    (stmt.compounds && stmt.compounds.length > 0) ||
    (stmt.unions && stmt.unions.length > 0)
  ) {
    return executeCompoundSelect(ctx, stmt, start, outerScope);
  }
  return executeSelectCore(ctx, stmt, start, false, undefined, outerScope);
}

export function executeCompoundSelect(
  ctx: EngineContext,
  stmt: SelectStatement,
  start: number,
  outerScope?: RowScope,
): QueryResult {
  const baseRes = executeSelectCore(
    ctx,
    stmt,
    start,
    true,
    undefined,
    outerScope,
  );
  const columns = baseRes.columns;
  let rows: CellValue[][] = baseRes.values.slice();

  const branches =
    stmt.compounds ??
    (stmt.unions ?? []).map((u) => ({
      op: (u.all ? 'UNION ALL' : 'UNION') as CompoundOp,
      query: u.query,
    }));

  for (const branch of branches) {
    const branchRes = executeSelectCore(
      ctx,
      branch.query,
      start,
      true,
      undefined,
      outerScope,
    );
    if (branch.op === 'UNION ALL') {
      for (let i = 0; i < branchRes.values.length; i++) {
        rows.push(branchRes.values[i]);
      }
    } else if (branch.op === 'UNION') {
      const seen = new Set<string>();
      const deduped: CellValue[][] = [];
      for (let i = 0; i < rows.length; i++) {
        const k = serializeRowKey(rows[i]);
        if (!seen.has(k)) {
          seen.add(k);
          deduped.push(rows[i]);
        }
      }
      for (let i = 0; i < branchRes.values.length; i++) {
        const k = serializeRowKey(branchRes.values[i]);
        if (!seen.has(k)) {
          seen.add(k);
          deduped.push(branchRes.values[i]);
        }
      }
      rows = deduped;
    } else if (branch.op === 'INTERSECT') {
      const rightSet = new Set<string>();
      for (let i = 0; i < branchRes.values.length; i++) {
        rightSet.add(serializeRowKey(branchRes.values[i]));
      }
      const seen = new Set<string>();
      const intersected: CellValue[][] = [];
      for (let i = 0; i < rows.length; i++) {
        const k = serializeRowKey(rows[i]);
        if (rightSet.has(k) && !seen.has(k)) {
          seen.add(k);
          intersected.push(rows[i]);
        }
      }
      rows = intersected;
    } else if (branch.op === 'EXCEPT') {
      const rightSet = new Set<string>();
      for (let i = 0; i < branchRes.values.length; i++) {
        rightSet.add(serializeRowKey(branchRes.values[i]));
      }
      const seen = new Set<string>();
      const excepted: CellValue[][] = [];
      for (let i = 0; i < rows.length; i++) {
        const k = serializeRowKey(rows[i]);
        if (!rightSet.has(k) && !seen.has(k)) {
          seen.add(k);
          excepted.push(rows[i]);
        }
      }
      rows = excepted;
    }
  }

  if (stmt.orderBy.length > 0) {
    const colMap = new Map<string, number>();
    columns.forEach((c, i) => {
      colMap.set(c.toLowerCase(), i);
    });
    const ordSpecs = stmt.orderBy.map((ord) => {
      let colIdx = -1;
      if (ord.expr.kind === 'column') {
        colIdx = colMap.get(ord.expr.name.toLowerCase()) ?? -1;
      } else if (
        ord.expr.kind === 'literal' &&
        typeof ord.expr.value === 'number'
      ) {
        colIdx = Math.floor(ord.expr.value) - 1;
      }
      return {
        colIdx,
        direction: ord.direction,
        collation: (ord.collation ??
          (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName,
      };
    });
    rows.sort((a, b) => {
      for (let i = 0; i < ordSpecs.length; i++) {
        const spec = ordSpecs[i];
        if (spec.colIdx < 0 || spec.colIdx >= columns.length) continue;
        const cmp = compareValues(
          a[spec.colIdx],
          b[spec.colIdx],
          spec.collation,
        );
        if (cmp !== 0) return spec.direction === 'DESC' ? -cmp : cmp;
      }
      return 0;
    });
  }

  const offset = stmt.offset ?? 0;
  if (stmt.limit !== undefined) {
    rows = rows.slice(offset, offset + stmt.limit);
  } else if (offset > 0) {
    rows = rows.slice(offset);
  }

  return {
    columns,
    values: rows,
    executionTimeMs: performance.now() - start,
  };
}

export function executeSelectCore(
  ctx: EngineContext,
  stmt: SelectStatement,
  start: number,
  skipOrderAndLimit: boolean,
  externalKeyFilters?: Map<number, ExternalKeyFilter[]>,
  outerScope?: RowScope,
): QueryResult {
  const resolveSourceCols = (name: string): string[] => {
    try {
      return ctx.getSourceColumnNames(name);
    } catch {
      return [];
    }
  };
  const execSubqueryTop: SubqueryExecutor = (q, nextOuterScope) =>
    executeSelect(ctx, q, start, nextOuterScope ?? outerScope);
  execSubqueryTop.resolveSourceCols = resolveSourceCols;

  // Standalone VALUES (...), (...)
  if (stmt.valuesRows) {
    const numCols = stmt.valuesRows[0]?.length ?? 0;
    const columns = Array.from({ length: numCols }, (_, i) => `column${i + 1}`);
    let rows = stmt.valuesRows.map((rowExprs) =>
      rowExprs.map((e) =>
        evalExpr(e, outerScope ?? {}, undefined, execSubqueryTop),
      ),
    );
    if (!skipOrderAndLimit && stmt.orderBy.length > 0) {
      const colMap = new Map<string, number>();
      columns.forEach((c, i) => {
        colMap.set(c.toLowerCase(), i);
      });
      const ordSpecs = stmt.orderBy.map((ord) => {
        let colIdx = -1;
        if (ord.expr.kind === 'column')
          colIdx = colMap.get(ord.expr.name.toLowerCase()) ?? -1;
        else if (
          ord.expr.kind === 'literal' &&
          typeof ord.expr.value === 'number'
        ) {
          colIdx = Math.floor(ord.expr.value) - 1;
        }
        return {
          colIdx,
          direction: ord.direction,
          collation: (ord.collation ??
            (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName,
        };
      });
      rows.sort((a, b) => {
        for (const spec of ordSpecs) {
          if (spec.colIdx < 0 || spec.colIdx >= columns.length) continue;
          const cmp = compareValues(
            a[spec.colIdx],
            b[spec.colIdx],
            spec.collation,
          );
          if (cmp !== 0) return spec.direction === 'DESC' ? -cmp : cmp;
        }
        return 0;
      });
    }
    if (!skipOrderAndLimit) {
      const offset = stmt.offset ?? 0;
      if (stmt.limit !== undefined)
        rows = rows.slice(offset, offset + stmt.limit);
      else if (offset > 0) rows = rows.slice(offset);
    }
    return {
      columns,
      values: rows,
      executionTimeMs: performance.now() - start,
    };
  }

  const fromIsPhysical =
    stmt.from !== undefined &&
    !stmt.from.subquery &&
    !ctx.getActiveCte(stmt.from.name);
  const hasWinInStmt =
    stmt.items.some((it) => hasWindowFunc(it.expr)) ||
    stmt.orderBy.some((o) => hasWindowFunc(o.expr));

  // Fast path: SELECT * FROM <table_or_view> LIMIT N [OFFSET M]
  if (
    !skipOrderAndLimit &&
    !externalKeyFilters &&
    fromIsPhysical &&
    !hasWinInStmt &&
    stmt.from &&
    stmt.joins.length === 0 &&
    !stmt.where &&
    stmt.groupBy.length === 0 &&
    stmt.orderBy.length === 0 &&
    !stmt.distinct &&
    stmt.limit !== undefined &&
    stmt.items.length === 1 &&
    stmt.items[0].expr.kind === 'star'
  ) {
    const fast = readTablePageFast(
      ctx,
      stmt.from.name,
      stmt.offset ?? 0,
      stmt.limit,
      false,
    );
    if (fast) {
      return {
        columns: fast.columns,
        values: fast.rows,
        executionTimeMs: performance.now() - start,
      };
    }
  }

  // Fast path: SELECT * / <cols> FROM <table_or_view> [WHERE ...] ORDER BY <col> [ASC|DESC] LIMIT N [OFFSET M]
  if (
    !skipOrderAndLimit &&
    !externalKeyFilters &&
    fromIsPhysical &&
    !hasWinInStmt &&
    stmt.from &&
    stmt.joins.length === 0 &&
    stmt.groupBy.length === 0 &&
    !stmt.distinct &&
    stmt.limit !== undefined &&
    stmt.orderBy.length === 1 &&
    !stmt.orderBy[0].nocase &&
    !stmt.orderBy[0].collation &&
    stmt.orderBy[0].expr.kind === 'column' &&
    !ctx
      .getTableColumns(stmt.from.name)
      .some(
        (c) =>
          c.name.toLowerCase() ===
            (
              stmt.orderBy[0].expr as Extract<Expr, { kind: 'column' }>
            ).name.toLowerCase() &&
          c.collation &&
          c.collation !== 'BINARY',
      )
  ) {
    const offset = stmt.offset ?? 0;
    const limit = stmt.limit;
    if (offset >= 0 && limit >= 0 && offset + limit <= 2000) {
      const isStar =
        stmt.items.length === 1 && stmt.items[0].expr.kind === 'star';
      const allPlainCols =
        !isStar &&
        stmt.items.length > 0 &&
        stmt.items.every((it) => it.expr.kind === 'column');
      if (isStar || allPlainCols) {
        const orderColName = stmt.orderBy[0].expr.name;
        let fastSort: { columns: string[]; rows: CellValue[][] } | null = null;
        if (!stmt.where) {
          fastSort = sortTablePageFast(
            ctx,
            stmt.from.name,
            orderColName,
            stmt.orderBy[0].direction,
            offset,
            limit,
            undefined,
            true,
          );
        } else {
          const tblKey = stmt.from.name.toLowerCase();
          const cachedData = ctx.tableCache.get(tblKey);
          if (cachedData) {
            const colInfos = ctx.getTableColumns(stmt.from.name);
            const colNames = colInfos.map((c) => c.name);
            const sortColIdx = colNames.findIndex(
              (c) => c.toLowerCase() === orderColName.toLowerCase(),
            );
            if (sortColIdx >= 0) {
              const colMap = new Map<string, number>();
              colNames.forEach((c, idx) => {
                colMap.set(c.toLowerCase(), idx);
              });
              const singleSrc: CompiledSource[] = [
                {
                  tableName: stmt.from.name,
                  alias: (stmt.from.alias ?? stmt.from.name).toLowerCase(),
                  columns: colNames,
                  colMap,
                },
              ];
              const idxMatch = tryMatchCachedTableIndex(
                ctx,
                stmt.from.name,
                cachedData,
                colInfos,
                splitAndConjuncts(stmt.where),
                singleSrc,
                execSubqueryTop,
                sortColIdx,
              );
              if (idxMatch?.coveredAll) {
                const total = Math.max(0, idxMatch.hi - idxMatch.lo);
                const take = Math.max(0, Math.min(limit, total - offset));
                const rows = new Array<CellValue[]>(take);
                const rIdx = idxMatch.slice.rowIndices;
                const srcRows = cachedData.rows;
                if (stmt.orderBy[0].direction === 'DESC') {
                  const startPos = idxMatch.hi - 1 - offset;
                  for (let i = 0; i < take; i++)
                    rows[i] = srcRows[rIdx[startPos - i]];
                } else {
                  const startPos = idxMatch.lo + offset;
                  for (let i = 0; i < take; i++)
                    rows[i] = srcRows[rIdx[startPos + i]];
                }
                fastSort = { columns: colNames, rows };
              }
            }
          } else if (!ctx.projectedTableCache.has(tblKey)) {
            const master = ctx.masterRows.find(
              (r) => r.type === 'table' && r.name.toLowerCase() === tblKey,
            );
            if (master && master.rootpage > 0) {
              const colInfos = ctx.getTableColumns(master.name);
              const colNames = colInfos.map((c) => c.name);
              const sortColIdx = colNames.findIndex(
                (c) => c.toLowerCase() === orderColName.toLowerCase(),
              );
              if (colInfos.length > 0 && sortColIdx >= 0) {
                const colMap = new Map<string, number>();
                colNames.forEach((c, idx) => {
                  colMap.set(c.toLowerCase(), idx);
                });
                const singleSrc: CompiledSource[] = [
                  {
                    tableName: master.name,
                    alias: (stmt.from.alias ?? master.name).toLowerCase(),
                    columns: colNames,
                    colMap,
                  },
                ];
                const whereFn = compileTupleExpr(
                  stmt.where,
                  singleSrc,
                  undefined,
                  undefined,
                  execSubqueryTop,
                  outerScope,
                );
                const neededCols = new Set<number>([sortColIdx]);
                const collectWhereCols = (e: Expr) => {
                  switch (e.kind) {
                    case 'column': {
                      const ref = resolveColumnRef(e.table, e.name, singleSrc);
                      if (ref && ref.kind === 'source')
                        neededCols.add(ref.colIdx);
                      break;
                    }
                    case 'unary':
                    case 'isNull':
                    case 'cast':
                      collectWhereCols(e.expr);
                      break;
                    case 'inSubquery':
                      collectWhereCols(e.expr);
                      collectSubqueryCols(e.query, singleSrc, (c) =>
                        neededCols.add(c.colIdx),
                      );
                      break;
                    case 'subquery':
                    case 'exists':
                      collectSubqueryCols(e.query, singleSrc, (c) =>
                        neededCols.add(c.colIdx),
                      );
                      break;
                    case 'binary':
                      collectWhereCols(e.left);
                      collectWhereCols(e.right);
                      if (e.escape) collectWhereCols(e.escape);
                      break;
                    case 'between':
                      collectWhereCols(e.expr);
                      collectWhereCols(e.low);
                      collectWhereCols(e.high);
                      break;
                    case 'inList':
                      collectWhereCols(e.expr);
                      e.list.forEach(collectWhereCols);
                      break;
                    case 'rowValue':
                      e.items.forEach(collectWhereCols);
                      break;
                    case 'collate':
                      collectWhereCols(e.expr);
                      break;
                    case 'func':
                      e.args.forEach(collectWhereCols);
                      break;
                    case 'case':
                      if (e.baseExpr) collectWhereCols(e.baseExpr);
                      e.whens.forEach((w) => {
                        collectWhereCols(w.cond);
                        collectWhereCols(w.then);
                      });
                      if (e.elseExpr) collectWhereCols(e.elseExpr);
                      break;
                  }
                };
                collectWhereCols(stmt.where);

                let filterColMask: Uint8Array | undefined;
                let filterMaxCol: number | undefined;
                if (neededCols.size < colInfos.length) {
                  filterColMask = new Uint8Array(colInfos.length);
                  filterMaxCol = -1;
                  for (const c of neededCols) {
                    if (c >= 0 && c < colInfos.length) {
                      filterColMask[c] = 1;
                      if (c > filterMaxCol) filterMaxCol = c;
                    }
                  }
                }

                const tmpTuple: RowTuple = [null];
                const rowidAliasIdx = getRowidAliasIndex(colInfos);
                const { rows } = sortTableRowsPageDirect(
                  ctx.rawBytes,
                  ctx.header,
                  master.rootpage,
                  colInfos.length,
                  rowidAliasIdx,
                  sortColIdx,
                  stmt.orderBy[0].direction === 'DESC',
                  offset,
                  limit,
                  undefined,
                  (row) => {
                    tmpTuple[0] = row;
                    return isTruthy(whereFn(tmpTuple));
                  },
                  filterColMask,
                  filterMaxCol,
                );
                fastSort = { columns: colNames, rows };
              }
            }
          }
        }
        if (fastSort) {
          if (isStar) {
            return {
              columns: fastSort.columns,
              values: fastSort.rows,
              executionTimeMs: performance.now() - start,
            };
          }
          const colIndexMap = new Map<string, number>();
          fastSort.columns.forEach((c, idx) => {
            colIndexMap.set(c.toLowerCase(), idx);
          });
          const projIndices: number[] = [];
          const projLabels: string[] = [];
          let allResolved = true;
          for (let i = 0; i < stmt.items.length; i++) {
            const it = stmt.items[i];
            const colExpr = it.expr as Extract<Expr, { kind: 'column' }>;
            const cIdx = colIndexMap.get(colExpr.name.toLowerCase());
            if (cIdx === undefined) {
              allResolved = false;
              break;
            }
            projIndices.push(cIdx);
            projLabels.push(it.alias ?? fastSort.columns[cIdx]);
          }
          if (allResolved) {
            const projRows = fastSort.rows.map((r) =>
              projIndices.map((ci) => r[ci]),
            );
            return {
              columns: projLabels,
              values: projRows,
              executionTimeMs: performance.now() - start,
            };
          }
        }
      }
    }
  }

  // Fast path: Streaming Top-K Late-Materialization 2-table INNER JOIN
  // SELECT <cols from A> FROM A JOIN B ON A.k = B.k [WHERE ...] ORDER BY A.col [ASC|DESC] LIMIT N [OFFSET M]
  if (
    !skipOrderAndLimit &&
    !externalKeyFilters &&
    fromIsPhysical &&
    !hasWinInStmt &&
    stmt.from &&
    stmt.joins.length === 1 &&
    stmt.joins[0].type === 'INNER' &&
    !stmt.joins[0].table.subquery &&
    !ctx.getActiveCte(stmt.joins[0].table.name) &&
    stmt.groupBy.length === 0 &&
    !stmt.distinct &&
    stmt.limit !== undefined &&
    stmt.orderBy.length === 1 &&
    !stmt.orderBy[0].nocase &&
    !stmt.orderBy[0].collation &&
    stmt.orderBy[0].expr.kind === 'column'
  ) {
    const offset = stmt.offset ?? 0;
    const limit = stmt.limit;
    const joinOn = stmt.joins[0].on;
    if (
      offset >= 0 &&
      limit >= 0 &&
      offset + limit <= 2000 &&
      joinOn &&
      joinOn.kind === 'binary' &&
      joinOn.op === '=' &&
      joinOn.left.kind === 'column' &&
      joinOn.right.kind === 'column'
    ) {
      const keyA = stmt.from.name.toLowerCase();
      const keyB = stmt.joins[0].table.name.toLowerCase();
      if (!ctx.tableCache.has(keyA) && !ctx.projectedTableCache.has(keyA)) {
        const masterA = ctx.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === keyA,
        );
        const masterB = ctx.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === keyB,
        );
        if (
          masterA &&
          masterA.rootpage > 0 &&
          masterB &&
          masterB.rootpage > 0
        ) {
          const colInfosA = ctx.getTableColumns(masterA.name);
          const colInfosB = ctx.getTableColumns(masterB.name);
          const colsA = colInfosA.map((c) => c.name);
          const colsB = colInfosB.map((c) => c.name);
          const colMapA = new Map<string, number>();
          colsA.forEach((c, idx) => {
            colMapA.set(c.toLowerCase(), idx);
          });
          const colMapB = new Map<string, number>();
          colsB.forEach((c, idx) => {
            colMapB.set(c.toLowerCase(), idx);
          });
          const aliasA = (stmt.from.alias ?? masterA.name).toLowerCase();
          const aliasB = (
            stmt.joins[0].table.alias ?? masterB.name
          ).toLowerCase();
          const srcA: CompiledSource = {
            alias: aliasA,
            tableName: masterA.name,
            columns: colsA,
            colMap: colMapA,
            collations: ctx.getSourceColumnCollations(masterA.name),
          };
          const srcB: CompiledSource = {
            alias: aliasB,
            tableName: masterB.name,
            columns: colsB,
            colMap: colMapB,
            collations: ctx.getSourceColumnCollations(masterB.name),
          };
          const pairSources: CompiledSource[] = [srcA, srcB];

          const lRef = resolveColumnRef(
            joinOn.left.table,
            joinOn.left.name,
            pairSources,
          );
          const rRef = resolveColumnRef(
            joinOn.right.table,
            joinOn.right.name,
            pairSources,
          );
          let colA = -1;
          let colB = -1;
          if (lRef?.kind === 'source' && rRef?.kind === 'source') {
            if (lRef.srcIdx === 0 && rRef.srcIdx === 1) {
              colA = lRef.colIdx;
              colB = rRef.colIdx;
            } else if (lRef.srcIdx === 1 && rRef.srcIdx === 0) {
              colA = rRef.colIdx;
              colB = lRef.colIdx;
            }
          }

          if (colA >= 0 && colB >= 0) {
            const expItems: { expr: Expr; label: string }[] = [];
            let itemsOnlyA = stmt.items.length > 0;
            for (let i = 0; i < stmt.items.length; i++) {
              const it = stmt.items[i];
              if (it.expr.kind === 'star') {
                if (it.expr.table && it.expr.table.toLowerCase() === aliasA) {
                  for (const c of colsA) {
                    expItems.push({
                      expr: { kind: 'column', table: aliasA, name: c },
                      label: c,
                    });
                  }
                } else {
                  itemsOnlyA = false;
                  break;
                }
              } else {
                if (hasAggregate(it.expr)) {
                  itemsOnlyA = false;
                  break;
                }
                const refs = collectExprSources(
                  it.expr,
                  pairSources,
                  new Set<number>(),
                  resolveSourceCols,
                );
                for (const s of refs) {
                  if (s !== 0) {
                    itemsOnlyA = false;
                    break;
                  }
                }
                if (!itemsOnlyA) break;
                expItems.push({
                  expr: it.expr,
                  label: it.alias ?? defaultColumnLabel(it.expr, i),
                });
              }
            }

            if (itemsOnlyA && expItems.length > 0) {
              let ordExpr: Expr = stmt.orderBy[0].expr;
              if (ordExpr.kind === 'column' && !ordExpr.table) {
                const matchIdx = expItems.findIndex(
                  (it) =>
                    it.label.toLowerCase() ===
                    (
                      ordExpr as Extract<Expr, { kind: 'column' }>
                    ).name.toLowerCase(),
                );
                if (matchIdx >= 0) ordExpr = expItems[matchIdx].expr;
              }
              let sortColIdx = -1;
              if (ordExpr.kind === 'column') {
                const oRef = resolveColumnRef(
                  ordExpr.table,
                  ordExpr.name,
                  pairSources,
                );
                if (oRef?.kind === 'source' && oRef.srcIdx === 0) {
                  const ci = colInfosA[oRef.colIdx];
                  if (!ci?.collation || ci.collation === 'BINARY') {
                    sortColIdx = oRef.colIdx;
                  }
                }
              }

              if (sortColIdx >= 0) {
                const whereA: Expr[] = [];
                const whereB: Expr[] = [];
                let whereSplittable = true;
                if (stmt.where) {
                  for (const conj of splitAndConjuncts(stmt.where)) {
                    const refs = collectExprSources(
                      conj,
                      pairSources,
                      new Set<number>(),
                      resolveSourceCols,
                    );
                    if (refs.size === 0) {
                      whereA.push(conj);
                    } else if (refs.size === 1) {
                      const [sIdx] = refs;
                      if (sIdx === 0) whereA.push(conj);
                      else if (sIdx === 1) whereB.push(conj);
                      else {
                        whereSplittable = false;
                        break;
                      }
                    } else {
                      whereSplittable = false;
                      break;
                    }
                  }
                }

                if (whereSplittable) {
                  if (limit === 0) {
                    return {
                      columns: expItems.map((it) => it.label),
                      values: [],
                      executionTimeMs: performance.now() - start,
                      freshRows: true,
                    };
                  }

                  const collectColsForSingle = (
                    exprs: Expr[],
                    single: CompiledSource[],
                  ): Set<number> => {
                    const set = new Set<number>();
                    const walk = (e: Expr) => {
                      switch (e.kind) {
                        case 'column': {
                          const ref = resolveColumnRef(e.table, e.name, single);
                          if (ref?.kind === 'source') set.add(ref.colIdx);
                          break;
                        }
                        case 'unary':
                        case 'isNull':
                        case 'cast':
                        case 'collate':
                          walk(e.expr);
                          break;
                        case 'binary':
                          walk(e.left);
                          walk(e.right);
                          if (e.escape) walk(e.escape);
                          break;
                        case 'between':
                          walk(e.expr);
                          walk(e.low);
                          walk(e.high);
                          break;
                        case 'inList':
                          walk(e.expr);
                          for (const it of e.list) walk(it);
                          break;
                        case 'rowValue':
                          for (const it of e.items) walk(it);
                          break;
                        case 'func':
                          for (const a of e.args) walk(a);
                          break;
                        case 'case':
                          if (e.baseExpr) walk(e.baseExpr);
                          for (const w of e.whens) {
                            walk(w.cond);
                            walk(w.then);
                          }
                          if (e.elseExpr) walk(e.elseExpr);
                          break;
                        case 'inSubquery':
                          walk(e.expr);
                          collectSubqueryCols(e.query, single, (c) =>
                            set.add(c.colIdx),
                          );
                          break;
                        case 'subquery':
                        case 'exists':
                          collectSubqueryCols(e.query, single, (c) =>
                            set.add(c.colIdx),
                          );
                          break;
                      }
                    };
                    for (const e of exprs) walk(e);
                    return set;
                  };

                  // Step 1: Scan B to build bKeySet (and bKeyCounts if duplicates exist)
                  const singleB: CompiledSource[] = [srcB];
                  const whereBFns = whereB.map((e) =>
                    compileTupleExpr(
                      e,
                      singleB,
                      undefined,
                      undefined,
                      execSubqueryTop,
                      outerScope,
                    ),
                  );
                  const bKeySet = new Set<CellValue>();
                  let bKeyCounts: Map<CellValue, number> | null = null;
                  const addBKey = (k: CellValue) => {
                    if (k === null) return;
                    if (bKeySet.has(k)) {
                      if (bKeyCounts === null)
                        bKeyCounts = new Map<CellValue, number>();
                      bKeyCounts.set(k, (bKeyCounts.get(k) ?? 1) + 1);
                    } else {
                      bKeySet.add(k);
                    }
                  };

                  const cachedB = ctx.tableCache.get(keyB);
                  if (cachedB) {
                    const tmpB: RowTuple = [null];
                    const bRows = cachedB.rows;
                    for (let i = 0; i < bRows.length; i++) {
                      const r = bRows[i];
                      if (whereBFns.length > 0) {
                        tmpB[0] = r;
                        let pass = true;
                        for (let p = 0; p < whereBFns.length; p++) {
                          if (!isTruthy(whereBFns[p](tmpB))) {
                            pass = false;
                            break;
                          }
                        }
                        if (!pass) continue;
                      }
                      addBKey(r[colB]);
                    }
                  } else {
                    const neededB = collectColsForSingle(whereB, singleB);
                    neededB.add(colB);
                    let bMask: Uint8Array | undefined;
                    let bMaxCol: number | undefined;
                    if (
                      colInfosB.length > 0 &&
                      neededB.size < colInfosB.length
                    ) {
                      bMask = new Uint8Array(colInfosB.length);
                      bMaxCol = -1;
                      for (const c of neededB) {
                        if (c >= 0 && c < colInfosB.length) {
                          bMask[c] = 1;
                          if (c > bMaxCol) bMaxCol = c;
                        }
                      }
                    }
                    // Extract literal equality filter on B for raw-byte pre-filtering
                    let bFilterCol = -1;
                    let bFilterSet: Set<CellValue> | undefined;
                    for (let i = 0; i < whereB.length; i++) {
                      const e = whereB[i];
                      if (e.kind === 'binary' && e.op === '=') {
                        let cExpr: Extract<Expr, { kind: 'column' }> | null =
                          null;
                        let litVal: CellValue = null;
                        if (
                          e.left.kind === 'column' &&
                          isConstantExpr(e.right)
                        ) {
                          cExpr = e.left;
                          litVal = evalExpr(
                            e.right,
                            {},
                            undefined,
                            execSubqueryTop,
                          );
                        } else if (
                          e.right.kind === 'column' &&
                          isConstantExpr(e.left)
                        ) {
                          cExpr = e.right;
                          litVal = evalExpr(
                            e.left,
                            {},
                            undefined,
                            execSubqueryTop,
                          );
                        }
                        if (cExpr && litVal !== null) {
                          const ref = resolveColumnRef(
                            cExpr.table,
                            cExpr.name,
                            singleB,
                          );
                          if (ref?.kind === 'source') {
                            bFilterCol = ref.colIdx;
                            bFilterSet = new Set<CellValue>([litVal]);
                            if (typeof litVal === 'number')
                              bFilterSet.add(String(litVal));
                            else if (
                              typeof litVal === 'string' &&
                              litVal.trim() !== '' &&
                              !Number.isNaN(Number(litVal))
                            ) {
                              bFilterSet.add(Number(litVal));
                            }
                            break;
                          }
                        }
                      }
                    }
                    const tmpB: RowTuple = [null];
                    const rowidAliasB = getRowidAliasIndex(colInfosB);
                    scanTableRowsDirect(
                      ctx.rawBytes,
                      ctx.header,
                      masterB.rootpage,
                      colInfosB.length,
                      rowidAliasB,
                      (rowBuf) => {
                        if (whereBFns.length > 0) {
                          tmpB[0] = rowBuf;
                          for (let p = 0; p < whereBFns.length; p++) {
                            if (!isTruthy(whereBFns[p](tmpB))) return;
                          }
                        }
                        addBKey(rowBuf[colB]);
                      },
                      bMask,
                      bMaxCol,
                      bFilterCol,
                      bFilterSet,
                      false,
                    );
                  }

                  if (bKeySet.size === 0) {
                    return {
                      columns: expItems.map((it) => it.label),
                      values: [],
                      executionTimeMs: performance.now() - start,
                      freshRows: true,
                    };
                  }

                  // Step 2: Stream A decoding ONLY join + sort + whereA cols into TopKRowidHeap
                  const singleA: CompiledSource[] = [srcA];
                  const whereAFns = whereA.map((e) =>
                    compileTupleExpr(
                      e,
                      singleA,
                      undefined,
                      undefined,
                      execSubqueryTop,
                      outerScope,
                    ),
                  );
                  const scanNeededA = collectColsForSingle(whereA, singleA);
                  scanNeededA.add(colA);
                  scanNeededA.add(sortColIdx);
                  let scanMaskA: Uint8Array | undefined;
                  let scanMaxColA: number | undefined;
                  if (
                    colInfosA.length > 0 &&
                    scanNeededA.size < colInfosA.length
                  ) {
                    scanMaskA = new Uint8Array(colInfosA.length);
                    scanMaxColA = -1;
                    for (const c of scanNeededA) {
                      if (c >= 0 && c < colInfosA.length) {
                        scanMaskA[c] = 1;
                        if (c > scanMaxColA) scanMaxColA = c;
                      }
                    }
                  }

                  const heap = new TopKRowidHeap(
                    offset + limit,
                    stmt.orderBy[0].direction === 'DESC',
                  );
                  const tmpA: RowTuple = [null];
                  const rowidAliasA = getRowidAliasIndex(colInfosA);
                  const usePreFilterA = colA <= 8 || bKeySet.size < 10000;
                  const countsMap = bKeyCounts as Map<CellValue, number> | null;
                  let matchOrdinal = 0;

                  scanTableRowsDirect(
                    ctx.rawBytes,
                    ctx.header,
                    masterA.rootpage,
                    colInfosA.length,
                    rowidAliasA,
                    (rowBuf, rowid) => {
                      if (whereAFns.length > 0) {
                        tmpA[0] = rowBuf;
                        for (let p = 0; p < whereAFns.length; p++) {
                          if (!isTruthy(whereAFns[p](tmpA))) return;
                        }
                      }
                      const k = rowBuf[colA];
                      if (k === null || !bKeySet.has(k)) return;
                      const sVal = rowBuf[sortColIdx];
                      if (countsMap === null) {
                        heap.push(sVal, rowid, matchOrdinal++);
                      } else {
                        const cnt = countsMap.get(k) ?? 1;
                        for (let c = 0; c < cnt; c++) {
                          heap.push(sVal, rowid, matchOrdinal++);
                        }
                      }
                    },
                    scanMaskA,
                    scanMaxColA,
                    usePreFilterA ? colA : -1,
                    usePreFilterA ? bKeySet : undefined,
                    false,
                  );

                  const order = heap.sortedSlots();
                  const sliceEnd = Math.min(offset + limit, heap.size);
                  const outCount = Math.max(0, sliceEnd - offset);
                  if (outCount === 0) {
                    return {
                      columns: expItems.map((it) => it.label),
                      values: [],
                      executionTimeMs: performance.now() - start,
                      freshRows: true,
                    };
                  }

                  // Step 3: Late-materialize ONLY the <= limit winning rowids from A
                  const winRowidSet = new Set<number>();
                  for (let i = offset; i < sliceEnd; i++) {
                    winRowidSet.add(heap.rowids[order[i]]);
                  }
                  const sortedWinRowids = Array.from(winRowidSet).sort(
                    (a, b) => a - b,
                  );
                  const projNeededA = collectColsForSingle(
                    expItems.map((it) => it.expr),
                    singleA,
                  );
                  let projMaskA: Uint8Array | undefined;
                  let projMaxColA: number | undefined;
                  if (
                    colInfosA.length > 0 &&
                    projNeededA.size < colInfosA.length
                  ) {
                    projMaskA = new Uint8Array(colInfosA.length);
                    projMaxColA = -1;
                    for (const c of projNeededA) {
                      if (c >= 0 && c < colInfosA.length) {
                        projMaskA[c] = 1;
                        if (c > projMaxColA) projMaxColA = c;
                      }
                    }
                  }
                  const fetchedRows = findRowsByRowids(
                    ctx.rawBytes,
                    ctx.header,
                    masterA.rootpage,
                    sortedWinRowids,
                    colInfosA.length,
                    rowidAliasA,
                    projMaskA,
                    projMaxColA,
                  );
                  const rowByRowid = new Map<number, CellValue[]>();
                  for (
                    let i = 0;
                    i < sortedWinRowids.length && i < fetchedRows.length;
                    i++
                  ) {
                    rowByRowid.set(sortedWinRowids[i], fetchedRows[i]);
                  }

                  const itemFns = expItems.map((it) =>
                    compileTupleExpr(
                      it.expr,
                      singleA,
                      undefined,
                      undefined,
                      execSubqueryTop,
                      outerScope,
                    ),
                  );
                  const numItems = itemFns.length;
                  const outRows = new Array<CellValue[]>(outCount);
                  for (let i = 0; i < outCount; i++) {
                    const rid = heap.rowids[order[offset + i]];
                    tmpA[0] =
                      rowByRowid.get(rid) ??
                      new Array<CellValue>(colInfosA.length).fill(null);
                    const vals = new Array<CellValue>(numItems);
                    for (let c = 0; c < numItems; c++)
                      vals[c] = itemFns[c](tmpA, vals);
                    outRows[i] = vals;
                  }
                  return {
                    columns: expItems.map((it) => it.label),
                    values: outRows,
                    executionTimeMs: performance.now() - start,
                    freshRows: true,
                  };
                }
              }
            }
          }
        }
      }
    }
  }

  // Fast path: SELECT COUNT(*), MIN(indexed_col), MAX(indexed_col) FROM <table> (O(log N) B-Tree)
  if (
    !externalKeyFilters &&
    stmt.from &&
    stmt.joins.length === 0 &&
    !stmt.where &&
    stmt.groupBy.length === 0 &&
    !stmt.having &&
    stmt.items.length >= 1
  ) {
    const key = stmt.from.name.toLowerCase();
    const master = ctx.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === key,
    );
    if (master && master.rootpage > 0) {
      const colInfos = ctx.getTableColumns(master.name);
      const rowidAliasIdx = getRowidAliasIndex(colInfos);
      const fastVals: CellValue[] = [];
      const fastCols: string[] = [];
      let allFast = true;

      for (let i = 0; i < stmt.items.length; i++) {
        const item = stmt.items[i];
        const expr = item.expr;
        if (expr.kind !== 'func' || expr.distinct) {
          allFast = false;
          break;
        }
        if (
          expr.name === 'COUNT' &&
          (expr.args.length === 0 ||
            expr.args[0].kind === 'star' ||
            (expr.args[0].kind === 'literal' && expr.args[0].value !== null))
        ) {
          fastVals.push(ctx.getCachedRowCount(master.name, master.rootpage));
          fastCols.push(item.alias ?? defaultColumnLabel(expr, i));
        } else if (
          (expr.name === 'MIN' || expr.name === 'MAX') &&
          expr.args.length === 1 &&
          expr.args[0].kind === 'column' &&
          !ctx.tableCache.has(key)
        ) {
          const colName = expr.args[0].name;
          const colInfo = colInfos.find(
            (c) => c.name.toLowerCase() === colName.toLowerCase(),
          );
          if (!colInfo) {
            allFast = false;
            break;
          }
          const isMax = expr.name === 'MAX';
          let extremeVal: CellValue | undefined;
          if (colInfo.cid === rowidAliasIdx) {
            extremeVal = findTableRowidExtreme(
              ctx.rawBytes,
              ctx.header,
              master.rootpage,
              isMax,
            );
          } else {
            const idxRoot = ctx.getIndexRootPage(master.name, colInfo.name);
            if (idxRoot !== null) {
              extremeVal = findIndexKeyExtreme(
                ctx.rawBytes,
                ctx.header,
                idxRoot,
                isMax,
              );
            }
          }
          if (extremeVal === undefined) {
            allFast = false;
            break;
          }
          fastVals.push(extremeVal);
          fastCols.push(item.alias ?? defaultColumnLabel(expr, i));
        } else {
          allFast = false;
          break;
        }
      }

      if (allFast) {
        const offset = skipOrderAndLimit ? 0 : (stmt.offset ?? 0);
        const limit = skipOrderAndLimit ? undefined : stmt.limit;
        const empty = offset >= 1 || (limit !== undefined && limit <= 0);
        return {
          columns: fastCols,
          values: empty ? [] : [fastVals],
          executionTimeMs: performance.now() - start,
        };
      }
    }
  }

  // Fast path: Covering numeric secondary-index ungrouped aggregates (COUNT/SUM/AVG/MIN/MAX/TOTAL)
  if (
    !externalKeyFilters &&
    fromIsPhysical &&
    !hasWinInStmt &&
    stmt.from &&
    stmt.joins.length === 0 &&
    stmt.where &&
    stmt.groupBy.length === 0 &&
    !stmt.having &&
    stmt.items.length >= 1 &&
    stmt.items.every((it) => it.expr.kind !== 'star')
  ) {
    const tblKey = stmt.from.name.toLowerCase();
    const cachedData = ctx.tableCache.get(tblKey);
    if (cachedData) {
      const aggNodes: AggExprNode[] = [];
      for (let i = 0; i < stmt.items.length; i++) {
        collectAggNodes(stmt.items[i].expr, aggNodes);
      }
      if (aggNodes.length > 0) {
        const hasColOutsideAgg = (e: Expr): boolean => {
          switch (e.kind) {
            case 'column':
            case 'star':
              return true;
            case 'func':
              if (isAggregateFunc(e)) return false;
              return e.args.some(hasColOutsideAgg);
            case 'binary':
              return hasColOutsideAgg(e.left) || hasColOutsideAgg(e.right);
            case 'between':
              return (
                hasColOutsideAgg(e.expr) ||
                hasColOutsideAgg(e.low) ||
                hasColOutsideAgg(e.high)
              );
            case 'unary':
            case 'isNull':
            case 'cast':
            case 'collate':
              return hasColOutsideAgg(e.expr);
            case 'inList':
              return hasColOutsideAgg(e.expr) || e.list.some(hasColOutsideAgg);
            case 'rowValue':
              return e.items.some(hasColOutsideAgg);
            case 'case':
              return (
                (e.baseExpr ? hasColOutsideAgg(e.baseExpr) : false) ||
                e.whens.some(
                  (w) => hasColOutsideAgg(w.cond) || hasColOutsideAgg(w.then),
                ) ||
                (e.elseExpr ? hasColOutsideAgg(e.elseExpr) : false)
              );
            default:
              return false;
          }
        };
        if (!stmt.items.some((it) => hasColOutsideAgg(it.expr))) {
          const colInfos = ctx.getTableColumns(stmt.from.name);
          const colNames = colInfos.map((c) => c.name);
          const colMap = new Map<string, number>();
          colNames.forEach((c, idx) => {
            colMap.set(c.toLowerCase(), idx);
          });
          const singleSrc: CompiledSource[] = [
            {
              tableName: stmt.from.name,
              alias: (stmt.from.alias ?? stmt.from.name).toLowerCase(),
              columns: colNames,
              colMap,
            },
          ];
          const idxMatch = tryMatchCachedTableIndex(
            ctx,
            stmt.from.name,
            cachedData,
            colInfos,
            splitAndConjuncts(stmt.where),
            singleSrc,
            execSubqueryTop,
          );
          if (idxMatch?.coveredAll && idxMatch.slice.numKeys !== null) {
            const targetColIdx = idxMatch.orderedColIdx;
            let allCovered = true;
            let needsSum = false;
            for (let a = 0; a < aggNodes.length; a++) {
              const an = aggNodes[a];
              if (an.distinct || an.filter) {
                allCovered = false;
                break;
              }
              const fn = an.name;
              if (fn === 'COUNT') {
                if (
                  an.args.length === 0 ||
                  an.args[0].kind === 'star' ||
                  (an.args[0].kind === 'literal' && an.args[0].value !== null)
                ) {
                  continue;
                }
                if (an.args.length === 1 && an.args[0].kind === 'column') {
                  const ref = resolveColumnRef(
                    an.args[0].table,
                    an.args[0].name,
                    singleSrc,
                  );
                  if (
                    ref &&
                    ref.kind === 'source' &&
                    ref.colIdx === targetColIdx
                  )
                    continue;
                }
                allCovered = false;
                break;
              } else if (
                fn === 'SUM' ||
                fn === 'TOTAL' ||
                fn === 'AVG' ||
                fn === 'MIN' ||
                fn === 'MAX'
              ) {
                if (an.args.length === 1 && an.args[0].kind === 'column') {
                  const ref = resolveColumnRef(
                    an.args[0].table,
                    an.args[0].name,
                    singleSrc,
                  );
                  if (
                    ref &&
                    ref.kind === 'source' &&
                    ref.colIdx === targetColIdx
                  ) {
                    if (fn === 'SUM' || fn === 'TOTAL' || fn === 'AVG')
                      needsSum = true;
                    continue;
                  }
                }
                allCovered = false;
                break;
              } else {
                allCovered = false;
                break;
              }
            }
            if (allCovered) {
              const numKeys = idxMatch.slice.numKeys;
              const lo = idxMatch.lo;
              const hi = idxMatch.hi;
              const count = Math.max(0, hi - lo);
              let sumVal = 0;
              if (needsSum && count > 0) {
                let s0 = 0;
                let s1 = 0;
                let s2 = 0;
                let s3 = 0;
                let k = lo;
                const hi4 = hi - 3;
                for (; k < hi4; k += 4) {
                  s0 += numKeys[k];
                  s1 += numKeys[k + 1];
                  s2 += numKeys[k + 2];
                  s3 += numKeys[k + 3];
                }
                for (; k < hi; k++) s0 += numKeys[k];
                sumVal = cleanFloat(s0 + s1 + (s2 + s3));
              }
              const aggSlotMap = new Map<AggExprNode, number>();
              const aggVals = new Array<CellValue>(aggNodes.length);
              for (let a = 0; a < aggNodes.length; a++) {
                const an = aggNodes[a];
                aggSlotMap.set(an, a);
                switch (an.name) {
                  case 'COUNT':
                    aggVals[a] = count;
                    break;
                  case 'SUM':
                    aggVals[a] = count > 0 ? sumVal : null;
                    break;
                  case 'TOTAL':
                    aggVals[a] = count > 0 ? sumVal : 0;
                    break;
                  case 'AVG':
                    aggVals[a] = count > 0 ? cleanFloat(sumVal / count) : null;
                    break;
                  case 'MIN':
                    aggVals[a] = count > 0 ? numKeys[lo] : null;
                    break;
                  case 'MAX':
                    aggVals[a] = count > 0 ? numKeys[hi - 1] : null;
                    break;
                }
              }
              const outRow = new Array<CellValue>(stmt.items.length);
              const outCols = new Array<string>(stmt.items.length);
              const emptyTuple: RowTuple = [null];
              for (let i = 0; i < stmt.items.length; i++) {
                const it = stmt.items[i];
                outCols[i] = it.alias ?? defaultColumnLabel(it.expr, i);
                const directSlot =
                  it.expr.kind === 'func' ? aggSlotMap.get(it.expr) : undefined;
                if (directSlot !== undefined) {
                  outRow[i] = aggVals[directSlot];
                } else {
                  const fn = compileTupleExpr(
                    it.expr,
                    singleSrc,
                    undefined,
                    aggSlotMap,
                    execSubqueryTop,
                    outerScope,
                  );
                  outRow[i] = fn(emptyTuple, outRow, aggVals);
                }
              }
              const offset = skipOrderAndLimit ? 0 : (stmt.offset ?? 0);
              const limit = skipOrderAndLimit ? undefined : stmt.limit;
              const empty = offset >= 1 || (limit !== undefined && limit <= 0);
              return {
                columns: outCols,
                values: empty ? [] : [outRow],
                executionTimeMs: performance.now() - start,
              };
            }
          }
        }
      }
    }
  }

  const execSubquery: SubqueryExecutor = (q, nextOuterScope) =>
    executeSelect(ctx, q, start, nextOuterScope ?? outerScope);
  execSubquery.resolveSourceCols = resolveSourceCols;
  const prepared = ctx.prepareSelectTuples(
    stmt,
    execSubquery,
    externalKeyFilters,
    undefined,
    outerScope,
  );
  const {
    sources,
    expandedItems,
    needsAggregation,
    singleTableRows,
    streamSingleTable,
    streamTuples,
  } = prepared;
  let tuples = prepared.tuples;

  const outputAliases = new Map<string, number>();
  expandedItems.forEach((item, i) => {
    outputAliases.set(item.label.toLowerCase(), i);
  });

  const winNodes: WinExprNode[] = [];
  for (const item of expandedItems) collectWinNodes(item.expr, winNodes);
  for (const ord of stmt.orderBy) collectWinNodes(ord.expr, winNodes);
  const hasWindows = winNodes.length > 0;
  const winSlotMap = hasWindows ? new Map<WinExprNode, number>() : undefined;
  if (winSlotMap) {
    winNodes.forEach((node, idx) => {
      winSlotMap.set(node, idx);
    });
  }

  let projected: ProjectedEntry[] = [];

  if (needsAggregation) {
    const aggOutcome = executeAggregatedSelect({
      stmt,
      start,
      skipOrderAndLimit,
      sources,
      expandedItems,
      outputAliases,
      tuples,
      singleTableRows,
      streamSingleTable,
      streamTuples,
      winNodes,
      hasWindows,
      winSlotMap,
      execSubquery,
      outerScope,
    });
    if (aggOutcome.kind === 'direct') {
      return aggOutcome.result;
    }
    projected = aggOutcome.projected;
  } else {
    const itemFns = expandedItems.map((item) =>
      compileTupleExpr(
        item.expr,
        sources,
        undefined,
        undefined,
        execSubquery,
        outerScope,
        winSlotMap,
      ),
    );
    const numItems = itemFns.length;

    // Fast path 1: Streaming single-table DISTINCT directly from B-Tree bytes
    if (!hasWindows && stmt.distinct && streamSingleTable !== undefined) {
      const distinctRows: CellValue[][] = [];
      const distinctEntries: ProjectedEntry[] = [];
      const needOrderEntries = !skipOrderAndLimit && stmt.orderBy.length > 0;
      const tmpTuple: RowTuple = [null];

      if (numItems === 1) {
        const expr0 = expandedItems[0].expr;
        let directCol0 = -1;
        if (expr0.kind === 'column') {
          const ref = resolveColumnRef(expr0.table, expr0.name, sources);
          if (ref && ref.kind === 'source' && ref.srcIdx === 0)
            directCol0 = ref.colIdx;
        }
        const seen = new Set<CellValue>();
        streamSingleTable((row) => {
          let v: CellValue;
          if (directCol0 >= 0) {
            v = row[directCol0];
          } else {
            tmpTuple[0] = row;
            v = itemFns[0](tmpTuple);
          }
          const key: CellValue =
            v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
          if (seen.has(key)) return;
          seen.add(key);
          if (needOrderEntries)
            distinctEntries.push({ values: [v], tuple: [row.slice()] });
          else distinctRows.push([v]);
        });
      } else if (numItems === 2) {
        const expr0 = expandedItems[0].expr;
        const expr1 = expandedItems[1].expr;
        let directCol0 = -1;
        let directCol1 = -1;
        if (expr0.kind === 'column') {
          const ref = resolveColumnRef(expr0.table, expr0.name, sources);
          if (ref && ref.kind === 'source' && ref.srcIdx === 0)
            directCol0 = ref.colIdx;
        }
        if (expr1.kind === 'column') {
          const ref = resolveColumnRef(expr1.table, expr1.name, sources);
          if (ref && ref.kind === 'source' && ref.srcIdx === 0)
            directCol1 = ref.colIdx;
        }
        const rootMap = new Map<CellValue, Set<CellValue>>();
        streamSingleTable((row) => {
          let v0: CellValue;
          let v1: CellValue;
          if (directCol0 >= 0 && directCol1 >= 0) {
            v0 = row[directCol0];
            v1 = row[directCol1];
          } else {
            tmpTuple[0] = row;
            v0 = directCol0 >= 0 ? row[directCol0] : itemFns[0](tmpTuple);
            v1 = directCol1 >= 0 ? row[directCol1] : itemFns[1](tmpTuple);
          }
          const k0: CellValue =
            v0 instanceof Uint8Array ? `__blob__:${bytesToHex(v0)}` : v0;
          let inner = rootMap.get(k0);
          if (!inner) {
            inner = new Set<CellValue>();
            rootMap.set(k0, inner);
          }
          const k1: CellValue =
            v1 instanceof Uint8Array ? `__blob__:${bytesToHex(v1)}` : v1;
          if (inner.has(k1)) return;
          inner.add(k1);
          const values: CellValue[] = [v0, v1];
          if (needOrderEntries)
            distinctEntries.push({ values, tuple: [row.slice()] });
          else distinctRows.push(values);
        });
      } else {
        const rootMap = new Map<CellValue, unknown>();
        const lastIdx = numItems - 1;
        streamSingleTable((row) => {
          tmpTuple[0] = row;
          const values = new Array<CellValue>(numItems);
          for (let c = 0; c < numItems; c++)
            values[c] = itemFns[c](tmpTuple, values);
          let curMap = rootMap;
          for (let c = 0; c < lastIdx; c++) {
            const v = values[c];
            const k: CellValue =
              v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
            let nextMap = curMap.get(k) as Map<CellValue, unknown> | undefined;
            if (!nextMap) {
              nextMap = new Map<CellValue, unknown>();
              curMap.set(k, nextMap);
            }
            curMap = nextMap;
          }
          const lv = values[lastIdx];
          const lk: CellValue =
            lv instanceof Uint8Array ? `__blob__:${bytesToHex(lv)}` : lv;
          if (curMap.has(lk)) return;
          curMap.set(lk, 1);
          if (needOrderEntries)
            distinctEntries.push({ values, tuple: [row.slice()] });
          else distinctRows.push(values);
        });
      }

      if (!needOrderEntries) {
        let outRows = distinctRows;
        if (!skipOrderAndLimit) {
          const offset = stmt.offset ?? 0;
          if (stmt.limit !== undefined)
            outRows = outRows.slice(offset, offset + stmt.limit);
          else if (offset > 0) outRows = outRows.slice(offset);
        }
        return {
          columns: expandedItems.map((i) => i.label),
          values: outRows,
          executionTimeMs: performance.now() - start,
          freshRows: true,
        };
      }

      const ordFns = stmt.orderBy.map((ord) => ({
        fn: compileTupleExpr(
          ord.expr,
          sources,
          outputAliases,
          undefined,
          execSubquery,
          outerScope,
        ),
        direction: ord.direction,
        collation: resolveOrderCollation(
          ord,
          sources,
          expandedItems,
          outputAliases,
        ),
      }));
      distinctEntries.sort((a, b) => {
        for (let i = 0; i < ordFns.length; i++) {
          const o = ordFns[i];
          const cmp = compareValues(
            o.fn(a.tuple, a.values),
            o.fn(b.tuple, b.values),
            o.collation,
          );
          if (cmp !== 0) return o.direction === 'DESC' ? -cmp : cmp;
        }
        return 0;
      });
      const offset = stmt.offset ?? 0;
      const sliced =
        stmt.limit !== undefined
          ? distinctEntries.slice(offset, offset + stmt.limit)
          : offset > 0
            ? distinctEntries.slice(offset)
            : distinctEntries;
      return {
        columns: expandedItems.map((i) => i.label),
        values: sliced.map((e) => e.values),
        executionTimeMs: performance.now() - start,
      };
    }

    // Fast path 2: no ORDER BY and no DISTINCT -> slice BEFORE projecting (with zero-tuple-alloc direct column fast path)
    if (
      !hasWindows &&
      !stmt.distinct &&
      (skipOrderAndLimit || stmt.orderBy.length === 0)
    ) {
      if (singleTableRows !== undefined) {
        const totalRows = singleTableRows.length;
        let startIdx = 0;
        let endIdx = totalRows;
        if (!skipOrderAndLimit) {
          const offset = stmt.offset ?? 0;
          if (offset > 0) startIdx = Math.min(offset, totalRows);
          if (stmt.limit !== undefined)
            endIdx = Math.min(startIdx + stmt.limit, totalRows);
        }
        const count = Math.max(0, endIdx - startIdx);
        const outRows = new Array<CellValue[]>(count);

        const directCols = new Int32Array(numItems);
        let allDirectCols = numItems > 0;
        for (let c = 0; c < numItems; c++) {
          const e = expandedItems[c].expr;
          if (e.kind === 'column') {
            const ref = resolveColumnRef(e.table, e.name, sources);
            if (ref && ref.kind === 'source' && ref.srcIdx === 0) {
              directCols[c] = ref.colIdx;
              continue;
            }
          }
          allDirectCols = false;
          break;
        }

        if (allDirectCols) {
          if (numItems === 1) {
            const c0 = directCols[0];
            for (let i = 0; i < count; i++)
              outRows[i] = [singleTableRows[startIdx + i][c0]];
          } else if (numItems === 2) {
            const c0 = directCols[0],
              c1 = directCols[1];
            for (let i = 0; i < count; i++) {
              const r = singleTableRows[startIdx + i];
              outRows[i] = [r[c0], r[c1]];
            }
          } else if (numItems === 3) {
            const c0 = directCols[0],
              c1 = directCols[1],
              c2 = directCols[2];
            for (let i = 0; i < count; i++) {
              const r = singleTableRows[startIdx + i];
              outRows[i] = [r[c0], r[c1], r[c2]];
            }
          } else if (numItems === 4) {
            const c0 = directCols[0],
              c1 = directCols[1],
              c2 = directCols[2],
              c3 = directCols[3];
            for (let i = 0; i < count; i++) {
              const r = singleTableRows[startIdx + i];
              outRows[i] = [r[c0], r[c1], r[c2], r[c3]];
            }
          } else {
            for (let i = 0; i < count; i++) {
              const r = singleTableRows[startIdx + i];
              const values = new Array<CellValue>(numItems);
              for (let c = 0; c < numItems; c++) values[c] = r[directCols[c]];
              outRows[i] = values;
            }
          }
        } else {
          const tmpTuple: RowTuple = [null];
          for (let i = 0; i < count; i++) {
            tmpTuple[0] = singleTableRows[startIdx + i];
            const values = new Array<CellValue>(numItems);
            for (let c = 0; c < numItems; c++) {
              values[c] = itemFns[c](tmpTuple, values);
            }
            outRows[i] = values;
          }
        }
        return {
          columns: expandedItems.map((i) => i.label),
          values: outRows,
          executionTimeMs: performance.now() - start,
          freshRows: true,
        };
      }

      let startIdx = 0;
      let endIdx = tuples.length;
      if (!skipOrderAndLimit) {
        const offset = stmt.offset ?? 0;
        if (offset > 0) startIdx = Math.min(offset, tuples.length);
        if (stmt.limit !== undefined)
          endIdx = Math.min(startIdx + stmt.limit, tuples.length);
      }
      const count = Math.max(0, endIdx - startIdx);
      const outRows = new Array<CellValue[]>(count);
      for (let i = 0; i < count; i++) {
        const t = tuples[startIdx + i];
        const values = new Array<CellValue>(numItems);
        for (let c = 0; c < numItems; c++) {
          values[c] = itemFns[c](t, values);
        }
        outRows[i] = values;
      }
      return {
        columns: expandedItems.map((i) => i.label),
        values: outRows,
        executionTimeMs: performance.now() - start,
        freshRows: true,
      };
    }

    const canSliceWindowSingleTable =
      hasWindows &&
      singleTableRows !== undefined &&
      !stmt.distinct &&
      (skipOrderAndLimit || stmt.orderBy.length === 0);

    const canTopK =
      !hasWindows &&
      !stmt.distinct &&
      !skipOrderAndLimit &&
      stmt.orderBy.length > 0 &&
      stmt.limit !== undefined;

    // Fast path 3: Bounded Top-K binary heap for ORDER BY ... LIMIT N [OFFSET M] (O(N log K))
    if (canTopK && stmt.limit !== undefined) {
      const useSingleRows =
        singleTableRows !== undefined && tuples.length === 0;
      const totalRows =
        useSingleRows && singleTableRows
          ? singleTableRows.length
          : tuples.length;
      const offset = stmt.offset ?? 0;
      const limit = stmt.limit;
      if (limit <= 0 || offset >= totalRows) {
        return {
          columns: expandedItems.map((i) => i.label),
          values: [],
          executionTimeMs: performance.now() - start,
          freshRows: true,
        };
      }
      const k = Math.min(totalRows, offset + limit);
      if (k > 0 && k <= 5000 && k * 4 < totalRows) {
        const ordCompiled = stmt.orderBy.map((ord) => {
          let targetExpr = ord.expr;
          if (targetExpr.kind === 'column' && !targetExpr.table) {
            const outIdx = outputAliases.get(targetExpr.name.toLowerCase());
            if (outIdx !== undefined) targetExpr = expandedItems[outIdx].expr;
          }
          let directSrc = -1;
          let directCol = -1;
          if (targetExpr.kind === 'column') {
            const ref = resolveColumnRef(
              targetExpr.table,
              targetExpr.name,
              sources,
            );
            if (ref && ref.kind === 'source') {
              directSrc = ref.srcIdx;
              directCol = ref.colIdx;
            }
          }
          return {
            fn:
              directSrc >= 0
                ? null
                : compileTupleExpr(
                    targetExpr,
                    sources,
                    undefined,
                    undefined,
                    execSubquery,
                    outerScope,
                  ),
            directSrc,
            directCol,
            desc: ord.direction === 'DESC',
            collation: resolveOrderCollation(
              ord,
              sources,
              expandedItems,
              outputAliases,
            ),
          };
        });

        const heap = new Int32Array(k);
        for (let i = 0; i < k; i++) heap[i] = i;

        const ordLen = ordCompiled.length;
        const o0 = ordCompiled[0];
        const dSrc0 = o0.directSrc;
        const dCol0 = o0.directCol;
        const oFn0 = o0.fn;
        const desc0 = o0.desc;
        const coll0 = o0.collation;

        if (useSingleRows && singleTableRows) {
          const rows = singleTableRows;
          const tmpTa: RowTuple = [null];
          const tmpTb: RowTuple = [null];
          const getVal0 = (idx: number): CellValue => {
            if (dCol0 >= 0) return rows[idx][dCol0];
            tmpTa[0] = rows[idx];
            return oFn0 ? oFn0(tmpTa) : null;
          };
          const cmpIdx =
            ordLen === 1
              ? (ia: number, ib: number): number => {
                  const va = getVal0(ia);
                  const vb = getVal0(ib);
                  let c: number;
                  if (
                    !coll0 &&
                    typeof va === 'number' &&
                    typeof vb === 'number'
                  ) {
                    c = va < vb ? -1 : va > vb ? 1 : 0;
                  } else {
                    c = compareValues(va, vb, coll0);
                  }
                  const sc = desc0 ? -c : c;
                  return sc !== 0 ? sc : ia - ib;
                }
              : (ia: number, ib: number): number => {
                  const ra = rows[ia];
                  const rb = rows[ib];
                  for (let o = 0; o < ordLen; o++) {
                    const spec = ordCompiled[o];
                    let va: CellValue;
                    let vb: CellValue;
                    if (spec.directCol >= 0) {
                      va = ra[spec.directCol];
                      vb = rb[spec.directCol];
                    } else {
                      tmpTa[0] = ra;
                      tmpTb[0] = rb;
                      va = spec.fn ? spec.fn(tmpTa) : null;
                      vb = spec.fn ? spec.fn(tmpTb) : null;
                    }
                    let c: number;
                    if (
                      !spec.collation &&
                      typeof va === 'number' &&
                      typeof vb === 'number'
                    ) {
                      c = va < vb ? -1 : va > vb ? 1 : 0;
                    } else {
                      c = compareValues(va, vb, spec.collation);
                    }
                    if (c !== 0) return spec.desc ? -c : c;
                  }
                  return ia - ib;
                };

          const siftDown = (startPos: number) => {
            let pos = startPos;
            while (true) {
              const left = (pos << 1) + 1;
              if (left >= k) break;
              const right = left + 1;
              let largest = pos;
              if (cmpIdx(heap[left], heap[largest]) > 0) largest = left;
              if (right < k && cmpIdx(heap[right], heap[largest]) > 0)
                largest = right;
              if (largest === pos) break;
              const tmp = heap[pos];
              heap[pos] = heap[largest];
              heap[largest] = tmp;
              pos = largest;
            }
          };
          for (let i = (k >>> 1) - 1; i >= 0; i--) siftDown(i);

          let rootVal0 = getVal0(heap[0]);
          if (dCol0 >= 0 && !coll0) {
            if (desc0) {
              for (let i = k; i < totalRows; i++) {
                const candVal0 = rows[i][dCol0];
                if (
                  typeof candVal0 === 'number' &&
                  typeof rootVal0 === 'number'
                ) {
                  if (candVal0 < rootVal0) continue;
                  if (
                    candVal0 === rootVal0 &&
                    (ordLen === 1 || cmpIdx(i, heap[0]) >= 0)
                  )
                    continue;
                  heap[0] = i;
                  siftDown(0);
                  rootVal0 = rows[heap[0]][dCol0];
                } else {
                  const c0 = compareValues(candVal0, rootVal0, undefined);
                  if (c0 < 0) continue;
                  if (c0 === 0 && (ordLen === 1 || cmpIdx(i, heap[0]) >= 0))
                    continue;
                  heap[0] = i;
                  siftDown(0);
                  rootVal0 = rows[heap[0]][dCol0];
                }
              }
            } else {
              for (let i = k; i < totalRows; i++) {
                const candVal0 = rows[i][dCol0];
                if (
                  typeof candVal0 === 'number' &&
                  typeof rootVal0 === 'number'
                ) {
                  if (candVal0 > rootVal0) continue;
                  if (
                    candVal0 === rootVal0 &&
                    (ordLen === 1 || cmpIdx(i, heap[0]) >= 0)
                  )
                    continue;
                  heap[0] = i;
                  siftDown(0);
                  rootVal0 = rows[heap[0]][dCol0];
                } else {
                  const c0 = compareValues(candVal0, rootVal0, undefined);
                  if (c0 > 0) continue;
                  if (c0 === 0 && (ordLen === 1 || cmpIdx(i, heap[0]) >= 0))
                    continue;
                  heap[0] = i;
                  siftDown(0);
                  rootVal0 = rows[heap[0]][dCol0];
                }
              }
            }
          } else {
            for (let i = k; i < totalRows; i++) {
              const candVal0 = getVal0(i);
              const c0 = compareValues(candVal0, rootVal0, coll0);
              const sc0 = desc0 ? -c0 : c0;
              if (sc0 > 0) continue;
              if (sc0 === 0 && (ordLen === 1 || cmpIdx(i, heap[0]) >= 0))
                continue;
              heap[0] = i;
              siftDown(0);
              rootVal0 = getVal0(heap[0]);
            }
          }

          const winners = Array.from(heap);
          winners.sort(cmpIdx);
          const sliceEnd = Math.min(winners.length, offset + limit);
          const outRows = new Array<CellValue[]>(
            Math.max(0, sliceEnd - offset),
          );
          for (let i = offset; i < sliceEnd; i++) {
            tmpTa[0] = rows[winners[i]];
            const values = new Array<CellValue>(numItems);
            for (let c = 0; c < numItems; c++)
              values[c] = itemFns[c](tmpTa, values);
            outRows[i - offset] = values;
          }
          return {
            columns: expandedItems.map((i) => i.label),
            values: outRows,
            executionTimeMs: performance.now() - start,
            freshRows: true,
          };
        }

        const getVal0 = (idx: number): CellValue => {
          const t = tuples[idx];
          if (dSrc0 >= 0) {
            const r = t[dSrc0];
            return r !== null ? r[dCol0] : null;
          }
          return oFn0 ? oFn0(t) : null;
        };
        const cmpIdx =
          ordLen === 1
            ? (ia: number, ib: number): number => {
                const va = getVal0(ia);
                const vb = getVal0(ib);
                let c: number;
                if (
                  !coll0 &&
                  typeof va === 'number' &&
                  typeof vb === 'number'
                ) {
                  c = va < vb ? -1 : va > vb ? 1 : 0;
                } else {
                  c = compareValues(va, vb, coll0);
                }
                const sc = desc0 ? -c : c;
                return sc !== 0 ? sc : ia - ib;
              }
            : (ia: number, ib: number): number => {
                const ta = tuples[ia];
                const tb = tuples[ib];
                for (let o = 0; o < ordLen; o++) {
                  const spec = ordCompiled[o];
                  const va =
                    spec.directSrc >= 0
                      ? (ta[spec.directSrc]?.[spec.directCol] ?? null)
                      : spec.fn
                        ? spec.fn(ta)
                        : null;
                  const vb =
                    spec.directSrc >= 0
                      ? (tb[spec.directSrc]?.[spec.directCol] ?? null)
                      : spec.fn
                        ? spec.fn(tb)
                        : null;
                  let c: number;
                  if (
                    !spec.collation &&
                    typeof va === 'number' &&
                    typeof vb === 'number'
                  ) {
                    c = va < vb ? -1 : va > vb ? 1 : 0;
                  } else {
                    c = compareValues(va, vb, spec.collation);
                  }
                  if (c !== 0) return spec.desc ? -c : c;
                }
                return ia - ib;
              };

        const siftDown = (startPos: number) => {
          let pos = startPos;
          while (true) {
            const left = (pos << 1) + 1;
            if (left >= k) break;
            const right = left + 1;
            let largest = pos;
            if (cmpIdx(heap[left], heap[largest]) > 0) largest = left;
            if (right < k && cmpIdx(heap[right], heap[largest]) > 0)
              largest = right;
            if (largest === pos) break;
            const tmp = heap[pos];
            heap[pos] = heap[largest];
            heap[largest] = tmp;
            pos = largest;
          }
        };
        for (let i = (k >>> 1) - 1; i >= 0; i--) siftDown(i);

        let rootVal0 = getVal0(heap[0]);
        for (let i = k; i < totalRows; i++) {
          const candVal0 = getVal0(i);
          if (
            !coll0 &&
            typeof candVal0 === 'number' &&
            typeof rootVal0 === 'number'
          ) {
            if (desc0 ? candVal0 < rootVal0 : candVal0 > rootVal0) continue;
            if (
              candVal0 === rootVal0 &&
              (ordLen === 1 || cmpIdx(i, heap[0]) >= 0)
            )
              continue;
          } else {
            const c0 = compareValues(candVal0, rootVal0, coll0);
            const sc0 = desc0 ? -c0 : c0;
            if (sc0 > 0) continue;
            if (sc0 === 0 && (ordLen === 1 || cmpIdx(i, heap[0]) >= 0))
              continue;
          }
          heap[0] = i;
          siftDown(0);
          rootVal0 = getVal0(heap[0]);
        }

        const winners = Array.from(heap);
        winners.sort(cmpIdx);
        const sliceEnd = Math.min(winners.length, offset + limit);
        const outRows = new Array<CellValue[]>(Math.max(0, sliceEnd - offset));
        for (let i = offset; i < sliceEnd; i++) {
          const t = tuples[winners[i]];
          const values = new Array<CellValue>(numItems);
          for (let c = 0; c < numItems; c++) values[c] = itemFns[c](t, values);
          outRows[i - offset] = values;
        }
        return {
          columns: expandedItems.map((i) => i.label),
          values: outRows,
          executionTimeMs: performance.now() - start,
          freshRows: true,
        };
      }
    }

    if (
      !canSliceWindowSingleTable &&
      singleTableRows !== undefined &&
      tuples.length === 0 &&
      singleTableRows.length > 0
    ) {
      tuples = new Array<RowTuple>(singleTableRows.length);
      for (let i = 0; i < singleTableRows.length; i++)
        tuples[i] = [singleTableRows[i]];
    }

    if (hasWindows) {
      const canSliceBeforeProject =
        !stmt.distinct && (skipOrderAndLimit || stmt.orderBy.length === 0);
      const totalWinRows =
        canSliceWindowSingleTable && singleTableRows
          ? singleTableRows.length
          : tuples.length;
      let startIdx = 0;
      let endIdx = totalWinRows;
      if (canSliceBeforeProject && !skipOrderAndLimit) {
        const offset = stmt.offset ?? 0;
        if (offset > 0) startIdx = Math.min(offset, totalWinRows);
        if (stmt.limit !== undefined)
          endIdx = Math.min(startIdx + stmt.limit, totalWinRows);
      }
      const winValsPerRow = evaluateWindowNodes(
        winNodes,
        stmt.windows,
        [],
        sources,
        execSubquery,
        outerScope,
        canSliceBeforeProject && (startIdx > 0 || endIdx < totalWinRows)
          ? [startIdx, endIdx]
          : undefined,
        canSliceWindowSingleTable ? undefined : tuples,
        canSliceWindowSingleTable ? singleTableRows : undefined,
      );
      if (canSliceBeforeProject) {
        const count = Math.max(0, endIdx - startIdx);
        const outRows = new Array<CellValue[]>(count);
        if (canSliceWindowSingleTable && singleTableRows) {
          const tmpTuple: RowTuple = [null];
          for (let i = 0; i < count; i++) {
            const idx = startIdx + i;
            tmpTuple[0] = singleTableRows[idx];
            const wv = winValsPerRow[idx];
            const values = new Array<CellValue>(numItems);
            for (let c = 0; c < numItems; c++) {
              values[c] = itemFns[c](tmpTuple, values, undefined, wv);
            }
            outRows[i] = values;
          }
        } else {
          for (let i = 0; i < count; i++) {
            const idx = startIdx + i;
            const t = tuples[idx];
            const wv = winValsPerRow[idx];
            const values = new Array<CellValue>(numItems);
            for (let c = 0; c < numItems; c++) {
              values[c] = itemFns[c](t, values, undefined, wv);
            }
            outRows[i] = values;
          }
        }
        return {
          columns: expandedItems.map((i) => i.label),
          values: outRows,
          executionTimeMs: performance.now() - start,
          freshRows: true,
        };
      }
      projected = new Array<ProjectedEntry>(tuples.length);
      for (let i = 0; i < tuples.length; i++) {
        const t = tuples[i];
        const wv = winValsPerRow[i];
        const values = new Array<CellValue>(numItems);
        for (let c = 0; c < numItems; c++) {
          values[c] = itemFns[c](t, values, undefined, wv);
        }
        projected[i] = { values, tuple: t, winVals: wv };
      }
    } else {
      projected = new Array<ProjectedEntry>(tuples.length);
      for (let i = 0; i < tuples.length; i++) {
        const t = tuples[i];
        const values = new Array<CellValue>(numItems);
        for (let c = 0; c < numItems; c++) {
          values[c] = itemFns[c](t, values);
        }
        projected[i] = { values, tuple: t };
      }
    }

    if (!skipOrderAndLimit && stmt.orderBy.length > 0) {
      const ordFns = stmt.orderBy.map((ord) => ({
        fn: compileTupleExpr(
          ord.expr,
          sources,
          outputAliases,
          undefined,
          execSubquery,
          outerScope,
          winSlotMap,
        ),
        direction: ord.direction,
        collation: resolveOrderCollation(
          ord,
          sources,
          expandedItems,
          outputAliases,
        ),
      }));
      projected.sort((a, b) => {
        for (let i = 0; i < ordFns.length; i++) {
          const o = ordFns[i];
          const va = o.fn(a.tuple, a.values, undefined, a.winVals);
          const vb = o.fn(b.tuple, b.values, undefined, b.winVals);
          const cmp = compareValues(va, vb, o.collation);
          if (cmp !== 0) return o.direction === 'DESC' ? -cmp : cmp;
        }
        return 0;
      });
    }
  }

  if (stmt.distinct && projected.length > 1) {
    const numCols = expandedItems.length;
    const deduped: ProjectedEntry[] = [];
    if (numCols === 1) {
      const seen = new Set<CellValue>();
      for (let i = 0; i < projected.length; i++) {
        const entry = projected[i];
        const v = entry.values[0];
        const k: CellValue =
          v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
        if (!seen.has(k)) {
          seen.add(k);
          deduped.push(entry);
        }
      }
    } else if (numCols > 1) {
      const rootMap = new Map<CellValue, unknown>();
      const lastIdx = numCols - 1;
      for (let i = 0; i < projected.length; i++) {
        const entry = projected[i];
        const vals = entry.values;
        let curMap = rootMap;
        for (let c = 0; c < lastIdx; c++) {
          const v = vals[c];
          const k: CellValue =
            v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
          let nextMap = curMap.get(k) as Map<CellValue, unknown> | undefined;
          if (!nextMap) {
            nextMap = new Map<CellValue, unknown>();
            curMap.set(k, nextMap);
          }
          curMap = nextMap;
        }
        const lv = vals[lastIdx];
        const lk: CellValue =
          lv instanceof Uint8Array ? `__blob__:${bytesToHex(lv)}` : lv;
        if (!curMap.has(lk)) {
          curMap.set(lk, 1);
          deduped.push(entry);
        }
      }
    }
    projected = deduped;
  }

  if (!skipOrderAndLimit) {
    const offset = stmt.offset ?? 0;
    if (stmt.limit !== undefined) {
      projected = projected.slice(offset, offset + stmt.limit);
    } else if (offset > 0) {
      projected = projected.slice(offset);
    }
  }

  return {
    columns: expandedItems.map((i) => i.label),
    values: projected.map((p) => p.values),
    executionTimeMs: performance.now() - start,
    freshRows: true,
  };
}
