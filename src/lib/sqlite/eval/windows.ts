import type {
  CellValue,
  CollationName,
  CompiledSource,
  RowScope,
  RowTuple,
} from '../core/types';
import {
  bytesToHex,
  cleanFloat,
  compareValues,
  toSqliteNumber,
} from '../core/values';
import type { Expr, WindowSpec } from '../sql/ast';
import { compileTupleExpr } from './compiler';
import {
  finalizeCustomAggregateState,
  getActiveCustomRegistry,
  initCustomAggregateState,
  inverseCustomAggregateState,
  stepCustomAggregateState,
} from './customFunctions';
import {
  getExprCollation,
  resolveColumnRef,
  type SubqueryExecutor,
} from './expressions';

export type WinExprNode = Extract<Expr, { kind: 'func' }> & {
  over: WindowSpec;
};

export function hasWindowFunc(expr: Expr): boolean {
  switch (expr.kind) {
    case 'func':
      if (expr.over) return true;
      return expr.args.some(hasWindowFunc);
    case 'binary':
      return (
        hasWindowFunc(expr.left) ||
        hasWindowFunc(expr.right) ||
        (expr.escape ? hasWindowFunc(expr.escape) : false)
      );
    case 'between':
      return (
        hasWindowFunc(expr.expr) ||
        hasWindowFunc(expr.low) ||
        hasWindowFunc(expr.high)
      );
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'collate':
    case 'inSubquery':
      return hasWindowFunc(expr.expr);
    case 'inList':
      return hasWindowFunc(expr.expr) || expr.list.some(hasWindowFunc);
    case 'rowValue':
      return expr.items.some(hasWindowFunc);
    case 'case':
      return (
        (expr.baseExpr ? hasWindowFunc(expr.baseExpr) : false) ||
        expr.whens.some(
          (w) => hasWindowFunc(w.cond) || hasWindowFunc(w.then),
        ) ||
        (expr.elseExpr ? hasWindowFunc(expr.elseExpr) : false)
      );
    default:
      return false;
  }
}

export function collectWinNodes(expr: Expr, out: WinExprNode[]): void {
  switch (expr.kind) {
    case 'func':
      if (expr.over) {
        out.push(expr as WinExprNode);
        return;
      }
      for (const a of expr.args) collectWinNodes(a, out);
      return;
    case 'binary':
      collectWinNodes(expr.left, out);
      collectWinNodes(expr.right, out);
      if (expr.escape) collectWinNodes(expr.escape, out);
      return;
    case 'between':
      collectWinNodes(expr.expr, out);
      collectWinNodes(expr.low, out);
      collectWinNodes(expr.high, out);
      return;
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'collate':
    case 'inSubquery':
      collectWinNodes(expr.expr, out);
      return;
    case 'inList':
      collectWinNodes(expr.expr, out);
      for (const item of expr.list) collectWinNodes(item, out);
      return;
    case 'rowValue':
      for (const item of expr.items) collectWinNodes(item, out);
      return;
    case 'case':
      if (expr.baseExpr) collectWinNodes(expr.baseExpr, out);
      for (const w of expr.whens) {
        collectWinNodes(w.cond, out);
        collectWinNodes(w.then, out);
      }
      if (expr.elseExpr) collectWinNodes(expr.elseExpr, out);
      return;
  }
}

export function evaluateWindowNodes(
  winNodes: WinExprNode[],
  namedWindows: Map<string, WindowSpec> | undefined,
  rows: { tuple: RowTuple; aggVals?: CellValue[] }[],
  sources: CompiledSource[],
  execSubquery: SubqueryExecutor,
  outerScope?: RowScope,
  neededRowRange?: [number, number],
  rawTuples?: RowTuple[],
  singleTableRows?: CellValue[][],
): CellValue[][] {
  const numRows = singleTableRows
    ? singleTableRows.length
    : rawTuples
      ? rawTuples.length
      : rows.length;
  const numWins = winNodes.length;
  const rangeStart = neededRowRange ? Math.max(0, neededRowRange[0]) : 0;
  const rangeEnd = neededRowRange
    ? Math.min(numRows, neededRowRange[1])
    : numRows;
  const hasRange =
    neededRowRange !== undefined && (rangeStart > 0 || rangeEnd < numRows);
  const out: CellValue[][] = new Array(numRows);
  for (let r = rangeStart; r < rangeEnd; r++) {
    out[r] = new Array<CellValue>(numWins).fill(null);
  }
  if (numRows === 0 || numWins === 0 || rangeStart >= rangeEnd) return out;

  const tmpTuple: RowTuple = [null];
  const getTuple = (r: number): RowTuple => {
    if (singleTableRows) {
      tmpTuple[0] = singleTableRows[r];
      return tmpTuple;
    }
    return rawTuples ? rawTuples[r] : rows[r].tuple;
  };
  const getAgg = (r: number): CellValue[] | undefined =>
    singleTableRows || rawTuples ? undefined : rows[r].aggVals;

  for (let wIdx = 0; wIdx < numWins; wIdx++) {
    const node = winNodes[wIdx];
    let spec = node.over;
    if (spec.refName) {
      const base = namedWindows?.get(spec.refName.toLowerCase());
      if (!base) throw new Error(`no such window: ${spec.refName}`);
      spec = {
        partitionBy:
          spec.partitionBy.length > 0 ? spec.partitionBy : base.partitionBy,
        orderBy: spec.orderBy.length > 0 ? spec.orderBy : base.orderBy,
        frame: spec.frame ?? base.frame,
      };
    }

    const partFns = spec.partitionBy.map((e) =>
      compileTupleExpr(
        e,
        sources,
        undefined,
        undefined,
        execSubquery,
        outerScope,
      ),
    );
    const ordSpecs = spec.orderBy.map((ord) => ({
      fn: compileTupleExpr(
        ord.expr,
        sources,
        undefined,
        undefined,
        execSubquery,
        outerScope,
      ),
      direction: ord.direction,
      collation: (ord.collation ??
        (ord.nocase
          ? 'NOCASE'
          : (getExprCollation(ord.expr, sources) ??
            'BINARY'))) as CollationName,
    }));

    // Group row indices into partitions (fast zero-string-alloc path for 0 or 1 partition column)
    let partitionList: number[][];
    if (partFns.length === 0) {
      const all = new Array<number>(numRows);
      for (let r = 0; r < numRows; r++) all[r] = r;
      partitionList = [all];
    } else if (partFns.length === 1) {
      const pExpr = spec.partitionBy[0];
      let pSrc = -1;
      let pCol = -1;
      if (pExpr.kind === 'column') {
        const ref = resolveColumnRef(pExpr.table, pExpr.name, sources);
        if (ref && ref.kind === 'source') {
          pSrc = ref.srcIdx;
          pCol = ref.colIdx;
        }
      }
      const pFn = partFns[0];
      const map = new Map<CellValue, number[]>();
      if (hasRange) {
        // Only materialize partitions that contain at least one row in [rangeStart, rangeEnd)
        if (pSrc >= 0 && singleTableRows) {
          for (let r = rangeStart; r < rangeEnd; r++) {
            const v = singleTableRows[r][pCol];
            const key: CellValue =
              v instanceof Uint8Array
                ? `__blob__:${bytesToHex(v)}`
                : v === 0
                  ? 0
                  : v;
            if (!map.has(key)) map.set(key, []);
          }
          for (let r = 0; r < numRows; r++) {
            const v = singleTableRows[r][pCol];
            const key: CellValue =
              v instanceof Uint8Array
                ? `__blob__:${bytesToHex(v)}`
                : v === 0
                  ? 0
                  : v;
            const bucket = map.get(key);
            if (bucket !== undefined) bucket.push(r);
          }
        } else if (pSrc >= 0) {
          for (let r = rangeStart; r < rangeEnd; r++) {
            const srcRow = getTuple(r)[pSrc];
            const v = srcRow !== null ? srcRow[pCol] : null;
            const key: CellValue =
              v instanceof Uint8Array
                ? `__blob__:${bytesToHex(v)}`
                : v === 0
                  ? 0
                  : v;
            if (!map.has(key)) map.set(key, []);
          }
          for (let r = 0; r < numRows; r++) {
            const srcRow = getTuple(r)[pSrc];
            const v = srcRow !== null ? srcRow[pCol] : null;
            const key: CellValue =
              v instanceof Uint8Array
                ? `__blob__:${bytesToHex(v)}`
                : v === 0
                  ? 0
                  : v;
            const bucket = map.get(key);
            if (bucket !== undefined) bucket.push(r);
          }
        } else {
          for (let r = rangeStart; r < rangeEnd; r++) {
            const v = pFn(getTuple(r), undefined, getAgg(r));
            const key: CellValue =
              v instanceof Uint8Array
                ? `__blob__:${bytesToHex(v)}`
                : v === 0
                  ? 0
                  : v;
            if (!map.has(key)) map.set(key, []);
          }
          for (let r = 0; r < numRows; r++) {
            const v = pFn(getTuple(r), undefined, getAgg(r));
            const key: CellValue =
              v instanceof Uint8Array
                ? `__blob__:${bytesToHex(v)}`
                : v === 0
                  ? 0
                  : v;
            const bucket = map.get(key);
            if (bucket !== undefined) bucket.push(r);
          }
        }
      } else if (pSrc >= 0 && singleTableRows) {
        for (let r = 0; r < numRows; r++) {
          const v = singleTableRows[r][pCol];
          const key: CellValue =
            v instanceof Uint8Array
              ? `__blob__:${bytesToHex(v)}`
              : v === 0
                ? 0
                : v;
          let bucket = map.get(key);
          if (!bucket) {
            bucket = [r];
            map.set(key, bucket);
          } else {
            bucket.push(r);
          }
        }
      } else if (pSrc >= 0) {
        for (let r = 0; r < numRows; r++) {
          const srcRow = getTuple(r)[pSrc];
          const v = srcRow !== null ? srcRow[pCol] : null;
          const key: CellValue =
            v instanceof Uint8Array
              ? `__blob__:${bytesToHex(v)}`
              : v === 0
                ? 0
                : v;
          let bucket = map.get(key);
          if (!bucket) {
            bucket = [r];
            map.set(key, bucket);
          } else {
            bucket.push(r);
          }
        }
      } else {
        for (let r = 0; r < numRows; r++) {
          const v = pFn(getTuple(r), undefined, getAgg(r));
          const key: CellValue =
            v instanceof Uint8Array
              ? `__blob__:${bytesToHex(v)}`
              : v === 0
                ? 0
                : v;
          let bucket = map.get(key);
          if (!bucket) {
            bucket = [r];
            map.set(key, bucket);
          } else {
            bucket.push(r);
          }
        }
      }
      partitionList = Array.from(map.values());
    } else {
      const partitions = new Map<string, number[]>();
      for (let r = 0; r < numRows; r++) {
        const tuple = getTuple(r);
        const agg = getAgg(r);
        let key = '';
        for (let i = 0; i < partFns.length; i++) {
          const v = partFns[i](tuple, undefined, agg);
          const seg =
            v === null
              ? 'N'
              : v instanceof Uint8Array
                ? `B:${bytesToHex(v)}`
                : `${typeof v}:${String(v)}`;
          key = i === 0 ? seg : `${key}\0${seg}`;
        }
        let bucket = partitions.get(key);
        if (!bucket) {
          bucket = [];
          partitions.set(key, bucket);
        }
        bucket.push(r);
      }
      partitionList = Array.from(partitions.values());
    }

    const arg0Fn =
      node.args.length > 0 && node.args[0].kind !== 'star'
        ? compileTupleExpr(
            node.args[0],
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          )
        : null;
    const arg1Fn =
      node.args.length > 1
        ? compileTupleExpr(
            node.args[1],
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          )
        : null;
    const arg2Fn =
      node.args.length > 2
        ? compileTupleExpr(
            node.args[2],
            sources,
            undefined,
            undefined,
            execSubquery,
            outerScope,
          )
        : null;

    const fnName = node.name;
    const customReg = getActiveCustomRegistry();
    const customWinAgg = customReg
      ? customReg.findAggregate(fnName, node.args.length)
      : undefined;
    if (customWinAgg && !customWinAgg.inverse) {
      throw new Error(`${fnName}() may not be used as a window function`);
    }
    const customWinArgFns = customWinAgg
      ? node.args.map((a) =>
          a.kind === 'star'
            ? () => null
            : compileTupleExpr(
                a,
                sources,
                undefined,
                undefined,
                execSubquery,
                outerScope,
              ),
        )
      : null;
    const hasOrderBy = ordSpecs.length > 0;
    const effectiveFrame =
      spec.frame ??
      (hasOrderBy
        ? {
            mode: 'RANGE' as const,
            start: { type: 'UNBOUNDED_PRECEDING' as const },
            end: { type: 'CURRENT_ROW' as const },
          }
        : {
            mode: 'ROWS' as const,
            start: { type: 'UNBOUNDED_PRECEDING' as const },
            end: { type: 'UNBOUNDED_FOLLOWING' as const },
          });

    const isUnboundedPrecedingToCurrent =
      effectiveFrame.start.type === 'UNBOUNDED_PRECEDING' &&
      effectiveFrame.end.type === 'CURRENT_ROW';
    const isRunningPrefixAgg =
      !customWinAgg &&
      isUnboundedPrecedingToCurrent &&
      (fnName === 'SUM' ||
        fnName === 'AVG' ||
        fnName === 'COUNT' ||
        fnName === 'TOTAL');

    // Direct column access for arg0 when it's a plain column
    let arg0Src = -1;
    let arg0Col = -1;
    if (node.args.length > 0 && node.args[0].kind === 'column') {
      const ref = resolveColumnRef(
        node.args[0].table,
        node.args[0].name,
        sources,
      );
      if (ref && ref.kind === 'source') {
        arg0Src = ref.srcIdx;
        arg0Col = ref.colIdx;
      }
    }

    // Direct column refs or flat order keys for 1-2 ORDER BY expressions
    let ord0Src = -1;
    let ord0Col = -1;
    let ord1Src = -1;
    let ord1Col = -1;
    let flatKey0: CellValue[] | null = null;
    let flatKey1: CellValue[] | null = null;
    if (hasOrderBy && ordSpecs.length <= 2) {
      const e0 = spec.orderBy[0].expr;
      const ref0 =
        e0.kind === 'column'
          ? resolveColumnRef(e0.table, e0.name, sources)
          : null;
      if (ref0 && ref0.kind === 'source') {
        ord0Src = ref0.srcIdx;
        ord0Col = ref0.colIdx;
      } else {
        flatKey0 = new Array<CellValue>(numRows);
        const o0 = ordSpecs[0].fn;
        for (let r = 0; r < numRows; r++) {
          flatKey0[r] = o0(getTuple(r), undefined, getAgg(r));
        }
      }
      if (ordSpecs.length === 2) {
        const e1 = spec.orderBy[1].expr;
        const ref1 =
          e1.kind === 'column'
            ? resolveColumnRef(e1.table, e1.name, sources)
            : null;
        if (ref1 && ref1.kind === 'source') {
          ord1Src = ref1.srcIdx;
          ord1Col = ref1.colIdx;
        } else {
          flatKey1 = new Array<CellValue>(numRows);
          const o1 = ordSpecs[1].fn;
          for (let r = 0; r < numRows; r++) {
            flatKey1[r] = o1(getTuple(r), undefined, getAgg(r));
          }
        }
      }
    }

    const getKey0 = (r: number): CellValue => {
      if (ord0Src >= 0) {
        if (singleTableRows) return singleTableRows[r][ord0Col];
        const sr = getTuple(r)[ord0Src];
        return sr !== null ? sr[ord0Col] : null;
      }
      return flatKey0 ? flatKey0[r] : null;
    };
    const getKey1 = (r: number): CellValue => {
      if (ord1Src >= 0) {
        if (singleTableRows) return singleTableRows[r][ord1Col];
        const sr = getTuple(r)[ord1Src];
        return sr !== null ? sr[ord1Col] : null;
      }
      return flatKey1 ? flatKey1[r] : null;
    };

    const dir0 = ordSpecs[0]?.direction === 'DESC' ? -1 : 1;
    const col0 = ordSpecs[0]?.collation ?? 'BINARY';
    const dir1 = ordSpecs[1]?.direction === 'DESC' ? -1 : 1;
    const col1 = ordSpecs[1]?.collation ?? 'BINARY';

    const fastCmp = (
      a: CellValue,
      b: CellValue,
      col: CollationName,
    ): number => {
      if (a === b) return 0;
      if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : 1;
      return compareValues(a, b, col);
    };

    for (let pi = 0; pi < partitionList.length; pi++) {
      const partIndices = partitionList[pi];
      const partLen = partIndices.length;
      let ordKeys: CellValue[][] | null = null;

      // Exact O(P log M) partial-range ROW_NUMBER() fast path: avoid sorting whole partition when only M << P rows are needed
      if (
        hasRange &&
        fnName === 'ROW_NUMBER' &&
        hasOrderBy &&
        ordSpecs.length <= 2 &&
        partLen > 32
      ) {
        const needed: number[] = [];
        for (let p = 0; p < partLen; p++) {
          const ri = partIndices[p];
          if (ri >= rangeStart && ri < rangeEnd) needed.push(ri);
        }
        const m = needed.length;
        if (m === 0) continue;
        if (m * 4 < partLen) {
          if (ordSpecs.length === 1) {
            needed.sort((a, b) => {
              const ka = getKey0(a);
              const kb = getKey0(b);
              const c =
                ka === kb
                  ? 0
                  : typeof ka === 'number' && typeof kb === 'number'
                    ? ka < kb
                      ? -1
                      : 1
                    : compareValues(ka, kb, col0);
              return c !== 0 ? c * dir0 : a - b;
            });
            const nKey0 = new Array<CellValue>(m);
            for (let j = 0; j < m; j++) nKey0[j] = getKey0(needed[j]);
            const before = new Int32Array(m);
            for (let p = 0; p < partLen; p++) {
              const ri = partIndices[p];
              const k0 = getKey0(ri);
              let lo = 0;
              let hi = m;
              while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                const mk0 = nKey0[mid];
                const c =
                  k0 === mk0
                    ? 0
                    : typeof k0 === 'number' && typeof mk0 === 'number'
                      ? k0 < mk0
                        ? -1
                        : 1
                      : compareValues(k0, mk0, col0);
                const sc = c !== 0 ? c * dir0 : ri - needed[mid];
                if (sc < 0) hi = mid;
                else lo = mid + 1;
              }
              if (lo < m) before[lo]++;
            }
            let running = 0;
            for (let j = 0; j < m; j++) {
              running += before[j];
              out[needed[j]][wIdx] = running + 1;
            }
          } else {
            needed.sort((a, b) => {
              const ka0 = getKey0(a);
              const kb0 = getKey0(b);
              const c0 =
                ka0 === kb0
                  ? 0
                  : typeof ka0 === 'number' && typeof kb0 === 'number'
                    ? ka0 < kb0
                      ? -1
                      : 1
                    : compareValues(ka0, kb0, col0);
              if (c0 !== 0) return c0 * dir0;
              const ka1 = getKey1(a);
              const kb1 = getKey1(b);
              const c1 =
                ka1 === kb1
                  ? 0
                  : typeof ka1 === 'number' && typeof kb1 === 'number'
                    ? ka1 < kb1
                      ? -1
                      : 1
                    : compareValues(ka1, kb1, col1);
              return c1 !== 0 ? c1 * dir1 : a - b;
            });
            const nKey0 = new Array<CellValue>(m);
            const nKey1 = new Array<CellValue>(m);
            for (let j = 0; j < m; j++) {
              nKey0[j] = getKey0(needed[j]);
              nKey1[j] = getKey1(needed[j]);
            }
            const before = new Int32Array(m);
            for (let p = 0; p < partLen; p++) {
              const ri = partIndices[p];
              const k0 = getKey0(ri);
              const k1 = getKey1(ri);
              let lo = 0;
              let hi = m;
              while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                const mk0 = nKey0[mid];
                const c0 =
                  k0 === mk0
                    ? 0
                    : typeof k0 === 'number' && typeof mk0 === 'number'
                      ? k0 < mk0
                        ? -1
                        : 1
                      : compareValues(k0, mk0, col0);
                let sc: number;
                if (c0 !== 0) {
                  sc = c0 * dir0;
                } else {
                  const mk1 = nKey1[mid];
                  const c1 =
                    k1 === mk1
                      ? 0
                      : typeof k1 === 'number' && typeof mk1 === 'number'
                        ? k1 < mk1
                          ? -1
                          : 1
                        : compareValues(k1, mk1, col1);
                  sc = c1 !== 0 ? c1 * dir1 : ri - needed[mid];
                }
                if (sc < 0) hi = mid;
                else lo = mid + 1;
              }
              if (lo < m) before[lo]++;
            }
            let running = 0;
            for (let j = 0; j < m; j++) {
              running += before[j];
              out[needed[j]][wIdx] = running + 1;
            }
          }
          continue;
        }
      }

      if (hasOrderBy && partLen > 1) {
        if (ordSpecs.length === 1) {
          if (partLen <= 16) {
            for (let i = 1; i < partLen; i++) {
              const idx = partIndices[i];
              const kv = getKey0(idx);
              let j = i - 1;
              while (j >= 0) {
                const pj = partIndices[j];
                const c = fastCmp(getKey0(pj), kv, col0) * dir0;
                if (c > 0 || (c === 0 && pj > idx)) {
                  partIndices[j + 1] = pj;
                  j--;
                } else break;
              }
              partIndices[j + 1] = idx;
            }
          } else {
            const pKey0 = new Array<CellValue>(partLen);
            const localOrd = new Array<number>(partLen);
            for (let p = 0; p < partLen; p++) {
              pKey0[p] = getKey0(partIndices[p]);
              localOrd[p] = p;
            }
            localOrd.sort((a, b) => {
              const ka = pKey0[a];
              const kb = pKey0[b];
              const cmp =
                ka === kb
                  ? 0
                  : typeof ka === 'number' && typeof kb === 'number'
                    ? ka < kb
                      ? -1
                      : 1
                    : compareValues(ka, kb, col0);
              return cmp !== 0 ? cmp * dir0 : partIndices[a] - partIndices[b];
            });
            const orig = partIndices.slice();
            for (let p = 0; p < partLen; p++)
              partIndices[p] = orig[localOrd[p]];
          }
        } else if (ordSpecs.length === 2) {
          if (partLen <= 16) {
            for (let i = 1; i < partLen; i++) {
              const idx = partIndices[i];
              const kv0 = getKey0(idx);
              const kv1 = getKey1(idx);
              let j = i - 1;
              while (j >= 0) {
                const pj = partIndices[j];
                let c = fastCmp(getKey0(pj), kv0, col0) * dir0;
                if (c === 0) c = fastCmp(getKey1(pj), kv1, col1) * dir1;
                if (c > 0 || (c === 0 && pj > idx)) {
                  partIndices[j + 1] = pj;
                  j--;
                } else break;
              }
              partIndices[j + 1] = idx;
            }
          } else {
            const pKey0 = new Array<CellValue>(partLen);
            const pKey1 = new Array<CellValue>(partLen);
            const localOrd = new Array<number>(partLen);
            for (let p = 0; p < partLen; p++) {
              const ri = partIndices[p];
              pKey0[p] = getKey0(ri);
              pKey1[p] = getKey1(ri);
              localOrd[p] = p;
            }
            localOrd.sort((a, b) => {
              const ka0 = pKey0[a];
              const kb0 = pKey0[b];
              const c0 =
                ka0 === kb0
                  ? 0
                  : typeof ka0 === 'number' && typeof kb0 === 'number'
                    ? ka0 < kb0
                      ? -1
                      : 1
                    : compareValues(ka0, kb0, col0);
              if (c0 !== 0) return c0 * dir0;
              const ka1 = pKey1[a];
              const kb1 = pKey1[b];
              const c1 =
                ka1 === kb1
                  ? 0
                  : typeof ka1 === 'number' && typeof kb1 === 'number'
                    ? ka1 < kb1
                      ? -1
                      : 1
                    : compareValues(ka1, kb1, col1);
              return c1 !== 0 ? c1 * dir1 : partIndices[a] - partIndices[b];
            });
            const orig = partIndices.slice();
            for (let p = 0; p < partLen; p++)
              partIndices[p] = orig[localOrd[p]];
          }
        } else {
          ordKeys = new Array(partLen);
          const withKeys = partIndices.map((rowIdx) => ({
            rowIdx,
            keys: ordSpecs.map((o) =>
              o.fn(getTuple(rowIdx), undefined, getAgg(rowIdx)),
            ),
          }));
          withKeys.sort((a, b) => {
            for (let i = 0; i < ordSpecs.length; i++) {
              const cmp = compareValues(
                a.keys[i],
                b.keys[i],
                ordSpecs[i].collation,
              );
              if (cmp !== 0)
                return ordSpecs[i].direction === 'DESC' ? -cmp : cmp;
            }
            return a.rowIdx - b.rowIdx;
          });
          for (let p = 0; p < partLen; p++) {
            partIndices[p] = withKeys[p].rowIdx;
            ordKeys[p] = withKeys[p].keys;
          }
        }
      } else if (hasOrderBy && ordSpecs.length > 2) {
        ordKeys = [
          ordSpecs.map((o) =>
            o.fn(getTuple(partIndices[0]), undefined, getAgg(partIndices[0])),
          ),
        ];
      }

      // Ultra-fast path for ROW_NUMBER()
      if (fnName === 'ROW_NUMBER') {
        for (let p = 0; p < partLen; p++) {
          const outRow = out[partIndices[p]];
          if (outRow !== undefined) outRow[wIdx] = p + 1;
        }
        continue;
      }

      const keysEqual = (p1: number, p2: number): boolean => {
        if (!hasOrderBy) return true;
        if (ordSpecs.length === 1) {
          return (
            fastCmp(
              getKey0(partIndices[p1]),
              getKey0(partIndices[p2]),
              col0,
            ) === 0
          );
        }
        if (ordSpecs.length === 2) {
          const r1 = partIndices[p1];
          const r2 = partIndices[p2];
          return (
            fastCmp(getKey0(r1), getKey0(r2), col0) === 0 &&
            fastCmp(getKey1(r1), getKey1(r2), col1) === 0
          );
        }
        if (!ordKeys) return true;
        const k1 = ordKeys[p1];
        const k2 = ordKeys[p2];
        for (let i = 0; i < ordSpecs.length; i++) {
          if (compareValues(k1[i], k2[i], ordSpecs[i].collation) !== 0)
            return false;
        }
        return true;
      };

      // O(P) running prefix-sum fast path for UNBOUNDED PRECEDING TO CURRENT ROW (zero temp arg0Vals alloc)
      if (isRunningPrefixAgg) {
        let sum = 0;
        let err = 0;
        let cnt = 0;
        if (effectiveFrame.mode === 'ROWS' || !hasOrderBy) {
          for (let p = 0; p < partLen; p++) {
            const rowIdx = partIndices[p];
            if (!arg0Fn) {
              cnt++;
            } else {
              const v =
                arg0Src >= 0
                  ? singleTableRows
                    ? singleTableRows[rowIdx][arg0Col]
                    : (getTuple(rowIdx)[arg0Src]?.[arg0Col] ?? null)
                  : arg0Fn(getTuple(rowIdx), undefined, getAgg(rowIdx));
              if (v !== null) {
                const x = typeof v === 'number' ? v : toSqliteNumber(v);
                const s = sum;
                const t = s + x;
                if (Number.isFinite(t)) {
                  err += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
                }
                sum = t;
                cnt++;
              }
            }
            const outRow = out[rowIdx];
            if (outRow !== undefined) {
              const total = cleanFloat(sum + err);
              if (fnName === 'COUNT') outRow[wIdx] = cnt;
              else if (fnName === 'TOTAL') outRow[wIdx] = cnt > 0 ? total : 0;
              else if (cnt === 0) outRow[wIdx] = null;
              else
                outRow[wIdx] =
                  fnName === 'SUM' ? total : cleanFloat((sum + err) / cnt);
            }
          }
        } else {
          // RANGE mode: advance through peer groups in O(P) total
          let p = 0;
          while (p < partLen) {
            let groupEnd = p;
            while (groupEnd + 1 < partLen && keysEqual(p, groupEnd + 1))
              groupEnd++;
            for (let k = p; k <= groupEnd; k++) {
              const rIdx = partIndices[k];
              if (!arg0Fn) {
                cnt++;
              } else {
                const v =
                  arg0Src >= 0
                    ? singleTableRows
                      ? singleTableRows[rIdx][arg0Col]
                      : (getTuple(rIdx)[arg0Src]?.[arg0Col] ?? null)
                    : arg0Fn(getTuple(rIdx), undefined, getAgg(rIdx));
                if (v !== null) {
                  const x = typeof v === 'number' ? v : toSqliteNumber(v);
                  const s = sum;
                  const t = s + x;
                  if (Number.isFinite(t)) {
                    err += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
                  }
                  sum = t;
                  cnt++;
                }
              }
            }
            const total = cleanFloat(sum + err);
            const res: CellValue =
              fnName === 'COUNT'
                ? cnt
                : fnName === 'TOTAL'
                  ? cnt > 0
                    ? total
                    : 0
                  : cnt === 0
                    ? null
                    : fnName === 'SUM'
                      ? total
                      : cleanFloat((sum + err) / cnt);
            for (let k = p; k <= groupEnd; k++) {
              const outRow = out[partIndices[k]];
              if (outRow !== undefined) outRow[wIdx] = res;
            }
            p = groupEnd + 1;
          }
        }
        continue;
      }

      const arg0Vals: CellValue[] | null = arg0Fn
        ? new Array<CellValue>(partLen)
        : null;
      if (arg0Vals && arg0Fn) {
        if (arg0Src >= 0) {
          for (let p = 0; p < partLen; p++) {
            const sr = getTuple(partIndices[p])[arg0Src];
            arg0Vals[p] = sr !== null ? sr[arg0Col] : null;
          }
        } else {
          for (let p = 0; p < partLen; p++) {
            const rIdx = partIndices[p];
            arg0Vals[p] = arg0Fn(getTuple(rIdx), undefined, getAgg(rIdx));
          }
        }
      }

      if (customWinAgg && customReg && customWinArgFns) {
        const partArgVals: CellValue[][] = new Array(partLen);
        for (let p = 0; p < partLen; p++) {
          const rIdx = partIndices[p];
          const tup = getTuple(rIdx);
          const ag = getAgg(rIdx);
          partArgVals[p] = customWinArgFns.map((fn) => fn(tup, undefined, ag));
        }
        let winAcc = initCustomAggregateState(customReg, customWinAgg);
        let curStart = 0;
        let curEnd = -1;
        for (let p = 0; p < partLen; p++) {
          let fStart = 0;
          let fEnd = partLen - 1;
          if (effectiveFrame.mode === 'ROWS') {
            const s = effectiveFrame.start;
            if (s.type === 'UNBOUNDED_PRECEDING') fStart = 0;
            else if (s.type === 'CURRENT_ROW') fStart = p;
            else if (s.type === 'PRECEDING') fStart = p - s.offset;
            else if (s.type === 'FOLLOWING') fStart = p + s.offset;
            else if (s.type === 'UNBOUNDED_FOLLOWING') fStart = partLen - 1;
            const e = effectiveFrame.end;
            if (e.type === 'UNBOUNDED_FOLLOWING') fEnd = partLen - 1;
            else if (e.type === 'CURRENT_ROW') fEnd = p;
            else if (e.type === 'PRECEDING') fEnd = p - e.offset;
            else if (e.type === 'FOLLOWING') fEnd = p + e.offset;
            else if (e.type === 'UNBOUNDED_PRECEDING') fEnd = 0;
          } else {
            const s = effectiveFrame.start;
            if (s.type === 'UNBOUNDED_PRECEDING') fStart = 0;
            else if (s.type === 'CURRENT_ROW') {
              fStart = p;
              while (fStart > 0 && keysEqual(fStart - 1, p)) fStart--;
            } else if (s.type === 'UNBOUNDED_FOLLOWING') fStart = partLen - 1;
            const e = effectiveFrame.end;
            if (e.type === 'UNBOUNDED_FOLLOWING') fEnd = partLen - 1;
            else if (e.type === 'CURRENT_ROW') {
              fEnd = p;
              while (fEnd + 1 < partLen && keysEqual(p, fEnd + 1)) fEnd++;
            } else if (e.type === 'UNBOUNDED_PRECEDING') fEnd = 0;
          }
          fStart = Math.max(0, fStart);
          fEnd = Math.min(partLen - 1, fEnd);
          if (fStart > fEnd) {
            const outRow = out[partIndices[p]];
            if (outRow !== undefined) {
              outRow[wIdx] = finalizeCustomAggregateState(
                customReg,
                customWinAgg,
                initCustomAggregateState(customReg, customWinAgg),
              );
            }
            continue;
          }
          while (curEnd < fEnd) {
            curEnd++;
            winAcc = stepCustomAggregateState(
              customReg,
              customWinAgg,
              winAcc,
              partArgVals[curEnd],
            );
          }
          while (curStart < fStart) {
            winAcc = inverseCustomAggregateState(
              customReg,
              customWinAgg,
              winAcc,
              partArgVals[curStart],
            );
            curStart++;
          }
          const outRow = out[partIndices[p]];
          if (outRow !== undefined) {
            outRow[wIdx] = finalizeCustomAggregateState(
              customReg,
              customWinAgg,
              winAcc,
            );
          }
        }
        continue;
      }

      let currentRank = 1;
      let currentDenseRank = 1;

      for (let p = 0; p < partLen; p++) {
        const rowIdx = partIndices[p];
        if (p > 0 && hasOrderBy && !keysEqual(p - 1, p)) {
          currentRank = p + 1;
          currentDenseRank++;
        }

        const outRow = out[rowIdx];
        if (outRow === undefined) continue;

        if (fnName === 'RANK') {
          outRow[wIdx] = currentRank;
          continue;
        }
        if (fnName === 'DENSE_RANK') {
          outRow[wIdx] = currentDenseRank;
          continue;
        }
        if (fnName === 'NTILE') {
          const nBuckets = arg0Vals
            ? Math.max(1, Math.trunc(Number(arg0Vals[p] ?? 1)))
            : 1;
          const baseSize = Math.floor(partLen / nBuckets);
          const rem = partLen % nBuckets;
          const cutoff = rem * (baseSize + 1);
          const tile =
            p < cutoff
              ? Math.floor(p / (baseSize + 1)) + 1
              : rem + Math.floor((p - cutoff) / Math.max(1, baseSize)) + 1;
          outRow[wIdx] = Math.min(nBuckets, tile);
          continue;
        }
        if (fnName === 'LAG' || fnName === 'LEAD') {
          const offset = arg1Fn
            ? Math.trunc(
                Number(
                  arg1Fn(getTuple(rowIdx), undefined, getAgg(rowIdx)) ?? 1,
                ),
              )
            : 1;
          const targetP = fnName === 'LAG' ? p - offset : p + offset;
          if (targetP >= 0 && targetP < partLen) {
            outRow[wIdx] = arg0Vals ? arg0Vals[targetP] : null;
          } else {
            outRow[wIdx] = arg2Fn
              ? arg2Fn(getTuple(rowIdx), undefined, getAgg(rowIdx))
              : null;
          }
          continue;
        }

        // Compute frame bounds [fStart, fEnd]
        let fStart = 0;
        let fEnd = partLen - 1;
        if (effectiveFrame.mode === 'ROWS') {
          const s = effectiveFrame.start;
          if (s.type === 'UNBOUNDED_PRECEDING') fStart = 0;
          else if (s.type === 'CURRENT_ROW') fStart = p;
          else if (s.type === 'PRECEDING') fStart = p - s.offset;
          else if (s.type === 'FOLLOWING') fStart = p + s.offset;
          else if (s.type === 'UNBOUNDED_FOLLOWING') fStart = partLen - 1;

          const e = effectiveFrame.end;
          if (e.type === 'UNBOUNDED_FOLLOWING') fEnd = partLen - 1;
          else if (e.type === 'CURRENT_ROW') fEnd = p;
          else if (e.type === 'PRECEDING') fEnd = p - e.offset;
          else if (e.type === 'FOLLOWING') fEnd = p + e.offset;
          else if (e.type === 'UNBOUNDED_PRECEDING') fEnd = 0;
        } else {
          // RANGE mode: peer-aware
          const s = effectiveFrame.start;
          if (s.type === 'UNBOUNDED_PRECEDING') fStart = 0;
          else if (s.type === 'CURRENT_ROW') {
            fStart = p;
            while (fStart > 0 && keysEqual(fStart - 1, p)) fStart--;
          } else if (s.type === 'UNBOUNDED_FOLLOWING') {
            fStart = partLen - 1;
          }
          const e = effectiveFrame.end;
          if (e.type === 'UNBOUNDED_FOLLOWING') fEnd = partLen - 1;
          else if (e.type === 'CURRENT_ROW') {
            fEnd = p;
            while (fEnd + 1 < partLen && keysEqual(p, fEnd + 1)) fEnd++;
          } else if (e.type === 'UNBOUNDED_PRECEDING') {
            fEnd = 0;
          }
        }
        fStart = Math.max(0, fStart);
        fEnd = Math.min(partLen - 1, fEnd);

        if (fStart > fEnd) {
          outRow[wIdx] = fnName === 'COUNT' ? 0 : fnName === 'TOTAL' ? 0 : null;
          continue;
        }

        if (fnName === 'FIRST_VALUE') {
          outRow[wIdx] = arg0Vals ? arg0Vals[fStart] : null;
        } else if (fnName === 'LAST_VALUE') {
          outRow[wIdx] = arg0Vals ? arg0Vals[fEnd] : null;
        } else if (fnName === 'NTH_VALUE') {
          const n = arg1Fn
            ? Math.trunc(
                Number(
                  arg1Fn(getTuple(rowIdx), undefined, getAgg(rowIdx)) ?? 0,
                ),
              )
            : 0;
          const idx = fStart + n - 1;
          outRow[wIdx] =
            n >= 1 && idx <= fEnd && arg0Vals ? arg0Vals[idx] : null;
        } else if (fnName === 'COUNT') {
          if (!arg0Vals) {
            outRow[wIdx] = fEnd - fStart + 1;
          } else {
            let cnt = 0;
            for (let k = fStart; k <= fEnd; k++) {
              if (arg0Vals[k] !== null) cnt++;
            }
            outRow[wIdx] = cnt;
          }
        } else if (fnName === 'SUM' || fnName === 'AVG' || fnName === 'TOTAL') {
          let sum = 0;
          let err = 0;
          let cnt = 0;
          if (arg0Vals) {
            for (let k = fStart; k <= fEnd; k++) {
              const v = arg0Vals[k];
              if (v !== null) {
                const x = typeof v === 'number' ? v : toSqliteNumber(v);
                const s = sum;
                const t = s + x;
                if (Number.isFinite(t)) {
                  err += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
                }
                sum = t;
                cnt++;
              }
            }
          }
          const total = cleanFloat(sum + err);
          if (fnName === 'TOTAL') outRow[wIdx] = cnt > 0 ? total : 0;
          else if (cnt === 0) outRow[wIdx] = null;
          else
            outRow[wIdx] =
              fnName === 'SUM' ? total : cleanFloat((sum + err) / cnt);
        } else if (fnName === 'MIN' || fnName === 'MAX') {
          let best: CellValue = null;
          let hasBest = false;
          if (arg0Vals) {
            for (let k = fStart; k <= fEnd; k++) {
              const v = arg0Vals[k];
              if (v === null) continue;
              if (
                !hasBest ||
                (fnName === 'MIN'
                  ? compareValues(v, best) < 0
                  : compareValues(v, best) > 0)
              ) {
                best = v;
                hasBest = true;
              }
            }
          }
          outRow[wIdx] = hasBest ? best : null;
        }
      }
    }
  }
  return out;
}
