import { findRowidsByIndexKey } from '../binary/indexBTree';
import { findRowsByRowids } from '../binary/tableBTree';
import { scanTableRowsDirect } from '../binary/tableScanner';
import type {
  CellValue,
  CompiledSource,
  RowScope,
  RowTuple,
} from '../core/types';
import { isTruthy } from '../core/values';
import { compileTupleExpr } from '../eval/compiler';
import {
  collectExprSources,
  resolveColumnRef,
  type SubqueryExecutor,
} from '../eval/expressions';
import { getRowidAliasIndex } from '../schema/constraints';
import type { Expr, JoinClause } from '../sql/ast';
import type { EngineContext, ExternalKeyFilter } from './types';

export interface LoadedSourceRows {
  rows: CellValue[][];
  inlineFilters?: ExternalKeyFilter[];
}

export interface JoinExecutionParams {
  ctx: EngineContext;
  joins: JoinClause[];
  joinOnExprs: (Expr | undefined)[];
  sources: CompiledSource[];
  tableRefs: { name: string; alias: string; isInner: boolean }[];
  prefilteredRows: Map<number, CellValue[][]>;
  sourceKeyFilters: Map<number, ExternalKeyFilter[]>;
  neededColsBySource: Map<number, Set<number>>;
  loadSourceRows: (srcIdx: number) => LoadedSourceRows;
  initialTuples: RowTuple[];
  execSubquery: SubqueryExecutor;
  outerScope?: RowScope;
  allowStreamFinal?: boolean;
}

export interface JoinExecutionResult {
  tuples: RowTuple[];
  streamTuples?: (onTuple: (tuple: RowTuple) => void) => void;
}

/**
 * Orders joins within contiguous INNER JOIN runs so tiny tables whose ON only
 * depends on already-joined sources execute before large fact tables.
 */
function orderInnerJoins(
  ctx: EngineContext,
  joins: JoinClause[],
  joinOnExprs: (Expr | undefined)[],
  sources: CompiledSource[],
  tableRefs: { name: string; alias: string; isInner: boolean }[],
  prefilteredRows: Map<number, CellValue[][]>,
): number[] {
  const estimateTableSize = (srcIdx: number): number => {
    const pre = prefilteredRows.get(srcIdx);
    if (pre) return pre.length;
    const name = tableRefs[srcIdx].name;
    const key = name.toLowerCase();
    const cached = ctx.tableCache.get(key);
    if (cached) return cached.rows.length;
    const master = ctx.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === key,
    );
    if (master && master.rootpage > 0) {
      return ctx.getCachedRowCount(master.name, master.rootpage);
    }
    return 1_000_000;
  };

  const joinOrder: number[] = [];
  const joinedSet = new Set<number>([0]);
  let runStart = 0;
  while (runStart < joins.length) {
    if (joins[runStart].type !== 'INNER') {
      joinOrder.push(runStart);
      joinedSet.add(runStart + 1);
      runStart++;
      continue;
    }
    let runEnd = runStart;
    while (runEnd < joins.length && joins[runEnd].type === 'INNER') runEnd++;
    if (runEnd - runStart === 1) {
      joinOrder.push(runStart);
      joinedSet.add(runStart + 1);
    } else {
      const remaining: number[] = [];
      for (let k = runStart; k < runEnd; k++) remaining.push(k);
      while (remaining.length > 0) {
        let bestPos = 0;
        let bestSize = Infinity;
        for (let idx = 0; idx < remaining.length; idx++) {
          const jIdx = remaining[idx];
          const rSrc = jIdx + 1;
          const onExpr = joinOnExprs[jIdx];
          let ready = true;
          if (onExpr) {
            const refs = collectExprSources(onExpr, sources);
            for (const s of refs) {
              if (s !== rSrc && !joinedSet.has(s)) {
                ready = false;
                break;
              }
            }
          }
          if (!ready) continue;
          const est = estimateTableSize(rSrc);
          if (est < bestSize) {
            bestSize = est;
            bestPos = idx;
          }
        }
        const chosen = remaining.splice(bestPos, 1)[0];
        joinOrder.push(chosen);
        joinedSet.add(chosen + 1);
      }
    }
    runStart = runEnd;
  }
  return joinOrder;
}

/**
 * Executes ordered joins using fused B-Tree scan-probe, index nested-loop join,
 * smaller-side / unique-right hash joins, or nested-loop fallback for non-equijoins.
 */
export function executeJoins(params: JoinExecutionParams): JoinExecutionResult {
  const {
    ctx,
    joins,
    joinOnExprs,
    sources,
    tableRefs,
    prefilteredRows,
    sourceKeyFilters,
    neededColsBySource,
    loadSourceRows,
    execSubquery,
    outerScope,
    allowStreamFinal,
  } = params;

  const totalSources = sources.length;
  let tuples = params.initialTuples;
  const joinOrder = orderInnerJoins(
    ctx,
    joins,
    joinOnExprs,
    sources,
    tableRefs,
    prefilteredRows,
  );
  const activeJoined = new Set<number>([0]);

  for (let ordIdx = 0; ordIdx < joinOrder.length; ordIdx++) {
    const j = joinOrder[ordIdx];
    if (
      tuples.length === 0 &&
      (joins[j].type === 'INNER' || joins[j].type === 'CROSS')
    )
      break;
    const join = joins[j];
    const rightSrcIdx = j + 1;

    let hashLeftSrcIdx = -1;
    let hashLeftColIdx = -1;
    let hashRightColIdx = -1;
    const effectiveOn = joinOnExprs[j];
    if (
      effectiveOn &&
      effectiveOn.kind === 'binary' &&
      effectiveOn.op === '='
    ) {
      const { left, right } = effectiveOn;
      if (left.kind === 'column' && right.kind === 'column') {
        const leftRef = resolveColumnRef(left.table, left.name, sources);
        const rightRef = resolveColumnRef(right.table, right.name, sources);
        if (leftRef?.kind === 'source' && rightRef?.kind === 'source') {
          if (
            rightRef.srcIdx === rightSrcIdx &&
            activeJoined.has(leftRef.srcIdx)
          ) {
            hashLeftSrcIdx = leftRef.srcIdx;
            hashLeftColIdx = leftRef.colIdx;
            hashRightColIdx = rightRef.colIdx;
          } else if (
            leftRef.srcIdx === rightSrcIdx &&
            activeJoined.has(rightRef.srcIdx)
          ) {
            hashLeftSrcIdx = rightRef.srcIdx;
            hashLeftColIdx = rightRef.colIdx;
            hashRightColIdx = leftRef.colIdx;
          }
        }
      }
    }
    activeJoined.add(rightSrcIdx);

    // Fused B-Tree Scan -> Hash-Join Probe (or Index Nested-Loop Join) for uncached physical right tables
    if (
      (join.type === 'INNER' || join.type === 'LEFT') &&
      hashRightColIdx !== -1 &&
      hashLeftSrcIdx !== -1 &&
      !prefilteredRows.has(rightSrcIdx)
    ) {
      const rightName = tableRefs[rightSrcIdx].name;
      const rightKey = rightName.toLowerCase();
      if (
        !ctx.tableCache.has(rightKey) &&
        !ctx.projectedTableCache.has(rightKey)
      ) {
        const rightMaster = ctx.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === rightKey,
        );
        if (
          rightMaster &&
          rightMaster.rootpage > 0 &&
          (tuples.length <= 256 ||
            tuples.length <=
              ctx.getCachedRowCount(rightMaster.name, rightMaster.rootpage))
        ) {
          const uniqueLeft = new Map<CellValue, RowTuple>();
          let multiLeft: Map<CellValue, RowTuple[]> | null = null;
          for (let i = 0; i < tuples.length; i++) {
            const lt = tuples[i];
            const lrow = lt[hashLeftSrcIdx];
            const k = lrow !== null ? lrow[hashLeftColIdx] : null;
            if (k === null) continue;
            if (multiLeft !== null) {
              const bucket = multiLeft.get(k);
              if (bucket) bucket.push(lt);
              else {
                const prev = uniqueLeft.get(k);
                if (prev !== undefined) multiLeft.set(k, [prev, lt]);
                else uniqueLeft.set(k, lt);
              }
            } else {
              const prev = uniqueLeft.get(k);
              if (prev !== undefined) {
                multiLeft = new Map<CellValue, RowTuple[]>();
                multiLeft.set(k, [prev, lt]);
              } else {
                uniqueLeft.set(k, lt);
              }
            }
          }

          const colInfos = ctx.getTableColumns(rightMaster.name);
          const colCount = colInfos.length;
          const rowidAliasIdx = getRowidAliasIndex(colInfos);
          const neededSet =
            neededColsBySource.get(rightSrcIdx) ?? new Set<number>();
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

          const srcFilters = sourceKeyFilters.get(rightSrcIdx);
          const useSrcFilter =
            srcFilters !== undefined && srcFilters.length > 0;
          const primaryFCol = useSrcFilter ? srcFilters[0].colIdx : -1;
          const primaryFSet: { has(v: CellValue): boolean } | undefined =
            useSrcFilter ? srcFilters[0].allowedKeys : undefined;
          const extraFilters =
            useSrcFilter && srcFilters.length > 1
              ? srcFilters.slice(1)
              : undefined;
          const allocateFresh = !useSrcFilter;

          // Index Nested-Loop Join when left side has <= 256 distinct keys
          let indexJoinedTuples: RowTuple[] | null = null;
          if (uniqueLeft.size > 0 && uniqueLeft.size <= 256) {
            const isPkJoin = hashRightColIdx === rowidAliasIdx;
            const rightColName = sources[rightSrcIdx].columns[hashRightColIdx];
            const idxRoot =
              !isPkJoin && rightColName
                ? ctx.getIndexRootPage(rightMaster.name, rightColName)
                : null;

            if (isPkJoin || idxRoot !== null) {
              let matchedRightRows: CellValue[][] = [];
              let abortedIdx = false;

              if (isPkJoin) {
                const pkIds: number[] = [];
                for (const k of uniqueLeft.keys()) {
                  if (
                    typeof k !== 'number' ||
                    k < 0 ||
                    !Number.isSafeInteger(k)
                  ) {
                    abortedIdx = true;
                    break;
                  }
                  pkIds.push(k);
                }
                if (!abortedIdx && pkIds.length > 0) {
                  pkIds.sort((a, b) => a - b);
                  matchedRightRows = findRowsByRowids(
                    ctx.rawBytes,
                    ctx.header,
                    rightMaster.rootpage,
                    pkIds,
                    colCount,
                    rowidAliasIdx,
                    colMask,
                    maxNeededCol,
                  );
                }
              } else if (idxRoot !== null) {
                const rowidSet = new Set<number>();
                for (const k of uniqueLeft.keys()) {
                  const ids = findRowidsByIndexKey(
                    ctx.rawBytes,
                    ctx.header,
                    idxRoot,
                    k,
                    10000,
                  );
                  if (ids === null) {
                    abortedIdx = true;
                    break;
                  }
                  for (let idx = 0; idx < ids.length; idx++) {
                    rowidSet.add(ids[idx]);
                  }
                  if (rowidSet.size > 10000) {
                    abortedIdx = true;
                    break;
                  }
                }
                if (!abortedIdx && rowidSet.size > 0) {
                  const sortedIds = Array.from(rowidSet).sort((a, b) => a - b);
                  matchedRightRows = findRowsByRowids(
                    ctx.rawBytes,
                    ctx.header,
                    rightMaster.rootpage,
                    sortedIds,
                    colCount,
                    rowidAliasIdx,
                    colMask,
                    maxNeededCol,
                  );
                }
              }

              if (!abortedIdx) {
                indexJoinedTuples = [];
                if (join.type === 'LEFT') {
                  const rightByKey = new Map<CellValue, CellValue[][]>();
                  for (let ri = 0; ri < matchedRightRows.length; ri++) {
                    const r = matchedRightRows[ri];
                    if (primaryFSet && !primaryFSet.has(r[primaryFCol]))
                      continue;
                    if (extraFilters) {
                      let ok = true;
                      for (let f = 0; f < extraFilters.length; f++) {
                        if (
                          !extraFilters[f].allowedKeys.has(
                            r[extraFilters[f].colIdx],
                          )
                        ) {
                          ok = false;
                          break;
                        }
                      }
                      if (!ok) continue;
                    }
                    const k = r[hashRightColIdx];
                    if (k === null) continue;
                    let bucket = rightByKey.get(k);
                    if (!bucket) {
                      bucket = [];
                      rightByKey.set(k, bucket);
                    }
                    bucket.push(r);
                  }
                  for (let i = 0; i < tuples.length; i++) {
                    const lt = tuples[i];
                    const lrow = lt[hashLeftSrcIdx];
                    const lk = lrow !== null ? lrow[hashLeftColIdx] : null;
                    const matches =
                      lk !== null ? rightByKey.get(lk) : undefined;
                    if (matches !== undefined && matches.length > 0) {
                      for (let m = 0; m < matches.length; m++) {
                        const combined = lt.slice();
                        combined[rightSrcIdx] = matches[m];
                        indexJoinedTuples.push(combined);
                      }
                    } else {
                      const combined = lt.slice();
                      combined[rightSrcIdx] = null;
                      indexJoinedTuples.push(combined);
                    }
                  }
                } else {
                  for (let ri = 0; ri < matchedRightRows.length; ri++) {
                    const r = matchedRightRows[ri];
                    if (primaryFSet && !primaryFSet.has(r[primaryFCol]))
                      continue;
                    if (extraFilters) {
                      let ok = true;
                      for (let f = 0; f < extraFilters.length; f++) {
                        if (
                          !extraFilters[f].allowedKeys.has(
                            r[extraFilters[f].colIdx],
                          )
                        ) {
                          ok = false;
                          break;
                        }
                      }
                      if (!ok) continue;
                    }
                    const k = r[hashRightColIdx];
                    if (k === null) continue;
                    if (multiLeft !== null) {
                      const matches = multiLeft.get(k);
                      if (matches !== undefined) {
                        for (let m = 0; m < matches.length; m++) {
                          const combined = matches[m].slice();
                          combined[rightSrcIdx] = r;
                          indexJoinedTuples.push(combined);
                        }
                        continue;
                      }
                    }
                    const lt = uniqueLeft.get(k);
                    if (lt !== undefined) {
                      const combined = lt.slice();
                      combined[rightSrcIdx] = r;
                      indexJoinedTuples.push(combined);
                    }
                  }
                }
              }
            }
          }

          if (indexJoinedTuples !== null) {
            tuples = indexJoinedTuples;
            continue;
          }

          if (allowStreamFinal && ordIdx === joinOrder.length - 1) {
            const isLeftJoin = join.type === 'LEFT';
            if (isLeftJoin) {
              const leftTuples = tuples;
              const uniqueLeftIdx = new Map<CellValue, number>();
              let multiLeftIdx: Map<CellValue, number[]> | null = null;
              for (let i = 0; i < leftTuples.length; i++) {
                const lrow = leftTuples[i][hashLeftSrcIdx];
                const k = lrow !== null ? lrow[hashLeftColIdx] : null;
                if (k === null) continue;
                if (multiLeftIdx !== null) {
                  const b = multiLeftIdx.get(k);
                  if (b) b.push(i);
                  else {
                    const prev = uniqueLeftIdx.get(k);
                    if (prev !== undefined) multiLeftIdx.set(k, [prev, i]);
                    else uniqueLeftIdx.set(k, i);
                  }
                } else {
                  const prev = uniqueLeftIdx.get(k);
                  if (prev !== undefined) {
                    multiLeftIdx = new Map<CellValue, number[]>();
                    multiLeftIdx.set(k, [prev, i]);
                  } else {
                    uniqueLeftIdx.set(k, i);
                  }
                }
              }
              const mLeftIdx = multiLeftIdx;
              const streamTuples = (onTuple: (tuple: RowTuple) => void) => {
                const matchedLeft = new Uint8Array(leftTuples.length);
                const tmpTuple = new Array<CellValue[] | null>(totalSources);
                scanTableRowsDirect(
                  ctx.rawBytes,
                  ctx.header,
                  rightMaster.rootpage,
                  colCount,
                  rowidAliasIdx,
                  (rowBuf) => {
                    if (extraFilters) {
                      for (let f = 0; f < extraFilters.length; f++) {
                        if (
                          !extraFilters[f].allowedKeys.has(
                            rowBuf[extraFilters[f].colIdx],
                          )
                        )
                          return;
                      }
                    }
                    const k = rowBuf[hashRightColIdx];
                    if (k === null) return;
                    if (mLeftIdx === null) {
                      const li = uniqueLeftIdx.get(k);
                      if (li === undefined) return;
                      matchedLeft[li] = 1;
                      const lt = leftTuples[li];
                      for (let s = 0; s < totalSources; s++)
                        tmpTuple[s] = lt[s];
                      tmpTuple[rightSrcIdx] = rowBuf;
                      onTuple(tmpTuple);
                    } else {
                      const matches = mLeftIdx.get(k);
                      if (matches !== undefined) {
                        for (let m = 0; m < matches.length; m++) {
                          const li = matches[m];
                          matchedLeft[li] = 1;
                          const lt = leftTuples[li];
                          for (let s = 0; s < totalSources; s++)
                            tmpTuple[s] = lt[s];
                          tmpTuple[rightSrcIdx] = rowBuf;
                          onTuple(tmpTuple);
                        }
                      } else {
                        const li = uniqueLeftIdx.get(k);
                        if (li !== undefined) {
                          matchedLeft[li] = 1;
                          const lt = leftTuples[li];
                          for (let s = 0; s < totalSources; s++)
                            tmpTuple[s] = lt[s];
                          tmpTuple[rightSrcIdx] = rowBuf;
                          onTuple(tmpTuple);
                        }
                      }
                    }
                  },
                  colMask,
                  maxNeededCol,
                  primaryFCol,
                  primaryFSet,
                  false,
                );
                for (let i = 0; i < leftTuples.length; i++) {
                  if (matchedLeft[i] === 0) {
                    const lt = leftTuples[i];
                    for (let s = 0; s < totalSources; s++) tmpTuple[s] = lt[s];
                    tmpTuple[rightSrcIdx] = null;
                    onTuple(tmpTuple);
                  }
                }
              };
              return { tuples: [], streamTuples };
            }
            const mLeft = multiLeft;
            const streamTuples = (onTuple: (tuple: RowTuple) => void) => {
              const tmpTuple = new Array<CellValue[] | null>(totalSources);
              scanTableRowsDirect(
                ctx.rawBytes,
                ctx.header,
                rightMaster.rootpage,
                colCount,
                rowidAliasIdx,
                (rowBuf) => {
                  if (extraFilters) {
                    for (let f = 0; f < extraFilters.length; f++) {
                      if (
                        !extraFilters[f].allowedKeys.has(
                          rowBuf[extraFilters[f].colIdx],
                        )
                      )
                        return;
                    }
                  }
                  const k = rowBuf[hashRightColIdx];
                  if (k === null) return;
                  if (mLeft === null) {
                    const lt = uniqueLeft.get(k);
                    if (lt === undefined) return;
                    for (let s = 0; s < totalSources; s++) tmpTuple[s] = lt[s];
                    tmpTuple[rightSrcIdx] = rowBuf;
                    onTuple(tmpTuple);
                  } else {
                    const matches = mLeft.get(k);
                    if (matches !== undefined) {
                      for (let m = 0; m < matches.length; m++) {
                        const lt = matches[m];
                        for (let s = 0; s < totalSources; s++)
                          tmpTuple[s] = lt[s];
                        tmpTuple[rightSrcIdx] = rowBuf;
                        onTuple(tmpTuple);
                      }
                    } else {
                      const lt = uniqueLeft.get(k);
                      if (lt !== undefined) {
                        for (let s = 0; s < totalSources; s++)
                          tmpTuple[s] = lt[s];
                        tmpTuple[rightSrcIdx] = rowBuf;
                        onTuple(tmpTuple);
                      }
                    }
                  }
                },
                colMask,
                maxNeededCol,
                primaryFCol,
                primaryFSet,
                false,
              );
            };
            return { tuples: [], streamTuples };
          }

          if (join.type === 'INNER') {
            const estRight = ctx.getCachedRowCount(
              rightMaster.name,
              rightMaster.rootpage,
            );
            let streamedTuples: RowTuple[];
            if (multiLeft === null) {
              streamedTuples = allocateFresh
                ? new Array<RowTuple>(estRight)
                : [];
              let writeIdx = 0;
              scanTableRowsDirect(
                ctx.rawBytes,
                ctx.header,
                rightMaster.rootpage,
                colCount,
                rowidAliasIdx,
                (rowBuf) => {
                  if (extraFilters) {
                    for (let f = 0; f < extraFilters.length; f++) {
                      if (
                        !extraFilters[f].allowedKeys.has(
                          rowBuf[extraFilters[f].colIdx],
                        )
                      )
                        return;
                    }
                  }
                  const k = rowBuf[hashRightColIdx];
                  if (k === null) return;
                  const lt = uniqueLeft.get(k);
                  if (lt === undefined) return;
                  const r = allocateFresh ? rowBuf : rowBuf.slice();
                  let combined: RowTuple;
                  if (totalSources === 2) {
                    combined = [lt[0], r];
                  } else if (totalSources === 3) {
                    combined = [lt[0], lt[1], lt[2]];
                    combined[rightSrcIdx] = r;
                  } else if (totalSources === 4) {
                    combined = [lt[0], lt[1], lt[2], lt[3]];
                    combined[rightSrcIdx] = r;
                  } else if (totalSources === 6) {
                    combined = [lt[0], lt[1], lt[2], lt[3], lt[4], lt[5]];
                    combined[rightSrcIdx] = r;
                  } else {
                    combined = lt.slice();
                    combined[rightSrcIdx] = r;
                  }
                  if (allocateFresh) streamedTuples[writeIdx++] = combined;
                  else streamedTuples.push(combined);
                },
                colMask,
                maxNeededCol,
                primaryFCol,
                primaryFSet,
                allocateFresh,
              );
              if (allocateFresh) streamedTuples.length = writeIdx;
            } else {
              streamedTuples = [];
              const mLeft = multiLeft;
              scanTableRowsDirect(
                ctx.rawBytes,
                ctx.header,
                rightMaster.rootpage,
                colCount,
                rowidAliasIdx,
                (rowBuf) => {
                  if (extraFilters) {
                    for (let f = 0; f < extraFilters.length; f++) {
                      if (
                        !extraFilters[f].allowedKeys.has(
                          rowBuf[extraFilters[f].colIdx],
                        )
                      )
                        return;
                    }
                  }
                  const k = rowBuf[hashRightColIdx];
                  if (k === null) return;
                  const matches = mLeft.get(k);
                  if (matches !== undefined) {
                    const r = allocateFresh ? rowBuf : rowBuf.slice();
                    for (let m = 0; m < matches.length; m++) {
                      const combined = matches[m].slice();
                      combined[rightSrcIdx] = r;
                      streamedTuples.push(combined);
                    }
                  } else {
                    const lt = uniqueLeft.get(k);
                    if (lt !== undefined) {
                      const r = allocateFresh ? rowBuf : rowBuf.slice();
                      const combined = lt.slice();
                      combined[rightSrcIdx] = r;
                      streamedTuples.push(combined);
                    }
                  }
                },
                colMask,
                maxNeededCol,
                primaryFCol,
                primaryFSet,
                allocateFresh,
              );
            }

            tuples = streamedTuples;
            if (tuples.length === 0) break;
            continue;
          }
        }
      }
    }

    const rightLoaded = loadSourceRows(rightSrcIdx);
    const rightRows = rightLoaded.rows;
    const rightInlineFilters = rightLoaded.inlineFilters;
    const rFltLen = rightInlineFilters ? rightInlineFilters.length : 0;
    const rFlt0Col = rFltLen === 1 ? rightInlineFilters![0].colIdx : -1;
    const rFlt0Set = rFltLen === 1 ? rightInlineFilters![0].allowedKeys : null;

    let nextTuples: RowTuple[] = [];

    if (
      (join.type === 'INNER' || join.type === 'LEFT') &&
      hashRightColIdx !== -1 &&
      hashLeftSrcIdx !== -1
    ) {
      if (
        join.type === 'LEFT' &&
        allowStreamFinal &&
        ordIdx === joinOrder.length - 1 &&
        tuples.length <= rightRows.length
      ) {
        const leftTuples = tuples;
        const uniqueLeftIdx = new Map<CellValue, number>();
        let multiLeftIdx: Map<CellValue, number[]> | null = null;
        for (let i = 0; i < leftTuples.length; i++) {
          const lrow = leftTuples[i][hashLeftSrcIdx];
          const k = lrow !== null ? lrow[hashLeftColIdx] : null;
          if (k === null) continue;
          if (multiLeftIdx !== null) {
            const b = multiLeftIdx.get(k);
            if (b) b.push(i);
            else {
              const prev = uniqueLeftIdx.get(k);
              if (prev !== undefined) multiLeftIdx.set(k, [prev, i]);
              else uniqueLeftIdx.set(k, i);
            }
          } else {
            const prev = uniqueLeftIdx.get(k);
            if (prev !== undefined) {
              multiLeftIdx = new Map<CellValue, number[]>();
              multiLeftIdx.set(k, [prev, i]);
            } else {
              uniqueLeftIdx.set(k, i);
            }
          }
        }
        const mLeftIdx = multiLeftIdx;
        const streamTuples = (onTuple: (tuple: RowTuple) => void) => {
          const matchedLeft = new Uint8Array(leftTuples.length);
          const tmpTuple = new Array<CellValue[] | null>(totalSources);
          for (let i = 0; i < rightRows.length; i++) {
            const r = rightRows[i];
            if (rFlt0Set !== null) {
              if (!rFlt0Set.has(r[rFlt0Col])) continue;
            } else if (rFltLen > 1) {
              let ok = true;
              for (let f = 0; f < rFltLen; f++) {
                if (
                  !rightInlineFilters![f].allowedKeys.has(
                    r[rightInlineFilters![f].colIdx],
                  )
                ) {
                  ok = false;
                  break;
                }
              }
              if (!ok) continue;
            }
            const k = r[hashRightColIdx];
            if (k === null) continue;
            if (mLeftIdx === null) {
              const li = uniqueLeftIdx.get(k);
              if (li === undefined) continue;
              matchedLeft[li] = 1;
              const lt = leftTuples[li];
              for (let s = 0; s < totalSources; s++) tmpTuple[s] = lt[s];
              tmpTuple[rightSrcIdx] = r;
              onTuple(tmpTuple);
            } else {
              const matches = mLeftIdx.get(k);
              if (matches !== undefined) {
                for (let m = 0; m < matches.length; m++) {
                  const li = matches[m];
                  matchedLeft[li] = 1;
                  const lt = leftTuples[li];
                  for (let s = 0; s < totalSources; s++) tmpTuple[s] = lt[s];
                  tmpTuple[rightSrcIdx] = r;
                  onTuple(tmpTuple);
                }
              } else {
                const li = uniqueLeftIdx.get(k);
                if (li !== undefined) {
                  matchedLeft[li] = 1;
                  const lt = leftTuples[li];
                  for (let s = 0; s < totalSources; s++) tmpTuple[s] = lt[s];
                  tmpTuple[rightSrcIdx] = r;
                  onTuple(tmpTuple);
                }
              }
            }
          }
          for (let i = 0; i < leftTuples.length; i++) {
            if (matchedLeft[i] === 0) {
              const lt = leftTuples[i];
              for (let s = 0; s < totalSources; s++) tmpTuple[s] = lt[s];
              tmpTuple[rightSrcIdx] = null;
              onTuple(tmpTuple);
            }
          }
        };
        return { tuples: [], streamTuples };
      }
      if (join.type === 'INNER' && tuples.length <= rightRows.length) {
        const uniqueLeft = new Map<CellValue, RowTuple>();
        let multiLeft: Map<CellValue, RowTuple[]> | null = null;
        for (let i = 0; i < tuples.length; i++) {
          const lt = tuples[i];
          const lrow = lt[hashLeftSrcIdx];
          const k = lrow !== null ? lrow[hashLeftColIdx] : null;
          if (k === null) continue;
          if (multiLeft !== null) {
            const bucket = multiLeft.get(k);
            if (bucket) bucket.push(lt);
            else {
              const prev = uniqueLeft.get(k);
              if (prev !== undefined) multiLeft.set(k, [prev, lt]);
              else uniqueLeft.set(k, lt);
            }
          } else {
            const prev = uniqueLeft.get(k);
            if (prev !== undefined) {
              multiLeft = new Map<CellValue, RowTuple[]>();
              multiLeft.set(k, [prev, lt]);
            } else {
              uniqueLeft.set(k, lt);
            }
          }
        }
        if (multiLeft === null) {
          nextTuples = new Array<RowTuple>(rightRows.length);
          let writeIdx = 0;
          for (let i = 0; i < rightRows.length; i++) {
            const r = rightRows[i];
            if (rFlt0Set !== null) {
              if (!rFlt0Set.has(r[rFlt0Col])) continue;
            } else if (rFltLen > 1) {
              let ok = true;
              for (let f = 0; f < rFltLen; f++) {
                if (
                  !rightInlineFilters![f].allowedKeys.has(
                    r[rightInlineFilters![f].colIdx],
                  )
                ) {
                  ok = false;
                  break;
                }
              }
              if (!ok) continue;
            }
            const k = r[hashRightColIdx];
            if (k === null) continue;
            const lt = uniqueLeft.get(k);
            if (lt !== undefined) {
              let combined: RowTuple;
              if (totalSources === 2) {
                combined = [lt[0], r];
              } else if (totalSources === 3) {
                combined = [lt[0], lt[1], lt[2]];
                combined[rightSrcIdx] = r;
              } else if (totalSources === 4) {
                combined = [lt[0], lt[1], lt[2], lt[3]];
                combined[rightSrcIdx] = r;
              } else if (totalSources === 6) {
                combined = [lt[0], lt[1], lt[2], lt[3], lt[4], lt[5]];
                combined[rightSrcIdx] = r;
              } else {
                combined = lt.slice();
                combined[rightSrcIdx] = r;
              }
              nextTuples[writeIdx++] = combined;
            }
          }
          nextTuples.length = writeIdx;
        } else {
          for (let i = 0; i < rightRows.length; i++) {
            const r = rightRows[i];
            if (rFlt0Set !== null) {
              if (!rFlt0Set.has(r[rFlt0Col])) continue;
            } else if (rFltLen > 1) {
              let ok = true;
              for (let f = 0; f < rFltLen; f++) {
                if (
                  !rightInlineFilters![f].allowedKeys.has(
                    r[rightInlineFilters![f].colIdx],
                  )
                ) {
                  ok = false;
                  break;
                }
              }
              if (!ok) continue;
            }
            const k = r[hashRightColIdx];
            if (k === null) continue;
            const matches = multiLeft.get(k);
            if (matches !== undefined) {
              for (let m = 0; m < matches.length; m++) {
                const combined = matches[m].slice();
                combined[rightSrcIdx] = r;
                nextTuples.push(combined);
              }
            } else {
              const lt = uniqueLeft.get(k);
              if (lt !== undefined) {
                const combined = lt.slice();
                combined[rightSrcIdx] = r;
                nextTuples.push(combined);
              }
            }
          }
        }
      } else {
        const uniqueRight = new Map<CellValue, CellValue[]>();
        let multiRight: Map<CellValue, CellValue[][]> | null = null;
        for (let i = 0; i < rightRows.length; i++) {
          const r = rightRows[i];
          if (rFlt0Set !== null) {
            if (!rFlt0Set.has(r[rFlt0Col])) continue;
          } else if (rFltLen > 1) {
            let ok = true;
            for (let f = 0; f < rFltLen; f++) {
              if (
                !rightInlineFilters![f].allowedKeys.has(
                  r[rightInlineFilters![f].colIdx],
                )
              ) {
                ok = false;
                break;
              }
            }
            if (!ok) continue;
          }
          const k = r[hashRightColIdx];
          if (k === null) continue;
          if (multiRight !== null) {
            const bucket = multiRight.get(k);
            if (bucket) bucket.push(r);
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
        if (multiRight === null) {
          let writeIdx = 0;
          for (let i = 0; i < tuples.length; i++) {
            const lt = tuples[i];
            const lrow = lt[hashLeftSrcIdx];
            const lk = lrow !== null ? lrow[hashLeftColIdx] : null;
            const match = lk !== null ? uniqueRight.get(lk) : undefined;
            if (match !== undefined) {
              lt[rightSrcIdx] = match;
              tuples[writeIdx++] = lt;
            } else if (join.type === 'LEFT') {
              lt[rightSrcIdx] = null;
              tuples[writeIdx++] = lt;
            }
          }
          tuples.length = writeIdx;
          nextTuples = tuples;
        } else {
          for (let i = 0; i < tuples.length; i++) {
            const lt = tuples[i];
            const lrow = lt[hashLeftSrcIdx];
            const lk = lrow !== null ? lrow[hashLeftColIdx] : null;
            if (lk !== null) {
              const matches = multiRight.get(lk);
              if (matches !== undefined) {
                for (let m = 0; m < matches.length; m++) {
                  const combined = lt.slice();
                  combined[rightSrcIdx] = matches[m];
                  nextTuples.push(combined);
                }
                continue;
              }
              const single = uniqueRight.get(lk);
              if (single !== undefined) {
                lt[rightSrcIdx] = single;
                nextTuples.push(lt);
                continue;
              }
            }
            if (join.type === 'LEFT') {
              lt[rightSrcIdx] = null;
              nextTuples.push(lt);
            }
          }
        }
      }
    } else if (join.type === 'RIGHT' || join.type === 'FULL') {
      const onFn = effectiveOn
        ? compileTupleExpr(
            effectiveOn,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          )
        : null;
      const filteredRightRows: CellValue[][] = [];
      for (let rIdx = 0; rIdx < rightRows.length; rIdx++) {
        const r = rightRows[rIdx];
        if (rFlt0Set !== null) {
          if (!rFlt0Set.has(r[rFlt0Col])) continue;
        } else if (rFltLen > 1) {
          let ok = true;
          for (let f = 0; f < rFltLen; f++) {
            if (
              !rightInlineFilters![f].allowedKeys.has(
                r[rightInlineFilters![f].colIdx],
              )
            ) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
        }
        filteredRightRows.push(r);
      }
      const matchedRight = new Uint8Array(filteredRightRows.length);
      for (let i = 0; i < tuples.length; i++) {
        const lt = tuples[i];
        let matchedAny = false;
        for (let rIdx = 0; rIdx < filteredRightRows.length; rIdx++) {
          const candidate = lt.slice();
          candidate[rightSrcIdx] = filteredRightRows[rIdx];
          if (!onFn || isTruthy(onFn(candidate))) {
            matchedAny = true;
            matchedRight[rIdx] = 1;
            nextTuples.push(candidate);
          }
        }
        if (!matchedAny && join.type === 'FULL') {
          const combined = lt.slice();
          combined[rightSrcIdx] = null;
          nextTuples.push(combined);
        }
      }
      for (let rIdx = 0; rIdx < filteredRightRows.length; rIdx++) {
        if (matchedRight[rIdx] === 0) {
          const combined = new Array<CellValue[] | null>(totalSources).fill(
            null,
          );
          combined[rightSrcIdx] = filteredRightRows[rIdx];
          nextTuples.push(combined);
        }
      }
    } else {
      const onFn = effectiveOn
        ? compileTupleExpr(
            effectiveOn,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          )
        : null;
      for (let i = 0; i < tuples.length; i++) {
        const lt = tuples[i];
        let matchedAny = false;
        for (let rIdx = 0; rIdx < rightRows.length; rIdx++) {
          const r = rightRows[rIdx];
          if (rFlt0Set !== null) {
            if (!rFlt0Set.has(r[rFlt0Col])) continue;
          } else if (rFltLen > 1) {
            let ok = true;
            for (let f = 0; f < rFltLen; f++) {
              if (
                !rightInlineFilters![f].allowedKeys.has(
                  r[rightInlineFilters![f].colIdx],
                )
              ) {
                ok = false;
                break;
              }
            }
            if (!ok) continue;
          }
          const candidate = lt.slice();
          candidate[rightSrcIdx] = r;
          if (!onFn || isTruthy(onFn(candidate))) {
            matchedAny = true;
            nextTuples.push(candidate);
          }
        }
        if (!matchedAny && join.type === 'LEFT') {
          const combined = lt.slice();
          combined[rightSrcIdx] = null;
          nextTuples.push(combined);
        }
      }
    }

    tuples = nextTuples;
    if (tuples.length === 0 && (join.type === 'INNER' || join.type === 'CROSS'))
      break;
  }

  return { tuples };
}
