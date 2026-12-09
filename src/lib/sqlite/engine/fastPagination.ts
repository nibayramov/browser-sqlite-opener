import type { CellValue } from '../core/types';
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
import type { RowTuple } from '../core/types';
import { getRowidAliasIndex } from '../schema/constraints';
import type { EngineContext } from './types';
import { getOrBuildLazyViewPlan, getOrBuildStreamingJoinViewPlan } from './viewPlanner';

export interface FastPageResult {
  columns: string[];
  rows: CellValue[][];
  rowIndices: number[];
  totalRows: number;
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
  needTotalRows = true
): FastPageResult | null {
  const key = name.toLowerCase();
  const master = ctx.masterRows.find(
    (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
  );
  if (!master) return null;

  if (master.type === 'view') {
    const cachedView = ctx.viewCache.get(key);
    if (cachedView) {
      const rows = cachedView.rows.slice(offset, offset + limit);
      const rowIndices = new Array<number>(rows.length);
      for (let i = 0; i < rows.length; i++) rowIndices[i] = offset + i;
      return { columns: cachedView.columns, rows, rowIndices, totalRows: cachedView.rows.length };
    }
    if (!master.sql) return null;

    const streamPlan = getOrBuildStreamingJoinViewPlan(ctx, master.name, master.sql);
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
        streamPlan.factMaxNeededCol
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
        const lt = streamPlan.uniqueLeft.get(fr[streamPlan.factKeyCol0])!;
        const t = lt.slice();
        t[streamPlan.factSrcIdx] = fr;
        if (postDim) {
          t[postDim.srcIdx] = postDim.uniqueRight.get(fr[postDim.factKeyCol])!;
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
    if (!plan) return null;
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
    needTotalRows
  );

  const colNames =
    colInfos.length > 0
      ? colInfos.map((c) => c.name)
      : btreeRows[0]?.values.map((_, i) => `col_${i + 1}`) ?? [];

  const rows: CellValue[][] = btreeRows.map((r) => {
    const vals = colNames.map((_, i) => (i < r.values.length ? r.values[i] : null));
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
  limit: number
): FastPageResult | null {
  const key = name.toLowerCase();
  const queryLower = searchTerm.toLowerCase();
  const canMatchNumber = /^[0-9.+\-e]+$/.test(queryLower);

  const master = ctx.masterRows.find(
    (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
  );
  if (!master) return null;

  if (master.type === 'view') {
    if (ctx.viewCache.has(key)) return null;
    if (!master.sql) return null;
    const plan = getOrBuildStreamingJoinViewPlan(ctx, master.name, master.sql);
    if (!plan) return null;

    const cellMatches = (val: CellValue): boolean => {
      if (val === null) return false;
      if (typeof val === 'number') return canMatchNumber && String(val).includes(queryLower);
      if (typeof val === 'string') return val.toLowerCase().includes(queryLower);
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
    const needEvalFactFns = factOtherLen > 0 || (canMatchNumber && factNumericLen > 0);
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
          matchedLeftKeys.has(k0) || (postDim !== undefined && matchedPostDimKeys.has(k1));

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
          if (postDim) curTuple[postDim.srcIdx] = postRow!;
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
              for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
              curTuple[factSrcIdx] = factRow;
              if (postDim) curTuple[postDim.srcIdx] = postRow!;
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
      plan.factMaxNeededCol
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
    limit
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
  allowIndexOrder = false
): FastPageResult | null {
  const key = name.toLowerCase();
  const sortColLower = sortColumn.toLowerCase();
  const desc = sortDirection === 'DESC';
  const hasSearch = searchTerm !== undefined && searchTerm !== '';
  const queryLower = hasSearch ? searchTerm!.toLowerCase() : '';
  const canMatchNumber = hasSearch ? /^[0-9.+\-e]+$/.test(queryLower) : false;

  const master = ctx.masterRows.find(
    (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
  );
  if (!master) return null;

  if (master.type === 'view') {
    if (ctx.viewCache.has(key) || !master.sql) return null;
    const plan = getOrBuildStreamingJoinViewPlan(ctx, master.name, master.sql);
    if (!plan) return null;

    const sortColIdx = plan.columns.findIndex((c) => c.toLowerCase() === sortColLower);
    if (sortColIdx === -1) return null;

    const k = offset + limit;
    if (k <= 0 && !hasSearch) {
      return { columns: plan.columns, rows: [], rowIndices: [], totalRows: plan.totalRows ?? 0 };
    }

    const sortKind = plan.itemKinds[sortColIdx];
    const sortFn = plan.itemFns[sortColIdx];
    const sortFactCol = plan.itemFactCols[sortColIdx];
    const tmpRow: CellValue[] = [];

    const cellMatches = (val: CellValue): boolean => {
      if (val === null) return false;
      if (typeof val === 'number') return canMatchNumber && String(val).includes(queryLower);
      if (typeof val === 'string') return val.toLowerCase().includes(queryLower);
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
    const needEvalFactFns = factOtherLen > 0 || (canMatchNumber && factNumericLen > 0);

    let scanColMask = plan.factColMask;
    let scanMaxNeeded = plan.factMaxNeededCol;
    if (!hasSearch && (sortKind === 'left' || sortKind === 'post' || sortKind === 'factCol')) {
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

        if (hasSearch) {
          let matched =
            matchedLeftKeys!.has(k0) || (postDim !== undefined && matchedPostDimKeys!.has(k1));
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
            for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
            curTuple[factSrcIdx] = factRow;
            if (postDim) curTuple[postDim.srcIdx] = postRow!;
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
            for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
            curTuple[factSrcIdx] = factRow;
            if (postDim) curTuple[postDim.srcIdx] = postRow!;
          }
          val = sortFn(curTuple, tmpRow);
        }

        heap.push(val, rowid, rIdx);
      },
      scanColMask,
      scanMaxNeeded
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
        plan.factMaxNeededCol
      );
      if (!factRow) {
        rows[i] = new Array<CellValue>(numCols).fill(null);
        continue;
      }
      const leftTuple = uniqueLeft.get(factRow[factKeyCol0])!;
      for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
      curTuple[factSrcIdx] = factRow;
      if (postDim) curTuple[postDim.srcIdx] = postDim.uniqueRight.get(factRow[postDim.factKeyCol])!;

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
  const sortColIdx = colNames.findIndex((c) => c.toLowerCase() === sortColLower);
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
        limit
      );
      const rows = btreeRows.map((r) => {
        const vals = colNames.map((_, i) => (i < r.values.length ? r.values[i] : null));
        if (rowidAliasIdx >= 0 && vals[rowidAliasIdx] === null) vals[rowidAliasIdx] = r.rowid;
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
        limit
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
        limit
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
            rowidAliasIdx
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
    hasSearch ? queryLower : undefined
  );
  return {
    columns: colNames,
    rows,
    rowIndices,
    totalRows,
  };
}
