import { readIndexBTreeSlice } from '../binary/indexBTree';
import {
  findRowByRowid,
  readTableBTreeSlice,
  readTableBTreeSliceReverse,
} from '../binary/tableBTree';
import {
  scanTableRowsDirect,
  scanTableRowsPaginatedJoin,
  searchTableRowsPageDirect,
  sortTableRowsPageDirect,
} from '../binary/tableScanner';
import { TopKRowidHeap } from '../core/topKHeap';
import type { CellValue, CompiledSource, RowTuple } from '../core/types';
import { resolveColumnRef } from '../eval/expressions';
import { getRowidAliasIndex } from '../schema/constraints';
import { SqlParser } from '../sql/parser';
import { tokenize } from '../sql/tokenizer';
import type { EngineContext, ExternalKeyFilter } from './types';
import {
  getOrBuildLazyViewPlan,
  getOrBuildStreamingJoinViewPlan,
} from './viewPlanner';

export interface FastPageResult {
  columns: string[];
  rows: CellValue[][];
  rowIndices: number[];
  totalRows: number;
}

function tryReadGroupedLeftJoinViewPage(
  ctx: EngineContext,
  sql: string,
  offset: number,
  limit: number,
): FastPageResult | null {
  if (offset < 0 || limit <= 0 || limit > 256) return null;
  const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
  if (!asMatch) return null;
  const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
  const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
  if (
    stmt?.kind !== 'select' ||
    !stmt.from ||
    stmt.from.subquery ||
    stmt.joins.length !== 1 ||
    stmt.joins[0].type !== 'LEFT' ||
    stmt.joins[0].table.subquery ||
    stmt.where ||
    stmt.having ||
    stmt.distinct ||
    stmt.orderBy.length > 0 ||
    stmt.limit !== undefined ||
    stmt.offset !== undefined ||
    (stmt.unions && stmt.unions.length > 0) ||
    (stmt.compounds && stmt.compounds.length > 0) ||
    stmt.groupBy.length !== 1
  ) {
    return null;
  }

  const on = stmt.joins[0].on;
  if (
    on?.kind !== 'binary' ||
    on.op !== '=' ||
    on.left.kind !== 'column' ||
    on.right.kind !== 'column'
  ) {
    return null;
  }
  const gExpr = stmt.groupBy[0];
  if (gExpr.kind !== 'column') return null;

  const baseKey = stmt.from.name.toLowerCase();
  const rightKey = stmt.joins[0].table.name.toLowerCase();
  const baseMaster = ctx.masterRows.find(
    (r) => r.type === 'table' && r.name.toLowerCase() === baseKey,
  );
  const rightMaster = ctx.masterRows.find(
    (r) => r.type === 'table' && r.name.toLowerCase() === rightKey,
  );
  if (
    !baseMaster ||
    baseMaster.rootpage <= 0 ||
    !rightMaster ||
    rightMaster.rootpage <= 0
  )
    return null;

  const baseCount = ctx.getCachedRowCount(baseMaster.name, baseMaster.rootpage);
  if (baseCount > 10000) return null;

  const baseCols = ctx.getSourceColumnNames(baseMaster.name);
  const rightCols = ctx.getSourceColumnNames(rightMaster.name);
  const baseColMap = new Map<string, number>();
  baseCols.forEach((c, i) => {
    baseColMap.set(c.toLowerCase(), i);
  });
  const rightColMap = new Map<string, number>();
  rightCols.forEach((c, i) => {
    rightColMap.set(c.toLowerCase(), i);
  });

  const sources: CompiledSource[] = [
    {
      alias: (stmt.from.alias ?? stmt.from.name).toLowerCase(),
      tableName: baseMaster.name,
      columns: baseCols,
      colMap: baseColMap,
    },
    {
      alias: (
        stmt.joins[0].table.alias ?? stmt.joins[0].table.name
      ).toLowerCase(),
      tableName: rightMaster.name,
      columns: rightCols,
      colMap: rightColMap,
    },
  ];

  const lRef = resolveColumnRef(on.left.table, on.left.name, sources);
  const rRef = resolveColumnRef(on.right.table, on.right.name, sources);
  const gRef = resolveColumnRef(gExpr.table, gExpr.name, sources);
  if (
    lRef?.kind !== 'source' ||
    !rRef ||
    rRef.kind !== 'source' ||
    !gRef ||
    gRef.kind !== 'source'
  ) {
    return null;
  }

  let baseJoinCol = -1;
  let rightJoinCol = -1;
  if (lRef.srcIdx === 0 && rRef.srcIdx === 1) {
    baseJoinCol = lRef.colIdx;
    rightJoinCol = rRef.colIdx;
  } else if (lRef.srcIdx === 1 && rRef.srcIdx === 0) {
    baseJoinCol = rRef.colIdx;
    rightJoinCol = lRef.colIdx;
  } else {
    return null;
  }

  if (gRef.srcIdx !== 0 || gRef.colIdx !== baseJoinCol) return null;

  // Verify right table has an index (or rowid PK) on rightJoinCol so Index Nested-Loop Join fires
  const rightColInfos = ctx.getTableColumns(rightMaster.name);
  const rightRowidAliasIdx = getRowidAliasIndex(rightColInfos);
  const rightHasIndex =
    rightJoinCol === rightRowidAliasIdx ||
    ctx.getIndexRootPage(rightMaster.name, rightCols[rightJoinCol]) !== null;
  if (!rightHasIndex) return null;

  const baseRows = ctx.readTableRowsForQuery(
    baseMaster.name,
    new Set([baseJoinCol]),
  );
  const distinctKeys: CellValue[] = [];
  const seenKeys = new Set<CellValue>();
  for (let i = 0; i < baseRows.length; i++) {
    const k = baseRows[i][baseJoinCol];
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      distinctKeys.push(k);
    }
  }

  const totalRows = distinctKeys.length;
  const pageKeys = distinctKeys.slice(offset, offset + limit);
  if (pageKeys.length === 0) {
    const cols = ctx.executeSelectCore(
      stmt,
      performance.now(),
      true,
      new Map([
        [
          0,
          [
            {
              colIdx: baseJoinCol,
              colName: baseCols[baseJoinCol],
              allowedKeys: new Set<CellValue>(),
            },
          ],
        ],
      ]),
    ).columns;
    return { columns: cols, rows: [], rowIndices: [], totalRows };
  }

  const allowedKeys = new Set<CellValue>(pageKeys);
  const externalKeyFilters = new Map<number, ExternalKeyFilter[]>([
    [0, [{ colIdx: baseJoinCol, colName: baseCols[baseJoinCol], allowedKeys }]],
    [
      1,
      [{ colIdx: rightJoinCol, colName: rightCols[rightJoinCol], allowedKeys }],
    ],
  ]);
  const res = ctx.executeSelectCore(
    stmt,
    performance.now(),
    true,
    externalKeyFilters,
  );
  const rowIndices = new Array<number>(res.values.length);
  for (let i = 0; i < res.values.length; i++) rowIndices[i] = offset + i;
  return {
    columns: res.columns,
    rows: res.values,
    rowIndices,
    totalRows,
  };
}

/**
 * Fast paginated read for uncached tables (B-Tree page slicing) and views (streaming
 * star-join pagination or lazy projection of only the requested [offset, offset + limit) slice).
 */
export function readTablePageFast(
  ctx: EngineContext,
  name: string,
  offset: number,
  limit: number,
  needTotalRows = true,
): FastPageResult | null {
  const key = name.toLowerCase();
  const master = ctx.masterRows.find(
    (r) =>
      (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key,
  );
  if (!master) return null;

  if (master.type === 'view') {
    const cachedView = ctx.viewCache.get(key);
    if (cachedView) {
      const rows = cachedView.rows.slice(offset, offset + limit);
      const rowIndices = new Array<number>(rows.length);
      for (let i = 0; i < rows.length; i++) rowIndices[i] = offset + i;
      return {
        columns: cachedView.columns,
        rows,
        rowIndices,
        totalRows: cachedView.rows.length,
      };
    }
    if (!master.sql) return null;

    const streamPlan = getOrBuildStreamingJoinViewPlan(
      ctx,
      master.name,
      master.sql,
    );
    if (streamPlan) {
      const countTotal = needTotalRows && streamPlan.totalRows === null;
      const { rows: factRows, totalMatched } = scanTableRowsPaginatedJoin(
        ctx.rawBytes,
        ctx.header,
        streamPlan.factRootPage,
        streamPlan.factColCount,
        streamPlan.factRowidAliasIdx,
        streamPlan.factKeyCol0,
        streamPlan.uniqueLeft,
        streamPlan.postDim ? streamPlan.postDim.factKeyCol : -1,
        streamPlan.postDim ? streamPlan.postDim.uniqueRight : undefined,
        offset,
        limit,
        countTotal,
        streamPlan.factColMask,
        streamPlan.factMaxNeededCol,
      );
      if (countTotal) {
        streamPlan.totalRows = totalMatched;
      }
      const numCols = streamPlan.itemFns.length;
      const rows = new Array<CellValue[]>(factRows.length);
      const rowIndices = new Array<number>(factRows.length);
      const postDim = streamPlan.postDim;
      for (let i = 0; i < factRows.length; i++) {
        const fr = factRows[i];
        const lt = streamPlan.uniqueLeft.get(fr[streamPlan.factKeyCol0]);
        if (!lt) throw new Error('Missing left tuple for streaming join view');
        const t = lt.slice();
        t[streamPlan.factSrcIdx] = fr;
        if (postDim) {
          t[postDim.srcIdx] =
            postDim.uniqueRight.get(fr[postDim.factKeyCol]) ?? null;
        }
        const vals = new Array<CellValue>(numCols);
        for (let c = 0; c < numCols; c++) {
          vals[c] = streamPlan.itemFns[c](t, vals);
        }
        rows[i] = vals;
        rowIndices[i] = offset + i;
      }
      return {
        columns: streamPlan.columns,
        rows,
        rowIndices,
        totalRows: streamPlan.totalRows ?? totalMatched,
      };
    }

    const plan = getOrBuildLazyViewPlan(ctx, master.name, master.sql);
    if (!plan) {
      if (!needTotalRows && limit <= 25) {
        return tryReadGroupedLeftJoinViewPage(ctx, master.sql, offset, limit);
      }
      return null;
    }
    const totalRows = plan.tuples.length;
    const startIdx = Math.min(Math.max(0, offset), totalRows);
    const endIdx = Math.min(startIdx + limit, totalRows);
    const count = Math.max(0, endIdx - startIdx);
    const numCols = plan.itemFns.length;
    const rows = new Array<CellValue[]>(count);
    const rowIndices = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const t = plan.tuples[startIdx + i];
      const vals = new Array<CellValue>(numCols);
      for (let c = 0; c < numCols; c++) {
        vals[c] = plan.itemFns[c](t, vals);
      }
      rows[i] = vals;
      rowIndices[i] = startIdx + i;
    }
    return { columns: plan.columns, rows, rowIndices, totalRows };
  }

  if (ctx.tableCache.has(key)) return null;
  if (master.rootpage <= 0) return null;

  const colInfos = ctx.getTableColumns(master.name);
  const rowidAliasIdx = getRowidAliasIndex(colInfos);
  const { rows: btreeRows, totalRows } = readTableBTreeSlice(
    ctx.rawBytes,
    ctx.header,
    master.rootpage,
    offset,
    limit,
    needTotalRows,
  );

  const colNames =
    colInfos.length > 0
      ? colInfos.map((c) => c.name)
      : (btreeRows[0]?.values.map((_, i) => `col_${i + 1}`) ?? []);

  const rows: CellValue[][] = btreeRows.map((r) => {
    const vals = colNames.map((_, i) =>
      i < r.values.length ? r.values[i] : null,
    );
    if (rowidAliasIdx >= 0 && vals[rowidAliasIdx] === null) {
      vals[rowidAliasIdx] = r.rowid;
    }
    return vals;
  });

  const rowIndices = rows.map((_, i) => offset + i);
  return { columns: colNames, rows, rowIndices, totalRows };
}

export function searchTablePageFast(
  ctx: EngineContext,
  name: string,
  searchTerm: string,
  offset: number,
  limit: number,
): FastPageResult | null {
  const key = name.toLowerCase();
  const queryLower = searchTerm.toLowerCase();
  const canMatchNumber = /^[0-9.+\-e]+$/.test(queryLower);

  const master = ctx.masterRows.find(
    (r) =>
      (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key,
  );
  if (!master) return null;

  if (master.type === 'view') {
    if (ctx.viewCache.has(key)) return null;
    if (!master.sql) return null;
    const plan = getOrBuildStreamingJoinViewPlan(ctx, master.name, master.sql);
    if (!plan) return null;

    const cellMatches = (val: CellValue): boolean => {
      if (val === null) return false;
      if (typeof val === 'number')
        return canMatchNumber && String(val).includes(queryLower);
      if (typeof val === 'string')
        return val.toLowerCase().includes(queryLower);
      return false;
    };

    const tmpRow: CellValue[] = [];

    const matchedLeftKeys = new Set<CellValue>();
    const leftFns = plan.leftOnlyItemFns;
    if (leftFns.length > 0) {
      const leftLen = leftFns.length;
      for (const [k, leftTuple] of plan.uniqueLeft) {
        for (let f = 0; f < leftLen; f++) {
          if (cellMatches(leftFns[f](leftTuple, tmpRow))) {
            matchedLeftKeys.add(k);
            break;
          }
        }
      }
    }

    const matchedPostDimKeys = new Set<CellValue>();
    const postDim = plan.postDim;
    const postFns = plan.postDimOnlyItemFns;
    if (postDim && postFns.length > 0) {
      const postTuple: RowTuple = new Array(plan.totalSources).fill(null);
      const postLen = postFns.length;
      for (const [k, postRow] of postDim.uniqueRight) {
        postTuple[postDim.srcIdx] = postRow;
        for (let f = 0; f < postLen; f++) {
          if (cellMatches(postFns[f](postTuple, tmpRow))) {
            matchedPostDimKeys.add(k);
            break;
          }
        }
      }
    }

    const pageRows: CellValue[][] = [];
    const pageRowIndices: number[] = [];
    const endOffset = offset + limit;
    const numCols = plan.itemFns.length;
    const curTuple: RowTuple = new Array(plan.totalSources).fill(null);
    const factDirectCols = plan.factDirectCols;
    const factDirectLen = factDirectCols.length;
    const factNumericFns = plan.factNumericFns;
    const factNumericLen = factNumericFns.length;
    const factOtherFns = plan.factOtherFns;
    const factOtherLen = factOtherFns.length;
    const needEvalFactFns =
      factOtherLen > 0 || (canMatchNumber && factNumericLen > 0);
    const factKeyCol0 = plan.factKeyCol0;
    const factSrcIdx = plan.factSrcIdx;
    const uniqueLeft = plan.uniqueLeft;

    let viewRowIdx = 0;
    let totalMatched = 0;

    scanTableRowsDirect(
      ctx.rawBytes,
      ctx.header,
      plan.factRootPage,
      plan.factColCount,
      plan.factRowidAliasIdx,
      (factRow) => {
        const k0 = factRow[factKeyCol0];
        const leftTuple = uniqueLeft.get(k0);
        if (!leftTuple) return;

        let postRow: CellValue[] | undefined;
        let k1: CellValue = null;
        if (postDim) {
          k1 = factRow[postDim.factKeyCol];
          postRow = postDim.uniqueRight.get(k1);
          if (!postRow) return;
        }

        const curRowIdx = viewRowIdx++;
        let matched =
          matchedLeftKeys.has(k0) ||
          (postDim !== undefined && matchedPostDimKeys.has(k1));

        if (!matched) {
          for (let i = 0; i < factDirectLen; i++) {
            const cell = factRow[factDirectCols[i]];
            if (cell === null) continue;
            if (typeof cell === 'number') {
              if (canMatchNumber && String(cell).includes(queryLower)) {
                matched = true;
                break;
              }
            } else if (typeof cell === 'string') {
              if (cell.toLowerCase().includes(queryLower)) {
                matched = true;
                break;
              }
            }
          }
        }

        let tupleReady = false;
        if (!matched && needEvalFactFns) {
          for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
          curTuple[factSrcIdx] = factRow;
          if (postDim && postRow) curTuple[postDim.srcIdx] = postRow;
          tupleReady = true;

          for (let f = 0; f < factOtherLen; f++) {
            if (cellMatches(factOtherFns[f](curTuple, tmpRow))) {
              matched = true;
              break;
            }
          }
          if (!matched && canMatchNumber) {
            for (let f = 0; f < factNumericLen; f++) {
              if (cellMatches(factNumericFns[f](curTuple, tmpRow))) {
                matched = true;
                break;
              }
            }
          }
        }

        if (matched) {
          const mIdx = totalMatched++;
          if (mIdx >= offset && mIdx < endOffset) {
            if (!tupleReady) {
              for (let s = 0; s < leftTuple.length; s++)
                curTuple[s] = leftTuple[s];
              curTuple[factSrcIdx] = factRow;
              if (postDim && postRow) curTuple[postDim.srcIdx] = postRow;
            }
            const vals = new Array<CellValue>(numCols);
            for (let c = 0; c < numCols; c++) {
              vals[c] = plan.itemFns[c](curTuple, vals);
            }
            pageRows.push(vals);
            pageRowIndices.push(curRowIdx);
          }
        }
      },
      plan.factColMask,
      plan.factMaxNeededCol,
    );

    return {
      columns: plan.columns,
      rows: pageRows,
      rowIndices: pageRowIndices,
      totalRows: totalMatched,
    };
  }

  if (ctx.tableCache.has(key)) return null;
  if (master.rootpage <= 0) return null;

  const colInfos = ctx.getTableColumns(master.name);
  if (colInfos.length === 0) return null;
  const rowidAliasIdx = getRowidAliasIndex(colInfos);
  const { rows, rowIndices, totalRows } = searchTableRowsPageDirect(
    ctx.rawBytes,
    ctx.header,
    master.rootpage,
    colInfos.length,
    rowidAliasIdx,
    queryLower,
    offset,
    limit,
  );
  return {
    columns: colInfos.map((c) => c.name),
    rows,
    rowIndices,
    totalRows,
  };
}

export function sortTablePageFast(
  ctx: EngineContext,
  name: string,
  sortColumn: string,
  sortDirection: 'ASC' | 'DESC',
  offset: number,
  limit: number,
  searchTerm?: string,
  allowIndexOrder = false,
): FastPageResult | null {
  const key = name.toLowerCase();
  const sortColLower = sortColumn.toLowerCase();
  const desc = sortDirection === 'DESC';
  const queryLower = searchTerm ? searchTerm.toLowerCase() : '';
  const hasSearch = queryLower !== '';
  const canMatchNumber = hasSearch ? /^[0-9.+\-e]+$/.test(queryLower) : false;

  const master = ctx.masterRows.find(
    (r) =>
      (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key,
  );
  if (!master) return null;

  if (master.type === 'view') {
    if (ctx.viewCache.has(key) || !master.sql) return null;
    const plan = getOrBuildStreamingJoinViewPlan(ctx, master.name, master.sql);
    if (!plan) return null;

    const sortColIdx = plan.columns.findIndex(
      (c) => c.toLowerCase() === sortColLower,
    );
    if (sortColIdx === -1) return null;

    const k = offset + limit;
    if (k <= 0 && !hasSearch) {
      return {
        columns: plan.columns,
        rows: [],
        rowIndices: [],
        totalRows: plan.totalRows ?? 0,
      };
    }

    const sortKind = plan.itemKinds[sortColIdx];
    const sortFn = plan.itemFns[sortColIdx];
    const sortFactCol = plan.itemFactCols[sortColIdx];
    const tmpRow: CellValue[] = [];

    const cellMatches = (val: CellValue): boolean => {
      if (val === null) return false;
      if (typeof val === 'number')
        return canMatchNumber && String(val).includes(queryLower);
      if (typeof val === 'string')
        return val.toLowerCase().includes(queryLower);
      return false;
    };

    let matchedLeftKeys: Set<CellValue> | null = null;
    let matchedPostDimKeys: Set<CellValue> | null = null;
    if (hasSearch) {
      matchedLeftKeys = new Set<CellValue>();
      const leftFns = plan.leftOnlyItemFns;
      if (leftFns.length > 0) {
        const leftLen = leftFns.length;
        for (const [lk, leftTuple] of plan.uniqueLeft) {
          for (let f = 0; f < leftLen; f++) {
            if (cellMatches(leftFns[f](leftTuple, tmpRow))) {
              matchedLeftKeys.add(lk);
              break;
            }
          }
        }
      }
      matchedPostDimKeys = new Set<CellValue>();
      const postFns = plan.postDimOnlyItemFns;
      if (plan.postDim && postFns.length > 0) {
        const postTuple: RowTuple = new Array(plan.totalSources).fill(null);
        const postLen = postFns.length;
        for (const [pk, postRow] of plan.postDim.uniqueRight) {
          postTuple[plan.postDim.srcIdx] = postRow;
          for (let f = 0; f < postLen; f++) {
            if (cellMatches(postFns[f](postTuple, tmpRow))) {
              matchedPostDimKeys.add(pk);
              break;
            }
          }
        }
      }
    }

    let leftSortMap: Map<CellValue, CellValue> | null = null;
    if (sortKind === 'left') {
      leftSortMap = new Map<CellValue, CellValue>();
      for (const [lk, leftTuple] of plan.uniqueLeft) {
        leftSortMap.set(lk, sortFn(leftTuple, tmpRow));
      }
    }

    let postSortMap: Map<CellValue, CellValue> | null = null;
    if (sortKind === 'post' && plan.postDim) {
      postSortMap = new Map<CellValue, CellValue>();
      const postTuple: RowTuple = new Array(plan.totalSources).fill(null);
      for (const [pk, postRow] of plan.postDim.uniqueRight) {
        postTuple[plan.postDim.srcIdx] = postRow;
        postSortMap.set(pk, sortFn(postTuple, tmpRow));
      }
    }

    const heap = new TopKRowidHeap(k, desc);
    let viewRowIdx = 0;
    let totalRows = 0;

    const curTuple: RowTuple = new Array(plan.totalSources).fill(null);
    const uniqueLeft = plan.uniqueLeft;
    const postDim = plan.postDim;
    const factKeyCol0 = plan.factKeyCol0;
    const factSrcIdx = plan.factSrcIdx;
    const factDirectCols = plan.factDirectCols;
    const factDirectLen = factDirectCols.length;
    const factNumericFns = plan.factNumericFns;
    const factNumericLen = factNumericFns.length;
    const factOtherFns = plan.factOtherFns;
    const factOtherLen = factOtherFns.length;
    const needEvalFactFns =
      factOtherLen > 0 || (canMatchNumber && factNumericLen > 0);

    let scanColMask = plan.factColMask;
    let scanMaxNeeded = plan.factMaxNeededCol;
    if (
      !hasSearch &&
      (sortKind === 'left' || sortKind === 'post' || sortKind === 'factCol')
    ) {
      const m = new Uint8Array(plan.factColCount);
      m[factKeyCol0] = 1;
      let mx = factKeyCol0;
      if (postDim) {
        m[postDim.factKeyCol] = 1;
        if (postDim.factKeyCol > mx) mx = postDim.factKeyCol;
      }
      if (sortKind === 'factCol' && sortFactCol >= 0) {
        m[sortFactCol] = 1;
        if (sortFactCol > mx) mx = sortFactCol;
      }
      scanColMask = m;
      scanMaxNeeded = mx;
    }

    scanTableRowsDirect(
      ctx.rawBytes,
      ctx.header,
      plan.factRootPage,
      plan.factColCount,
      plan.factRowidAliasIdx,
      (factRow, rowid) => {
        const k0 = factRow[factKeyCol0];
        const leftTuple = uniqueLeft.get(k0);
        if (!leftTuple) return;
        let postRow: CellValue[] | undefined;
        let k1: CellValue = null;
        if (postDim) {
          k1 = factRow[postDim.factKeyCol];
          postRow = postDim.uniqueRight.get(k1);
          if (!postRow) return;
        }

        const rIdx = viewRowIdx++;
        let tupleReady = false;

        if (hasSearch && matchedLeftKeys && matchedPostDimKeys) {
          let matched =
            matchedLeftKeys.has(k0) ||
            (postDim !== undefined && matchedPostDimKeys.has(k1));
          if (!matched) {
            for (let i = 0; i < factDirectLen; i++) {
              const cell = factRow[factDirectCols[i]];
              if (cell === null) continue;
              if (typeof cell === 'number') {
                if (canMatchNumber && String(cell).includes(queryLower)) {
                  matched = true;
                  break;
                }
              } else if (typeof cell === 'string') {
                if (cell.toLowerCase().includes(queryLower)) {
                  matched = true;
                  break;
                }
              }
            }
          }
          if (!matched && needEvalFactFns) {
            for (let s = 0; s < leftTuple.length; s++)
              curTuple[s] = leftTuple[s];
            curTuple[factSrcIdx] = factRow;
            if (postDim && postRow) curTuple[postDim.srcIdx] = postRow;
            tupleReady = true;
            for (let f = 0; f < factOtherLen; f++) {
              if (cellMatches(factOtherFns[f](curTuple, tmpRow))) {
                matched = true;
                break;
              }
            }
            if (!matched && canMatchNumber) {
              for (let f = 0; f < factNumericLen; f++) {
                if (cellMatches(factNumericFns[f](curTuple, tmpRow))) {
                  matched = true;
                  break;
                }
              }
            }
          }
          if (!matched) return;
        }

        totalRows++;
        if (k <= 0) return;

        let val: CellValue;
        if (leftSortMap !== null) {
          val = leftSortMap.get(k0) ?? null;
        } else if (postSortMap !== null) {
          val = postSortMap.get(k1) ?? null;
        } else if (sortKind === 'factCol') {
          val = factRow[sortFactCol];
        } else {
          if (!tupleReady) {
            for (let s = 0; s < leftTuple.length; s++)
              curTuple[s] = leftTuple[s];
            curTuple[factSrcIdx] = factRow;
            if (postDim && postRow) curTuple[postDim.srcIdx] = postRow;
          }
          val = sortFn(curTuple, tmpRow);
        }

        heap.push(val, rowid, rIdx);
      },
      scanColMask,
      scanMaxNeeded,
    );

    if (!hasSearch) {
      plan.totalRows = totalRows;
    }

    const order = heap.sortedSlots();
    const end = Math.min(offset + limit, heap.size);
    const count = Math.max(0, end - offset);
    const rows = new Array<CellValue[]>(count);
    const rowIndices = new Array<number>(count);
    const numCols = plan.itemFns.length;

    for (let i = 0; i < count; i++) {
      const slot = order[offset + i];
      rowIndices[i] = heap.rowIndices[slot];
      const factRow = findRowByRowid(
        ctx.rawBytes,
        ctx.header,
        plan.factRootPage,
        heap.rowids[slot],
        plan.factColCount,
        plan.factRowidAliasIdx,
        plan.factColMask,
        plan.factMaxNeededCol,
      );
      if (!factRow) {
        rows[i] = new Array<CellValue>(numCols).fill(null);
        continue;
      }
      const leftTuple = uniqueLeft.get(factRow[factKeyCol0]);
      if (!leftTuple) {
        rows[i] = new Array<CellValue>(numCols).fill(null);
        continue;
      }
      for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
      curTuple[factSrcIdx] = factRow;
      if (postDim)
        curTuple[postDim.srcIdx] =
          postDim.uniqueRight.get(factRow[postDim.factKeyCol]) ?? null;

      const vals = new Array<CellValue>(numCols);
      for (let c = 0; c < numCols; c++) {
        vals[c] = plan.itemFns[c](curTuple, vals);
      }
      rows[i] = vals;
    }

    return { columns: plan.columns, rows, rowIndices, totalRows };
  }

  if (ctx.tableCache.has(key)) return null;
  if (master.rootpage <= 0) return null;

  const colInfos = ctx.getTableColumns(master.name);
  if (colInfos.length === 0) return null;
  const colNames = colInfos.map((c) => c.name);
  const sortColIdx = colNames.findIndex(
    (c) => c.toLowerCase() === sortColLower,
  );
  if (sortColIdx === -1) return null;

  const rowidAliasIdx = getRowidAliasIndex(colInfos);

  if (!hasSearch && sortColIdx === rowidAliasIdx) {
    const totalRows = ctx.getCachedRowCount(master.name, master.rootpage);
    if (!desc) {
      const { rows: btreeRows } = readTableBTreeSlice(
        ctx.rawBytes,
        ctx.header,
        master.rootpage,
        offset,
        limit,
      );
      const rows = btreeRows.map((r) => {
        const vals = colNames.map((_, i) =>
          i < r.values.length ? r.values[i] : null,
        );
        if (rowidAliasIdx >= 0 && vals[rowidAliasIdx] === null)
          vals[rowidAliasIdx] = r.rowid;
        return vals;
      });
      const rowIndices = rows.map((_, i) => offset + i);
      return { columns: colNames, rows, rowIndices, totalRows };
    } else {
      const rows = readTableBTreeSliceReverse(
        ctx.rawBytes,
        ctx.header,
        master.rootpage,
        colInfos.length,
        rowidAliasIdx,
        offset,
        limit,
      );
      const rowIndices = rows.map((_, i) => totalRows - 1 - (offset + i));
      return { columns: colNames, rows, rowIndices, totalRows };
    }
  }

  if (!hasSearch && allowIndexOrder) {
    const idxRoot = ctx.getIndexRootPage(master.name, colNames[sortColIdx]);
    if (idxRoot !== null) {
      const rowids = readIndexBTreeSlice(
        ctx.rawBytes,
        ctx.header,
        idxRoot,
        desc,
        offset,
        limit,
      );
      if (rowids !== null) {
        const rows: CellValue[][] = [];
        const rowIndices: number[] = [];
        for (let i = 0; i < rowids.length; i++) {
          const row = findRowByRowid(
            ctx.rawBytes,
            ctx.header,
            master.rootpage,
            rowids[i],
            colInfos.length,
            rowidAliasIdx,
          );
          if (row !== null) {
            rows.push(row);
            rowIndices.push(offset + i);
          }
        }
        const totalRows = ctx.getCachedRowCount(master.name, master.rootpage);
        return { columns: colNames, rows, rowIndices, totalRows };
      }
    }
  }

  const { rows, rowIndices, totalRows } = sortTableRowsPageDirect(
    ctx.rawBytes,
    ctx.header,
    master.rootpage,
    colInfos.length,
    rowidAliasIdx,
    sortColIdx,
    desc,
    offset,
    limit,
    hasSearch ? queryLower : undefined,
  );
  return {
    columns: colNames,
    rows,
    rowIndices,
    totalRows,
  };
}
