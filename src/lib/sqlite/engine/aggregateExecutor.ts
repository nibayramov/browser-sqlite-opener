import type {
  CellValue,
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
  normalizeCollationKey,
  toSqliteNumber,
} from '../core/values';
import {
  compileTupleExpr,
  type RowNumFn,
  tryCompileSingleSourceRowArith,
} from '../eval/compiler';
import {
  type CustomAggregateFunction,
  finalizeCustomAggregateState,
  getActiveCustomRegistry,
  initCustomAggregateState,
  stepCustomAggregateState,
} from '../eval/customFunctions';
import {
  type AggExprNode,
  collectAggNodes,
  getExprCollation,
  resolveColumnRef,
  resolveOrderCollation,
  type SubqueryExecutor,
} from '../eval/expressions';
import { evaluateWindowNodes, type WinExprNode } from '../eval/windows';
import type { Expr, SelectStatement } from '../sql/ast';
import type { ProjectedEntry } from './types';

export interface AggregateExecutionParams {
  stmt: SelectStatement;
  start: number;
  skipOrderAndLimit: boolean;
  sources: CompiledSource[];
  expandedItems: { expr: Expr; label: string }[];
  outputAliases: Map<string, number>;
  tuples: RowTuple[];
  singleTableRows?: CellValue[][];
  streamSingleTable?: (onRow: (row: CellValue[]) => void) => void;
  streamTuples?: (onTuple: (tuple: RowTuple) => void) => void;
  winNodes: WinExprNode[];
  hasWindows: boolean;
  winSlotMap?: Map<WinExprNode, number>;
  execSubquery: SubqueryExecutor;
  outerScope?: RowScope;
}

export type AggregateExecutionResult =
  | { kind: 'direct'; result: QueryResult }
  | { kind: 'projected'; projected: ProjectedEntry[] };

interface AggState {
  count: number;
  sum: number;
  sumErr: number;
  hasVal: boolean;
  min: CellValue;
  max: CellValue;
  distinctSet?: Set<CellValue>;
  parts?: string[];
  sep?: string;
  customAcc?: unknown;
}

interface GroupBucket {
  repTuple: RowTuple;
  states: AggState[];
}

export function executeAggregatedSelect(
  params: AggregateExecutionParams,
): AggregateExecutionResult {
  const {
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
  } = params;

  const cloneRepTuple = (t: RowTuple): RowTuple =>
    t.map((r) => (r ? r.slice() : null));
  const projected: ProjectedEntry[] = [];

  // Collect all aggregate nodes across SELECT items, HAVING, and ORDER BY
  const aggNodes: AggExprNode[] = [];
  for (const item of expandedItems) collectAggNodes(item.expr, aggNodes);
  if (stmt.having) collectAggNodes(stmt.having, aggNodes);
  for (const ord of stmt.orderBy) collectAggNodes(ord.expr, aggNodes);

  const aggSlotMap = new Map<AggExprNode, number>();
  aggNodes.forEach((node, idx) => {
    aggSlotMap.set(node, idx);
  });

  const customReg = getActiveCustomRegistry();
  const customAggEntries: (CustomAggregateFunction | undefined)[] =
    aggNodes.map((node) =>
      customReg
        ? customReg.findAggregate(node.name, node.args.length)
        : undefined,
    );
  const hasCustomAgg = customAggEntries.some((e) => e !== undefined);
  const customAggArgFns = aggNodes.map((node, idx) =>
    customAggEntries[idx]
      ? node.args.map((arg) =>
          arg.kind === 'star'
            ? () => null
            : compileTupleExpr(
                arg,
                sources,
                undefined,
                undefined,
                execSubquery,
                outerScope,
              ),
        )
      : null,
  );

  const aggArgFns = aggNodes.map((node) =>
    node.args.length === 0 || node.args[0].kind === 'star'
      ? null
      : compileTupleExpr(
          node.args[0],
          sources,
          undefined,
          undefined,
          execSubquery,
          outerScope,
        ),
  );
  const aggSepFns = aggNodes.map((node) =>
    node.name === 'GROUP_CONCAT' && node.args.length >= 2
      ? compileTupleExpr(
          node.args[1],
          sources,
          undefined,
          undefined,
          execSubquery,
          outerScope,
        )
      : null,
  );
  const aggFilterFns = aggNodes.map((node) =>
    node.filter
      ? compileTupleExpr(
          node.filter,
          sources,
          undefined,
          undefined,
          execSubquery,
          outerScope,
        )
      : null,
  );

  const createAggStates = (): AggState[] =>
    aggNodes.map((node, a) => {
      const customEntry = customAggEntries[a];
      return {
        count: 0,
        sum: 0,
        sumErr: 0,
        hasVal: false,
        min: null,
        max: null,
        distinctSet: node.distinct ? new Set<CellValue>() : undefined,
        parts: !customEntry && node.name === 'GROUP_CONCAT' ? [] : undefined,
        customAcc:
          customEntry && customReg
            ? initCustomAggregateState(customReg, customEntry)
            : undefined,
      };
    });

  const updateAggStates = (states: AggState[], tuple: RowTuple) => {
    for (let a = 0; a < aggNodes.length; a++) {
      const fltFn = aggFilterFns[a];
      if (fltFn && !isTruthy(fltFn(tuple))) continue;
      const node = aggNodes[a];
      const st = states[a];
      const customEntry = customAggEntries[a];
      if (customEntry && customReg) {
        const argFns = customAggArgFns[a] ?? [];
        const argVals = new Array<CellValue>(argFns.length);
        for (let k = 0; k < argFns.length; k++) argVals[k] = argFns[k](tuple);
        if (st.distinctSet) {
          const key = argVals
            .map((val) => (val === null ? 'N' : `${typeof val}:${String(val)}`))
            .join('\0');
          if (st.distinctSet.has(key)) continue;
          st.distinctSet.add(key);
        }
        st.customAcc = stepCustomAggregateState(
          customReg,
          customEntry,
          st.customAcc,
          argVals,
        );
        st.count++;
        st.hasVal = true;
        continue;
      }
      const argFn = aggArgFns[a];
      if (node.name === 'COUNT' && argFn === null) {
        st.count++;
        continue;
      }
      const v = argFn ? argFn(tuple) : null;
      if (v === null) continue;
      if (st.distinctSet) {
        const key: CellValue =
          v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
        if (st.distinctSet.has(key)) continue;
        st.distinctSet.add(key);
      }
      st.count++;
      if (node.name === 'SUM' || node.name === 'AVG' || node.name === 'TOTAL') {
        const x = typeof v === 'number' ? v : toSqliteNumber(v);
        const s = st.sum;
        const t = s + x;
        if (Number.isFinite(t)) {
          st.sumErr += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
        }
        st.sum = t;
        st.hasVal = true;
      } else if (node.name === 'MIN') {
        if (!st.hasVal || compareValues(v, st.min) < 0) {
          st.min = v;
          st.hasVal = true;
        }
      } else if (node.name === 'MAX') {
        if (!st.hasVal || compareValues(v, st.max) > 0) {
          st.max = v;
          st.hasVal = true;
        }
      } else if (node.name === 'GROUP_CONCAT') {
        const sepFn = aggSepFns[a];
        const sepVal = sepFn ? sepFn(tuple) : ',';
        if (sepVal !== null) {
          st.sep = String(sepVal);
          if (!st.parts) st.parts = [];
          st.parts.push(String(v));
          st.hasVal = true;
        }
      }
    }
  };

  const finalizeAggStates = (states: AggState[]): CellValue[] =>
    aggNodes.map((node, a) => {
      const st = states[a];
      const customEntry = customAggEntries[a];
      if (customEntry && customReg) {
        return finalizeCustomAggregateState(
          customReg,
          customEntry,
          st.customAcc,
        );
      }
      if (node.name === 'COUNT') return st.count;
      if (node.name === 'TOTAL')
        return st.hasVal ? cleanFloat(st.sum + st.sumErr) : 0;
      if (node.name === 'GROUP_CONCAT') {
        return st.parts && st.parts.length > 0
          ? st.parts.join(st.sep ?? ',')
          : null;
      }
      if (!st.hasVal) return null;
      if (node.name === 'SUM') return cleanFloat(st.sum + st.sumErr);
      if (node.name === 'AVG')
        return cleanFloat((st.sum + st.sumErr) / st.count);
      if (node.name === 'MIN') return st.min;
      if (node.name === 'MAX') return st.max;
      return null;
    });

  // Fast specialized single-SUM updater
  const isFastSingleSum =
    aggNodes.length === 1 &&
    aggNodes[0].name === 'SUM' &&
    !aggNodes[0].distinct;
  const fastSumArgFn = isFastSingleSum ? aggArgFns[0] : null;
  let fastSumSrcIdx = -1;
  let fastSumColIdx = -1;
  let fastSumRowFn: RowNumFn | null = null;
  if (isFastSingleSum && aggNodes[0].args[0]) {
    const arg0 = aggNodes[0].args[0];
    if (arg0.kind === 'column') {
      const ref = resolveColumnRef(arg0.table, arg0.name, sources);
      if (ref && ref.kind === 'source') {
        fastSumSrcIdx = ref.srcIdx;
        fastSumColIdx = ref.colIdx;
      }
    } else {
      const singleArith = tryCompileSingleSourceRowArith(arg0, sources, true);
      if (singleArith) {
        fastSumSrcIdx = singleArith.srcIdx;
        fastSumRowFn = singleArith.rowFn;
      }
    }
  }

  const havingFn = stmt.having
    ? compileTupleExpr(
        stmt.having,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      )
    : null;
  const itemFns = expandedItems.map((item) =>
    compileTupleExpr(
      item.expr,
      sources,
      undefined,
      aggSlotMap,
      execSubquery,
      outerScope,
      winSlotMap,
    ),
  );

  // Ultra-fast flat parallel-array GROUP BY (1 key supports COUNT(DISTINCT expr) too; 2 keys non-DISTINCT)
  const fastOneKeyAggs =
    !hasCustomAgg &&
    !hasWindows &&
    aggNodes.length >= 1 &&
    aggNodes.every(
      (n) =>
        !n.filter &&
        n.name !== 'TOTAL' &&
        n.name !== 'GROUP_CONCAT' &&
        (!n.distinct ||
          (n.name === 'COUNT' &&
            n.args.length === 1 &&
            n.args[0].kind !== 'star')),
    );
  const allNonDistinctAggs =
    fastOneKeyAggs && aggNodes.every((n) => !n.distinct);

  if (fastOneKeyAggs && stmt.groupBy.length === 1) {
    const gExpr = stmt.groupBy[0];
    const gCollation = getExprCollation(gExpr, sources);
    let gSrcIdx = -1;
    let gColIdx = -1;
    if (gExpr.kind === 'column') {
      const ref = resolveColumnRef(gExpr.table, gExpr.name, sources);
      if (ref && ref.kind === 'source') {
        gSrcIdx = ref.srcIdx;
        gColIdx = ref.colIdx;
      }
    }
    const gFn =
      gSrcIdx >= 0
        ? null
        : compileTupleExpr(
            gExpr,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          );

    const numAggs = aggNodes.length;
    const aggKinds = new Int8Array(numAggs); // 0=COUNT*, 1=COUNT(expr), 2=SUM, 3=AVG, 4=MIN, 5=MAX, 6=COUNT(DISTINCT expr)
    const argSrcIdxs = new Int16Array(numAggs).fill(-1);
    const argColIdxs = new Int16Array(numAggs).fill(-1);
    const argRowFns: (RowNumFn | null)[] = new Array(numAggs).fill(null);

    for (let a = 0; a < numAggs; a++) {
      const node = aggNodes[a];
      if (node.name === 'COUNT') {
        aggKinds[a] = node.distinct
          ? 6
          : node.args.length === 0 || node.args[0].kind === 'star'
            ? 0
            : 1;
      } else if (node.name === 'SUM') {
        aggKinds[a] = 2;
      } else if (node.name === 'AVG') {
        aggKinds[a] = 3;
      } else if (node.name === 'MIN') {
        aggKinds[a] = 4;
      } else if (node.name === 'MAX') {
        aggKinds[a] = 5;
      }

      if (aggKinds[a] !== 0 && node.args[0]) {
        const arg0 = node.args[0];
        if (arg0.kind === 'column') {
          const ref = resolveColumnRef(arg0.table, arg0.name, sources);
          if (ref && ref.kind === 'source') {
            argSrcIdxs[a] = ref.srcIdx;
            argColIdxs[a] = ref.colIdx;
          }
        } else {
          const singleArith = tryCompileSingleSourceRowArith(
            arg0,
            sources,
            aggKinds[a] === 2 || aggKinds[a] === 3,
          );
          if (singleArith) {
            argSrcIdxs[a] = singleArith.srcIdx;
            argRowFns[a] = singleArith.rowFn;
          }
        }
      }
    }

    const groupMap = new Map<CellValue, number>();
    const INT_GROUP_LIMIT = 32768;
    const useIntTable =
      !gCollation &&
      (streamSingleTable !== undefined ||
        streamTuples !== undefined ||
        (singleTableRows !== undefined
          ? singleTableRows.length
          : tuples.length) >= 512);
    const intGroupIdx = useIntTable
      ? new Int32Array(INT_GROUP_LIMIT).fill(-1)
      : null;
    const groupRepTuples: RowTuple[] = [];
    const aggCounts: number[][] = Array.from({ length: numAggs }, () => []);
    const aggSums: number[][] = Array.from({ length: numAggs }, () => []);
    const aggSumErrs: number[][] = Array.from({ length: numAggs }, () => []);
    const aggHasVal: number[][] = Array.from({ length: numAggs }, () => []);
    const aggMins: CellValue[][] = Array.from({ length: numAggs }, () => []);
    const aggMaxs: CellValue[][] = Array.from({ length: numAggs }, () => []);
    const aggDistinctSets: (Set<CellValue>[] | null)[] = Array.from(
      { length: numAggs },
      (_, a) => (aggKinds[a] === 6 ? [] : null),
    );

    let hasLast = false;
    let lastKey: CellValue = null;
    let lastGroupIdx = -1;

    const allocGroupSlot = (rep: RowTuple, key: CellValue): number => {
      const idx = groupRepTuples.length;
      groupMap.set(key, idx);
      if (
        intGroupIdx !== null &&
        typeof key === 'number' &&
        (key | 0) === key &&
        key >= 0 &&
        key < INT_GROUP_LIMIT
      ) {
        intGroupIdx[key] = idx;
      }
      groupRepTuples.push(rep);
      for (let a = 0; a < numAggs; a++) {
        aggCounts[a].push(0);
        aggSums[a].push(0);
        aggSumErrs[a].push(0);
        aggHasVal[a].push(0);
        aggMins[a].push(null);
        aggMaxs[a].push(null);
        const ds = aggDistinctSets[a];
        if (ds !== null) ds.push(new Set<CellValue>());
      }
      return idx;
    };

    const needsTupleInAgg = aggKinds.some(
      (kind, a) => kind !== 0 && argRowFns[a] === null && argColIdxs[a] < 0,
    );

    if (isFastSingleSum && streamSingleTable !== undefined) {
      const tmpTuple: RowTuple = [null];
      const sums0 = aggSums[0];
      const errs0 = aggSumErrs[0];
      const has0 = aggHasVal[0];
      streamSingleTable((row) => {
        let rawK: CellValue;
        if (gSrcIdx === 0) {
          rawK = row[gColIdx];
        } else {
          tmpTuple[0] = row;
          rawK = gFn ? gFn(tmpTuple) : null;
        }
        const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
        let gIdx: number;
        if (hasLast && k === lastKey) {
          gIdx = lastGroupIdx;
        } else if (
          intGroupIdx !== null &&
          typeof k === 'number' &&
          (k | 0) === k &&
          k >= 0 &&
          k < INT_GROUP_LIMIT
        ) {
          const existing = intGroupIdx[k];
          gIdx = existing >= 0 ? existing : allocGroupSlot([row.slice()], k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        } else {
          const existing = groupMap.get(k);
          gIdx =
            existing !== undefined
              ? existing
              : allocGroupSlot([row.slice()], k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        }
        let v: CellValue;
        if (fastSumRowFn !== null) v = fastSumRowFn(row);
        else if (fastSumColIdx >= 0) v = row[fastSumColIdx];
        else {
          tmpTuple[0] = row;
          v = fastSumArgFn ? fastSumArgFn(tmpTuple) : null;
        }
        if (v !== null) {
          const x = typeof v === 'number' ? v : toSqliteNumber(v);
          const s = sums0[gIdx];
          const t = s + x;
          if (Number.isFinite(t)) {
            errs0[gIdx] += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
          }
          sums0[gIdx] = t;
          has0[gIdx] = 1;
        }
      });
    } else if (streamSingleTable !== undefined) {
      const tmpTuple: RowTuple = [null];
      streamSingleTable((row) => {
        let rawK: CellValue;
        if (gSrcIdx === 0) {
          rawK = row[gColIdx];
        } else {
          tmpTuple[0] = row;
          rawK = gFn ? gFn(tmpTuple) : null;
        }
        const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
        let gIdx: number;
        if (hasLast && k === lastKey) {
          gIdx = lastGroupIdx;
        } else if (
          intGroupIdx !== null &&
          typeof k === 'number' &&
          (k | 0) === k &&
          k >= 0 &&
          k < INT_GROUP_LIMIT
        ) {
          const existing = intGroupIdx[k];
          gIdx = existing >= 0 ? existing : allocGroupSlot([row.slice()], k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        } else {
          const existing = groupMap.get(k);
          gIdx =
            existing !== undefined
              ? existing
              : allocGroupSlot([row.slice()], k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        }
        if (needsTupleInAgg) tmpTuple[0] = row;
        for (let a = 0; a < numAggs; a++) {
          const kind = aggKinds[a];
          if (kind === 0) {
            aggCounts[a][gIdx]++;
            continue;
          }
          const rFn = argRowFns[a];
          const cIdx = argColIdxs[a];
          const argFn = aggArgFns[a];
          const v =
            rFn !== null
              ? rFn(row)
              : cIdx >= 0
                ? row[cIdx]
                : argFn
                  ? argFn(tmpTuple)
                  : null;
          if (v === null) continue;
          if (kind === 6) {
            const dsArr = aggDistinctSets[a];
            if (dsArr) {
              const ds = dsArr[gIdx];
              const dk: CellValue =
                v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
              if (!ds.has(dk)) {
                ds.add(dk);
                aggCounts[a][gIdx]++;
              }
            }
            continue;
          }
          aggCounts[a][gIdx]++;
          if (kind === 2 || kind === 3) {
            const x = typeof v === 'number' ? v : toSqliteNumber(v);
            const s = aggSums[a][gIdx];
            const t = s + x;
            if (Number.isFinite(t)) {
              aggSumErrs[a][gIdx] +=
                Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
            }
            aggSums[a][gIdx] = t;
            aggHasVal[a][gIdx] = 1;
          } else if (kind === 4) {
            const cur = aggMins[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v < cur
                : compareValues(v, cur) < 0)
            ) {
              aggMins[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          } else if (kind === 5) {
            const cur = aggMaxs[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v > cur
                : compareValues(v, cur) > 0)
            ) {
              aggMaxs[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          }
        }
      });
    } else if (singleTableRows !== undefined) {
      const tmpTuple: RowTuple = [null];
      const nRows = singleTableRows.length;
      for (let i = 0; i < nRows; i++) {
        const row = singleTableRows[i];
        let rawK: CellValue;
        if (gSrcIdx === 0) {
          rawK = row[gColIdx];
        } else {
          tmpTuple[0] = row;
          rawK = gFn ? gFn(tmpTuple) : null;
        }
        const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
        let gIdx: number;
        if (hasLast && k === lastKey) {
          gIdx = lastGroupIdx;
        } else if (
          intGroupIdx !== null &&
          typeof k === 'number' &&
          (k | 0) === k &&
          k >= 0 &&
          k < INT_GROUP_LIMIT
        ) {
          const existing = intGroupIdx[k];
          gIdx = existing >= 0 ? existing : allocGroupSlot([row], k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        } else {
          const existing = groupMap.get(k);
          gIdx = existing !== undefined ? existing : allocGroupSlot([row], k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        }
        if (needsTupleInAgg) tmpTuple[0] = row;
        for (let a = 0; a < numAggs; a++) {
          const kind = aggKinds[a];
          if (kind === 0) {
            aggCounts[a][gIdx]++;
            continue;
          }
          const rFn = argRowFns[a];
          const cIdx = argColIdxs[a];
          const argFn = aggArgFns[a];
          const v =
            rFn !== null
              ? rFn(row)
              : cIdx >= 0
                ? row[cIdx]
                : argFn
                  ? argFn(tmpTuple)
                  : null;
          if (v === null) continue;
          if (kind === 6) {
            const dsArr = aggDistinctSets[a];
            if (dsArr) {
              const ds = dsArr[gIdx];
              const dk: CellValue =
                v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
              if (!ds.has(dk)) {
                ds.add(dk);
                aggCounts[a][gIdx]++;
              }
            }
            continue;
          }
          aggCounts[a][gIdx]++;
          if (kind === 2 || kind === 3) {
            const x = typeof v === 'number' ? v : toSqliteNumber(v);
            const s = aggSums[a][gIdx];
            const t = s + x;
            if (Number.isFinite(t)) {
              aggSumErrs[a][gIdx] +=
                Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
            }
            aggSums[a][gIdx] = t;
            aggHasVal[a][gIdx] = 1;
          } else if (kind === 4) {
            const cur = aggMins[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v < cur
                : compareValues(v, cur) < 0)
            ) {
              aggMins[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          } else if (kind === 5) {
            const cur = aggMaxs[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v > cur
                : compareValues(v, cur) > 0)
            ) {
              aggMaxs[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          }
        }
      }
    } else if (streamTuples !== undefined) {
      streamTuples((t) => {
        const gRow = gSrcIdx >= 0 ? t[gSrcIdx] : null;
        const rawK =
          gSrcIdx >= 0
            ? gRow !== null
              ? gRow[gColIdx]
              : null
            : gFn
              ? gFn(t)
              : null;
        const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
        let gIdx: number;
        if (hasLast && k === lastKey) {
          gIdx = lastGroupIdx;
        } else if (
          intGroupIdx !== null &&
          typeof k === 'number' &&
          (k | 0) === k &&
          k >= 0 &&
          k < INT_GROUP_LIMIT
        ) {
          const existing = intGroupIdx[k];
          gIdx = existing >= 0 ? existing : allocGroupSlot(cloneRepTuple(t), k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        } else {
          const existing = groupMap.get(k);
          gIdx =
            existing !== undefined
              ? existing
              : allocGroupSlot(cloneRepTuple(t), k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        }
        for (let a = 0; a < numAggs; a++) {
          const kind = aggKinds[a];
          if (kind === 0) {
            aggCounts[a][gIdx]++;
            continue;
          }
          const sIdx = argSrcIdxs[a];
          const rFn = argRowFns[a];
          const cIdx = argColIdxs[a];
          let v: CellValue;
          if (rFn !== null && sIdx >= 0) {
            const r = t[sIdx];
            v = r !== null ? rFn(r) : null;
          } else if (cIdx >= 0 && sIdx >= 0) {
            const r = t[sIdx];
            v = r !== null ? r[cIdx] : null;
          } else {
            const argFn = aggArgFns[a];
            v = argFn ? argFn(t) : null;
          }
          if (v === null) continue;
          if (kind === 6) {
            const dsArr = aggDistinctSets[a];
            if (dsArr) {
              const ds = dsArr[gIdx];
              const dk: CellValue =
                v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
              if (!ds.has(dk)) {
                ds.add(dk);
                aggCounts[a][gIdx]++;
              }
            }
            continue;
          }
          aggCounts[a][gIdx]++;
          if (kind === 2 || kind === 3) {
            const x = typeof v === 'number' ? v : toSqliteNumber(v);
            const s = aggSums[a][gIdx];
            const sumT = s + x;
            if (Number.isFinite(sumT)) {
              aggSumErrs[a][gIdx] +=
                Math.abs(s) > Math.abs(x) ? s - sumT + x : x - sumT + s;
            }
            aggSums[a][gIdx] = sumT;
            aggHasVal[a][gIdx] = 1;
          } else if (kind === 4) {
            const cur = aggMins[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v < cur
                : compareValues(v, cur) < 0)
            ) {
              aggMins[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          } else if (kind === 5) {
            const cur = aggMaxs[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v > cur
                : compareValues(v, cur) > 0)
            ) {
              aggMaxs[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          }
        }
      });
    } else {
      const nTuples = tuples.length;
      for (let i = 0; i < nTuples; i++) {
        const t = tuples[i];
        const gRow = gSrcIdx >= 0 ? t[gSrcIdx] : null;
        const rawK =
          gSrcIdx >= 0
            ? gRow !== null
              ? gRow[gColIdx]
              : null
            : gFn
              ? gFn(t)
              : null;
        const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
        let gIdx: number;
        if (hasLast && k === lastKey) {
          gIdx = lastGroupIdx;
        } else if (
          intGroupIdx !== null &&
          typeof k === 'number' &&
          (k | 0) === k &&
          k >= 0 &&
          k < INT_GROUP_LIMIT
        ) {
          const existing = intGroupIdx[k];
          gIdx = existing >= 0 ? existing : allocGroupSlot(t, k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        } else {
          const existing = groupMap.get(k);
          gIdx = existing !== undefined ? existing : allocGroupSlot(t, k);
          hasLast = true;
          lastKey = k;
          lastGroupIdx = gIdx;
        }
        for (let a = 0; a < numAggs; a++) {
          const kind = aggKinds[a];
          if (kind === 0) {
            aggCounts[a][gIdx]++;
            continue;
          }
          const sIdx = argSrcIdxs[a];
          const rFn = argRowFns[a];
          const cIdx = argColIdxs[a];
          let v: CellValue;
          if (rFn !== null && sIdx >= 0) {
            const r = t[sIdx];
            v = r !== null ? rFn(r) : null;
          } else if (cIdx >= 0 && sIdx >= 0) {
            const r = t[sIdx];
            v = r !== null ? r[cIdx] : null;
          } else {
            const argFn = aggArgFns[a];
            v = argFn ? argFn(t) : null;
          }
          if (v === null) continue;
          if (kind === 6) {
            const dsArr = aggDistinctSets[a];
            if (dsArr) {
              const ds = dsArr[gIdx];
              const dk: CellValue =
                v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
              if (!ds.has(dk)) {
                ds.add(dk);
                aggCounts[a][gIdx]++;
              }
            }
            continue;
          }
          aggCounts[a][gIdx]++;
          if (kind === 2 || kind === 3) {
            const x = typeof v === 'number' ? v : toSqliteNumber(v);
            const s = aggSums[a][gIdx];
            const t = s + x;
            if (Number.isFinite(t)) {
              aggSumErrs[a][gIdx] +=
                Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
            }
            aggSums[a][gIdx] = t;
            aggHasVal[a][gIdx] = 1;
          } else if (kind === 4) {
            const cur = aggMins[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v < cur
                : compareValues(v, cur) < 0)
            ) {
              aggMins[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          } else if (kind === 5) {
            const cur = aggMaxs[a][gIdx];
            if (
              !aggHasVal[a][gIdx] ||
              (typeof v === 'number' && typeof cur === 'number'
                ? v > cur
                : compareValues(v, cur) > 0)
            ) {
              aggMaxs[a][gIdx] = v;
              aggHasVal[a][gIdx] = 1;
            }
          }
        }
      }
    }

    const fillAggBuf = (b: number, out: CellValue[]) => {
      for (let a = 0; a < numAggs; a++) {
        const kind = aggKinds[a];
        if (kind === 0 || kind === 1 || kind === 6) {
          out[a] = aggCounts[a][b];
        } else if (!aggHasVal[a][b]) {
          out[a] = null;
        } else if (kind === 2) {
          out[a] = cleanFloat(aggSums[a][b] + aggSumErrs[a][b]);
        } else if (kind === 3) {
          out[a] = cleanFloat(
            (aggSums[a][b] + aggSumErrs[a][b]) / aggCounts[a][b],
          );
        } else if (kind === 4) {
          out[a] = aggMins[a][b];
        } else if (kind === 5) {
          out[a] = aggMaxs[a][b];
        } else {
          out[a] = null;
        }
      }
    };

    const numGroups = groupRepTuples.length;
    const numItems = itemFns.length;
    if (
      !havingFn &&
      !stmt.distinct &&
      !hasWindows &&
      (skipOrderAndLimit || stmt.orderBy.length === 0)
    ) {
      let startIdx = 0;
      let endIdx = numGroups;
      if (!skipOrderAndLimit) {
        const offset = stmt.offset ?? 0;
        if (offset > 0) startIdx = Math.min(offset, numGroups);
        if (stmt.limit !== undefined)
          endIdx = Math.min(startIdx + stmt.limit, numGroups);
      }
      const count = Math.max(0, endIdx - startIdx);
      const outRows = new Array<CellValue[]>(count);
      const aggBuf = new Array<CellValue>(numAggs).fill(null);
      for (let i = 0; i < count; i++) {
        const b = startIdx + i;
        fillAggBuf(b, aggBuf);
        const rep = groupRepTuples[b];
        const values = new Array<CellValue>(numItems);
        for (let c = 0; c < numItems; c++) {
          values[c] = itemFns[c](rep, values, aggBuf);
        }
        outRows[i] = values;
      }
      return {
        kind: 'direct',
        result: {
          columns: expandedItems.map((i) => i.label),
          values: outRows,
          executionTimeMs: performance.now() - start,
          freshRows: true,
        },
      };
    }

    for (let b = 0; b < numGroups; b++) {
      const aggVals = new Array<CellValue>(numAggs).fill(null);
      fillAggBuf(b, aggVals);
      const rep = groupRepTuples[b];
      if (havingFn && !isTruthy(havingFn(rep, undefined, aggVals))) continue;
      const values = new Array<CellValue>(numItems);
      for (let c = 0; c < numItems; c++) {
        values[c] = itemFns[c](rep, values, aggVals);
      }
      projected.push({ values, tuple: rep, aggVals });
    }
  } else if (allNonDistinctAggs && stmt.groupBy.length === 2) {
    const g0Expr = stmt.groupBy[0];
    const g1Expr = stmt.groupBy[1];
    const g0Collation = getExprCollation(g0Expr, sources);
    const g1Collation = getExprCollation(g1Expr, sources);
    let g0SrcIdx = -1;
    let g0ColIdx = -1;
    if (g0Expr.kind === 'column') {
      const ref = resolveColumnRef(g0Expr.table, g0Expr.name, sources);
      if (ref && ref.kind === 'source') {
        g0SrcIdx = ref.srcIdx;
        g0ColIdx = ref.colIdx;
      }
    }
    const g0Fn =
      g0SrcIdx >= 0
        ? null
        : compileTupleExpr(
            g0Expr,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          );

    let g1SrcIdx = -1;
    let g1ColIdx = -1;
    if (g1Expr.kind === 'column') {
      const ref = resolveColumnRef(g1Expr.table, g1Expr.name, sources);
      if (ref && ref.kind === 'source') {
        g1SrcIdx = ref.srcIdx;
        g1ColIdx = ref.colIdx;
      }
    }
    const g1Fn =
      g1SrcIdx >= 0
        ? null
        : compileTupleExpr(
            g1Expr,
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          );

    const numAggs = aggNodes.length;
    const aggKinds = new Int8Array(numAggs); // 0=COUNT*, 1=COUNT(expr), 2=SUM, 3=AVG, 4=MIN, 5=MAX
    const argSrcIdxs = new Int16Array(numAggs).fill(-1);
    const argColIdxs = new Int16Array(numAggs).fill(-1);
    const argRowFns: (RowNumFn | null)[] = new Array(numAggs).fill(null);
    const argMulLSrc = new Int16Array(numAggs).fill(-1);
    const argMulLCol = new Int16Array(numAggs).fill(-1);
    const argMulRSrc = new Int16Array(numAggs).fill(-1);
    const argMulRCol = new Int16Array(numAggs).fill(-1);

    for (let a = 0; a < numAggs; a++) {
      const node = aggNodes[a];
      if (node.name === 'COUNT') {
        aggKinds[a] =
          node.args.length === 0 || node.args[0].kind === 'star' ? 0 : 1;
      } else if (node.name === 'SUM') {
        aggKinds[a] = 2;
      } else if (node.name === 'AVG') {
        aggKinds[a] = 3;
      } else if (node.name === 'MIN') {
        aggKinds[a] = 4;
      } else if (node.name === 'MAX') {
        aggKinds[a] = 5;
      }

      if (aggKinds[a] !== 0 && node.args[0]) {
        const arg0 = node.args[0];
        if (arg0.kind === 'column') {
          const ref = resolveColumnRef(arg0.table, arg0.name, sources);
          if (ref && ref.kind === 'source') {
            argSrcIdxs[a] = ref.srcIdx;
            argColIdxs[a] = ref.colIdx;
          }
        } else {
          const singleArith = tryCompileSingleSourceRowArith(
            arg0,
            sources,
            aggKinds[a] === 2 || aggKinds[a] === 3,
          );
          if (singleArith) {
            argSrcIdxs[a] = singleArith.srcIdx;
            argRowFns[a] = singleArith.rowFn;
          } else if (
            arg0.kind === 'binary' &&
            arg0.op === '*' &&
            arg0.left.kind === 'column' &&
            arg0.right.kind === 'column'
          ) {
            const lRef = resolveColumnRef(
              arg0.left.table,
              arg0.left.name,
              sources,
            );
            const rRef = resolveColumnRef(
              arg0.right.table,
              arg0.right.name,
              sources,
            );
            if (
              lRef &&
              lRef.kind === 'source' &&
              rRef &&
              rRef.kind === 'source'
            ) {
              argMulLSrc[a] = lRef.srcIdx;
              argMulLCol[a] = lRef.colIdx;
              argMulRSrc[a] = rRef.srcIdx;
              argMulRCol[a] = rRef.colIdx;
            }
          }
        }
      }
    }

    const rootMap = new Map<CellValue, Map<CellValue, number>>();
    const groupRepTuples: RowTuple[] = [];
    const aggCounts: number[][] = Array.from({ length: numAggs }, () => []);
    const aggSums: number[][] = Array.from({ length: numAggs }, () => []);
    const aggSumErrs: number[][] = Array.from({ length: numAggs }, () => []);
    const aggHasVal: number[][] = Array.from({ length: numAggs }, () => []);
    const aggMins: CellValue[][] = Array.from({ length: numAggs }, () => []);
    const aggMaxs: CellValue[][] = Array.from({ length: numAggs }, () => []);

    let hasLast = false;
    let lastK0: CellValue = null;
    let lastK1: CellValue = null;
    let lastInnerMap: Map<CellValue, number> | undefined;
    let lastGroupIdx = -1;

    const allocGroupSlot2 = (
      inner: Map<CellValue, number>,
      k1: CellValue,
      rep: RowTuple,
    ): number => {
      const idx = groupRepTuples.length;
      inner.set(k1, idx);
      groupRepTuples.push(rep);
      for (let a = 0; a < numAggs; a++) {
        aggCounts[a].push(0);
        aggSums[a].push(0);
        aggSumErrs[a].push(0);
        aggHasVal[a].push(0);
        aggMins[a].push(null);
        aggMaxs[a].push(null);
      }
      return idx;
    };

    const updateTuple2 = (t: RowTuple, cloneRep: boolean) => {
      const g0Row = g0SrcIdx >= 0 ? t[g0SrcIdx] : null;
      const rawK0 =
        g0SrcIdx >= 0
          ? g0Row !== null
            ? g0Row[g0ColIdx]
            : null
          : g0Fn
            ? g0Fn(t)
            : null;
      const k0 = g0Collation
        ? normalizeCollationKey(rawK0, g0Collation)
        : rawK0;
      const g1Row = g1SrcIdx >= 0 ? t[g1SrcIdx] : null;
      const rawK1 =
        g1SrcIdx >= 0
          ? g1Row !== null
            ? g1Row[g1ColIdx]
            : null
          : g1Fn
            ? g1Fn(t)
            : null;
      const k1 = g1Collation
        ? normalizeCollationKey(rawK1, g1Collation)
        : rawK1;

      let gIdx: number;
      if (hasLast && k0 === lastK0 && lastInnerMap) {
        if (k1 === lastK1) {
          gIdx = lastGroupIdx;
        } else {
          const existing = lastInnerMap.get(k1);
          gIdx =
            existing !== undefined
              ? existing
              : allocGroupSlot2(
                  lastInnerMap,
                  k1,
                  cloneRep
                    ? cloneRepTuple(t)
                    : singleTableRows !== undefined
                      ? [t[0]]
                      : t,
                );
          lastK1 = k1;
          lastGroupIdx = gIdx;
        }
      } else {
        let inner = rootMap.get(k0);
        if (!inner) {
          inner = new Map<CellValue, number>();
          rootMap.set(k0, inner);
        }
        const existing = inner.get(k1);
        gIdx =
          existing !== undefined
            ? existing
            : allocGroupSlot2(
                inner,
                k1,
                cloneRep
                  ? cloneRepTuple(t)
                  : singleTableRows !== undefined
                    ? [t[0]]
                    : t,
              );
        hasLast = true;
        lastK0 = k0;
        lastK1 = k1;
        lastInnerMap = inner;
        lastGroupIdx = gIdx;
      }

      for (let a = 0; a < numAggs; a++) {
        const kind = aggKinds[a];
        if (kind === 0) {
          aggCounts[a][gIdx]++;
          continue;
        }
        let v: CellValue;
        const mlSrc = argMulLSrc[a];
        if (mlSrc >= 0) {
          const lr = t[mlSrc];
          const rr = t[argMulRSrc[a]];
          if (lr === null || rr === null) continue;
          const lv = lr[argMulLCol[a]];
          const rv = rr[argMulRCol[a]];
          if (lv === null || rv === null) continue;
          const argFn = aggArgFns[a];
          v =
            typeof lv === 'number' && typeof rv === 'number'
              ? lv * rv
              : argFn
                ? argFn(t)
                : null;
        } else {
          const sIdx = argSrcIdxs[a];
          const rFn = argRowFns[a];
          const cIdx = argColIdxs[a];
          if (rFn !== null && sIdx >= 0) {
            const r = t[sIdx];
            v = r !== null ? rFn(r) : null;
          } else if (cIdx >= 0 && sIdx >= 0) {
            const r = t[sIdx];
            v = r !== null ? r[cIdx] : null;
          } else {
            const argFn = aggArgFns[a];
            v = argFn ? argFn(t) : null;
          }
        }
        if (v === null) continue;
        aggCounts[a][gIdx]++;
        if (kind === 2 || kind === 3) {
          const x = typeof v === 'number' ? v : toSqliteNumber(v);
          const s = aggSums[a][gIdx];
          const sumT = s + x;
          if (Number.isFinite(sumT)) {
            aggSumErrs[a][gIdx] +=
              Math.abs(s) > Math.abs(x) ? s - sumT + x : x - sumT + s;
          }
          aggSums[a][gIdx] = sumT;
          aggHasVal[a][gIdx] = 1;
        } else if (kind === 4) {
          const cur = aggMins[a][gIdx];
          if (
            !aggHasVal[a][gIdx] ||
            (typeof v === 'number' && typeof cur === 'number'
              ? v < cur
              : compareValues(v, cur) < 0)
          ) {
            aggMins[a][gIdx] = v;
            aggHasVal[a][gIdx] = 1;
          }
        } else if (kind === 5) {
          const cur = aggMaxs[a][gIdx];
          if (
            !aggHasVal[a][gIdx] ||
            (typeof v === 'number' && typeof cur === 'number'
              ? v > cur
              : compareValues(v, cur) > 0)
          ) {
            aggMaxs[a][gIdx] = v;
            aggHasVal[a][gIdx] = 1;
          }
        }
      }
    };

    if (streamSingleTable !== undefined) {
      const tmpTuple: RowTuple = [null];
      streamSingleTable((row) => {
        tmpTuple[0] = row;
        updateTuple2(tmpTuple, true);
      });
    } else if (singleTableRows !== undefined) {
      const tmpTuple: RowTuple = [null];
      const nRows = singleTableRows.length;
      for (let i = 0; i < nRows; i++) {
        tmpTuple[0] = singleTableRows[i];
        updateTuple2(tmpTuple, false);
      }
    } else if (streamTuples !== undefined) {
      streamTuples((t) => {
        updateTuple2(t, true);
      });
    } else {
      const nTuples = tuples.length;
      for (let i = 0; i < nTuples; i++) {
        updateTuple2(tuples[i], false);
      }
    }

    const fillAggBuf = (b: number, out: CellValue[]) => {
      for (let a = 0; a < numAggs; a++) {
        const kind = aggKinds[a];
        if (kind === 0 || kind === 1) {
          out[a] = aggCounts[a][b];
        } else if (!aggHasVal[a][b]) {
          out[a] = null;
        } else if (kind === 2) {
          out[a] = cleanFloat(aggSums[a][b] + aggSumErrs[a][b]);
        } else if (kind === 3) {
          out[a] = cleanFloat(
            (aggSums[a][b] + aggSumErrs[a][b]) / aggCounts[a][b],
          );
        } else if (kind === 4) {
          out[a] = aggMins[a][b];
        } else if (kind === 5) {
          out[a] = aggMaxs[a][b];
        } else {
          out[a] = null;
        }
      }
    };

    const numGroups = groupRepTuples.length;
    const numItems = itemFns.length;
    if (
      !havingFn &&
      !stmt.distinct &&
      !hasWindows &&
      (skipOrderAndLimit || stmt.orderBy.length === 0)
    ) {
      let startIdx = 0;
      let endIdx = numGroups;
      if (!skipOrderAndLimit) {
        const offset = stmt.offset ?? 0;
        if (offset > 0) startIdx = Math.min(offset, numGroups);
        if (stmt.limit !== undefined)
          endIdx = Math.min(startIdx + stmt.limit, numGroups);
      }
      const count = Math.max(0, endIdx - startIdx);
      const outRows = new Array<CellValue[]>(count);
      const aggBuf = new Array<CellValue>(numAggs).fill(null);
      for (let i = 0; i < count; i++) {
        const b = startIdx + i;
        fillAggBuf(b, aggBuf);
        const rep = groupRepTuples[b];
        const values = new Array<CellValue>(numItems);
        for (let c = 0; c < numItems; c++) {
          values[c] = itemFns[c](rep, values, aggBuf);
        }
        outRows[i] = values;
      }
      return {
        kind: 'direct',
        result: {
          columns: expandedItems.map((i) => i.label),
          values: outRows,
          executionTimeMs: performance.now() - start,
          freshRows: true,
        },
      };
    }

    for (let b = 0; b < numGroups; b++) {
      const aggVals = new Array<CellValue>(numAggs).fill(null);
      fillAggBuf(b, aggVals);
      const rep = groupRepTuples[b];
      if (havingFn && !isTruthy(havingFn(rep, undefined, aggVals))) continue;
      const values = new Array<CellValue>(numItems);
      for (let c = 0; c < numItems; c++) {
        values[c] = itemFns[c](rep, values, aggVals);
      }
      projected.push({ values, tuple: rep, aggVals });
    }
  } else {
    const groupBuckets: GroupBucket[] = [];
    const rowCount =
      singleTableRows !== undefined ? singleTableRows.length : tuples.length;
    const tmpTuple: RowTuple = [null];

    if (stmt.groupBy.length === 0) {
      const states = createAggStates();
      let firstRepRow: CellValue[] | null = null;
      let firstRepTuple: RowTuple | null = null;
      if (streamSingleTable !== undefined) {
        if (isFastSingleSum && (fastSumColIdx >= 0 || fastSumRowFn !== null)) {
          const st0 = states[0];
          streamSingleTable((row) => {
            if (firstRepRow === null) firstRepRow = row.slice();
            const v =
              fastSumRowFn !== null ? fastSumRowFn(row) : row[fastSumColIdx];
            if (v !== null) {
              const x = typeof v === 'number' ? v : toSqliteNumber(v);
              const s = st0.sum;
              const t = s + x;
              if (Number.isFinite(t)) {
                st0.sumErr += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
              }
              st0.sum = t;
              st0.hasVal = true;
            }
          });
        } else {
          streamSingleTable((row) => {
            if (firstRepRow === null) firstRepRow = row.slice();
            tmpTuple[0] = row;
            updateAggStates(states, tmpTuple);
          });
        }
      } else if (streamTuples !== undefined) {
        if (isFastSingleSum && (fastSumColIdx >= 0 || fastSumRowFn !== null)) {
          const st0 = states[0];
          streamTuples((t) => {
            if (firstRepTuple === null) firstRepTuple = cloneRepTuple(t);
            const row = t[fastSumSrcIdx];
            if (row === null) return;
            const v =
              fastSumRowFn !== null ? fastSumRowFn(row) : row[fastSumColIdx];
            if (v !== null) {
              const x = typeof v === 'number' ? v : toSqliteNumber(v);
              const s = st0.sum;
              const sumT = s + x;
              if (Number.isFinite(sumT)) {
                st0.sumErr +=
                  Math.abs(s) > Math.abs(x) ? s - sumT + x : x - sumT + s;
              }
              st0.sum = sumT;
              st0.hasVal = true;
            }
          });
        } else {
          streamTuples((t) => {
            if (firstRepTuple === null) firstRepTuple = cloneRepTuple(t);
            updateAggStates(states, t);
          });
        }
      } else if (
        isFastSingleSum &&
        (fastSumColIdx >= 0 || fastSumRowFn !== null)
      ) {
        const st0 = states[0];
        for (let i = 0; i < rowCount; i++) {
          const row =
            singleTableRows !== undefined
              ? singleTableRows[i]
              : tuples[i][fastSumSrcIdx];
          if (row === null) continue;
          const v =
            fastSumRowFn !== null ? fastSumRowFn(row) : row[fastSumColIdx];
          if (v !== null) {
            const x = typeof v === 'number' ? v : toSqliteNumber(v);
            const s = st0.sum;
            const t = s + x;
            if (Number.isFinite(t)) {
              st0.sumErr += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
            }
            st0.sum = t;
            st0.hasVal = true;
          }
        }
      } else {
        for (let i = 0; i < rowCount; i++) {
          let t: RowTuple;
          if (singleTableRows !== undefined) {
            tmpTuple[0] = singleTableRows[i];
            t = tmpTuple;
          } else {
            t = tuples[i];
          }
          updateAggStates(states, t);
        }
      }
      groupBuckets.push({
        repTuple:
          streamSingleTable !== undefined
            ? [firstRepRow]
            : streamTuples !== undefined
              ? (firstRepTuple ?? new Array(sources.length).fill(null))
              : singleTableRows !== undefined
                ? singleTableRows[0]
                  ? [singleTableRows[0]]
                  : [null]
                : (tuples[0] ?? new Array(sources.length).fill(null)),
        states,
      });
    } else if (stmt.groupBy.length === 1) {
      const gExpr = stmt.groupBy[0];
      const gCollation = getExprCollation(gExpr, sources);
      let gSrcIdx = -1;
      let gColIdx = -1;
      if (gExpr.kind === 'column') {
        const ref = resolveColumnRef(gExpr.table, gExpr.name, sources);
        if (ref && ref.kind === 'source') {
          gSrcIdx = ref.srcIdx;
          gColIdx = ref.colIdx;
        }
      }
      const gFn =
        gSrcIdx >= 0
          ? null
          : compileTupleExpr(
              gExpr,
              sources,
              undefined,
              undefined,
              execSubquery,
              outerScope,
            );
      const groupMap = new Map<CellValue, GroupBucket>();
      let hasLast = false;
      let lastKey: CellValue = null;
      let lastBucket: GroupBucket | undefined;
      if (streamSingleTable !== undefined) {
        streamSingleTable((row) => {
          tmpTuple[0] = row;
          const rawK =
            gSrcIdx === 0 ? row[gColIdx] : gFn ? gFn(tmpTuple) : null;
          const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
          let bucket: GroupBucket;
          if (hasLast && k === lastKey && lastBucket) {
            bucket = lastBucket;
          } else {
            const existing = groupMap.get(k);
            if (existing) {
              bucket = existing;
            } else {
              bucket = { repTuple: [row.slice()], states: createAggStates() };
              groupMap.set(k, bucket);
              groupBuckets.push(bucket);
            }
            hasLast = true;
            lastKey = k;
            lastBucket = bucket;
          }
          updateAggStates(bucket.states, tmpTuple);
        });
      } else if (streamTuples !== undefined) {
        streamTuples((t) => {
          const gRow = gSrcIdx >= 0 ? t[gSrcIdx] : null;
          const rawK =
            gSrcIdx >= 0
              ? gRow !== null
                ? gRow[gColIdx]
                : null
              : gFn
                ? gFn(t)
                : null;
          const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
          let bucket: GroupBucket;
          if (hasLast && k === lastKey && lastBucket) {
            bucket = lastBucket;
          } else {
            const existing = groupMap.get(k);
            if (existing) {
              bucket = existing;
            } else {
              bucket = {
                repTuple: cloneRepTuple(t),
                states: createAggStates(),
              };
              groupMap.set(k, bucket);
              groupBuckets.push(bucket);
            }
            hasLast = true;
            lastKey = k;
            lastBucket = bucket;
          }
          updateAggStates(bucket.states, t);
        });
      } else {
        for (let i = 0; i < rowCount; i++) {
          let t: RowTuple;
          if (singleTableRows !== undefined) {
            tmpTuple[0] = singleTableRows[i];
            t = tmpTuple;
          } else {
            t = tuples[i];
          }
          const gRow = gSrcIdx >= 0 ? t[gSrcIdx] : null;
          const rawK =
            gSrcIdx >= 0
              ? gRow !== null
                ? gRow[gColIdx]
                : null
              : gFn
                ? gFn(t)
                : null;
          const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
          let bucket: GroupBucket;
          if (hasLast && k === lastKey && lastBucket) {
            bucket = lastBucket;
          } else {
            const existing = groupMap.get(k);
            if (existing) {
              bucket = existing;
            } else {
              const rep =
                singleTableRows !== undefined ? [singleTableRows[i]] : t;
              bucket = { repTuple: rep, states: createAggStates() };
              groupMap.set(k, bucket);
              groupBuckets.push(bucket);
            }
            hasLast = true;
            lastKey = k;
            lastBucket = bucket;
          }
          updateAggStates(bucket.states, t);
        }
      }
    } else {
      // Nested Map tree for multi-column GROUP BY
      const gFns = stmt.groupBy.map((g) =>
        compileTupleExpr(
          g,
          sources,
          undefined,
          undefined,
          execSubquery,
          outerScope,
        ),
      );
      const gCollations = stmt.groupBy.map((g) => getExprCollation(g, sources));
      const gLen = gFns.length;
      const lastIdx = gLen - 1;
      const rootMap = new Map<CellValue, unknown>();
      const processMultiGroup = (t: RowTuple, cloneRep: boolean) => {
        let curMap = rootMap;
        for (let g = 0; g < lastIdx; g++) {
          const rawGv = gFns[g](t);
          const gv = gCollations[g]
            ? normalizeCollationKey(rawGv, gCollations[g])
            : rawGv;
          let nextMap = curMap.get(gv) as Map<CellValue, unknown> | undefined;
          if (!nextMap) {
            nextMap = new Map<CellValue, unknown>();
            curMap.set(gv, nextMap);
          }
          curMap = nextMap;
        }
        const rawLastKey = gFns[lastIdx](t);
        const lastKey = gCollations[lastIdx]
          ? normalizeCollationKey(rawLastKey, gCollations[lastIdx])
          : rawLastKey;
        let bucket = curMap.get(lastKey) as GroupBucket | undefined;
        if (!bucket) {
          const rep = cloneRep
            ? cloneRepTuple(t)
            : singleTableRows !== undefined
              ? [t[0]]
              : t;
          bucket = { repTuple: rep, states: createAggStates() };
          curMap.set(lastKey, bucket);
          groupBuckets.push(bucket);
        }
        if (isFastSingleSum) {
          let v: CellValue;
          if (fastSumRowFn !== null && fastSumSrcIdx >= 0) {
            const r = t[fastSumSrcIdx];
            v = r !== null ? fastSumRowFn(r) : null;
          } else if (fastSumColIdx >= 0 && fastSumSrcIdx >= 0) {
            const r = t[fastSumSrcIdx];
            v = r !== null ? r[fastSumColIdx] : null;
          } else {
            v = fastSumArgFn ? fastSumArgFn(t) : null;
          }
          if (v !== null) {
            const st0 = bucket.states[0];
            const x = typeof v === 'number' ? v : toSqliteNumber(v);
            const s = st0.sum;
            const t = s + x;
            if (Number.isFinite(t)) {
              st0.sumErr += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
            }
            st0.sum = t;
            st0.hasVal = true;
          }
        } else {
          updateAggStates(bucket.states, t);
        }
      };
      if (streamSingleTable !== undefined) {
        streamSingleTable((row) => {
          tmpTuple[0] = row;
          processMultiGroup(tmpTuple, true);
        });
      } else if (streamTuples !== undefined) {
        streamTuples((t) => {
          processMultiGroup(t, true);
        });
      } else {
        for (let i = 0; i < rowCount; i++) {
          let t: RowTuple;
          if (singleTableRows !== undefined) {
            tmpTuple[0] = singleTableRows[i];
            t = tmpTuple;
          } else {
            t = tuples[i];
          }
          processMultiGroup(t, false);
        }
      }
    }

    if (hasWindows) {
      const groupedEntries: { tuple: RowTuple; aggVals: CellValue[] }[] = [];
      for (let b = 0; b < groupBuckets.length; b++) {
        const bucket = groupBuckets[b];
        const aggVals = finalizeAggStates(bucket.states);
        if (
          havingFn &&
          !isTruthy(havingFn(bucket.repTuple, undefined, aggVals))
        ) {
          continue;
        }
        groupedEntries.push({ tuple: bucket.repTuple, aggVals });
      }
      const winValsPerRow = evaluateWindowNodes(
        winNodes,
        stmt.windows,
        groupedEntries,
        sources,
        execSubquery,
        outerScope,
      );
      for (let b = 0; b < groupedEntries.length; b++) {
        const ge = groupedEntries[b];
        const wv = winValsPerRow[b];
        const values = new Array<CellValue>(itemFns.length);
        for (let i = 0; i < itemFns.length; i++) {
          values[i] = itemFns[i](ge.tuple, values, ge.aggVals, wv);
        }
        projected.push({
          values,
          tuple: ge.tuple,
          aggVals: ge.aggVals,
          winVals: wv,
        });
      }
    } else {
      for (let b = 0; b < groupBuckets.length; b++) {
        const bucket = groupBuckets[b];
        const aggVals = finalizeAggStates(bucket.states);
        if (
          havingFn &&
          !isTruthy(havingFn(bucket.repTuple, undefined, aggVals))
        ) {
          continue;
        }
        const values = new Array<CellValue>(itemFns.length);
        for (let i = 0; i < itemFns.length; i++) {
          values[i] = itemFns[i](bucket.repTuple, values, aggVals);
        }
        projected.push({ values, tuple: bucket.repTuple, aggVals });
      }
    }
  }

  if (!skipOrderAndLimit && stmt.orderBy.length > 0) {
    const ordFns = stmt.orderBy.map((ord) => ({
      fn: compileTupleExpr(
        ord.expr,
        sources,
        outputAliases,
        aggSlotMap,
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
        const va = o.fn(a.tuple, a.values, a.aggVals, a.winVals);
        const vb = o.fn(b.tuple, b.values, b.aggVals, b.winVals);
        const cmp = compareValues(va, vb, o.collation);
        if (cmp !== 0) return o.direction === 'DESC' ? -cmp : cmp;
      }
      return 0;
    });
  }

  return { kind: 'projected', projected };
}
