import type { CellValue, CollationName } from '../core/types';
import type { CompiledSource, RowScope, RowTuple } from '../core/types';
import { bytesToHex, compareValues } from '../core/values';
import type { Expr, WindowSpec } from '../sql/ast';
import { compileTupleExpr } from './compiler';
import { getExprCollation, type SubqueryExecutor } from './expressions';

export type WinExprNode = Extract<Expr, { kind: 'func' }> & { over: WindowSpec };

export function hasWindowFunc(expr: Expr): boolean {
  switch (expr.kind) {
    case 'func':
      if (expr.over) return true;
      return expr.args.some(hasWindowFunc);
    case 'binary':
      return hasWindowFunc(expr.left) || hasWindowFunc(expr.right) || (expr.escape ? hasWindowFunc(expr.escape) : false);
    case 'between':
      return hasWindowFunc(expr.expr) || hasWindowFunc(expr.low) || hasWindowFunc(expr.high);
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
        expr.whens.some((w) => hasWindowFunc(w.cond) || hasWindowFunc(w.then)) ||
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
  outerScope?: RowScope
): CellValue[][] {
  const numRows = rows.length;
  const numWins = winNodes.length;
  const out: CellValue[][] = new Array(numRows);
  for (let r = 0; r < numRows; r++) {
    out[r] = new Array<CellValue>(numWins).fill(null);
  }
  if (numRows === 0 || numWins === 0) return out;

  for (let wIdx = 0; wIdx < numWins; wIdx++) {
    const node = winNodes[wIdx];
    let spec = node.over;
    if (spec.refName) {
      const base = namedWindows?.get(spec.refName.toLowerCase());
      if (!base) throw new Error(`no such window: ${spec.refName}`);
      spec = {
        partitionBy: spec.partitionBy.length > 0 ? spec.partitionBy : base.partitionBy,
        orderBy: spec.orderBy.length > 0 ? spec.orderBy : base.orderBy,
        frame: spec.frame ?? base.frame,
      };
    }

    const partFns = spec.partitionBy.map((e) =>
      compileTupleExpr(e, sources, undefined, undefined, execSubquery, outerScope)
    );
    const ordSpecs = spec.orderBy.map((ord) => ({
      fn: compileTupleExpr(ord.expr, sources, undefined, undefined, execSubquery, outerScope),
      direction: ord.direction,
      collation: (ord.collation ?? (ord.nocase ? 'NOCASE' : getExprCollation(ord.expr, sources) ?? 'BINARY')) as CollationName,
    }));

    // Group row indices into partitions (fast zero-string-alloc path for 0 or 1 partition column)
    let partitionList: number[][];
    if (partFns.length === 0) {
      const all = new Array<number>(numRows);
      for (let r = 0; r < numRows; r++) all[r] = r;
      partitionList = [all];
    } else if (partFns.length === 1) {
      const pFn = partFns[0];
      const map = new Map<CellValue, number[]>();
      for (let r = 0; r < numRows; r++) {
        const entry = rows[r];
        const v = pFn(entry.tuple, undefined, entry.aggVals);
        const key: CellValue = v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v === 0 ? 0 : v;
        let bucket = map.get(key);
        if (!bucket) {
          bucket = [];
          map.set(key, bucket);
        }
        bucket.push(r);
      }
      partitionList = Array.from(map.values());
    } else {
      const partitions = new Map<string, number[]>();
      for (let r = 0; r < numRows; r++) {
        const entry = rows[r];
        let key = '';
        for (let i = 0; i < partFns.length; i++) {
          const v = partFns[i](entry.tuple, undefined, entry.aggVals);
          const seg = v === null ? 'N' : v instanceof Uint8Array ? 'B:' + bytesToHex(v) : typeof v + ':' + String(v);
          key = i === 0 ? seg : key + '\0' + seg;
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
        ? compileTupleExpr(node.args[0], sources, undefined, undefined, execSubquery, outerScope)
        : null;
    const arg1Fn =
      node.args.length > 1
        ? compileTupleExpr(node.args[1], sources, undefined, undefined, execSubquery, outerScope)
        : null;
    const arg2Fn =
      node.args.length > 2
        ? compileTupleExpr(node.args[2], sources, undefined, undefined, execSubquery, outerScope)
        : null;

    const fnName = node.name;
    const hasOrderBy = ordSpecs.length > 0;
    const effectiveFrame =
      spec.frame ??
      (hasOrderBy
        ? { mode: 'RANGE' as const, start: { type: 'UNBOUNDED_PRECEDING' as const }, end: { type: 'CURRENT_ROW' as const } }
        : { mode: 'ROWS' as const, start: { type: 'UNBOUNDED_PRECEDING' as const }, end: { type: 'UNBOUNDED_FOLLOWING' as const } });

    const isUnboundedPrecedingToCurrent =
      effectiveFrame.start.type === 'UNBOUNDED_PRECEDING' &&
      effectiveFrame.end.type === 'CURRENT_ROW';
    const isRunningPrefixAgg =
      isUnboundedPrecedingToCurrent &&
      (fnName === 'SUM' || fnName === 'AVG' || fnName === 'COUNT' || fnName === 'TOTAL');

    // Precompute order keys flat across all rows once to avoid per-partition object allocation
    let flatKey0: CellValue[] | null = null;
    let flatKey1: CellValue[] | null = null;
    if (hasOrderBy && ordSpecs.length <= 2) {
      flatKey0 = new Array<CellValue>(numRows);
      const o0 = ordSpecs[0].fn;
      for (let r = 0; r < numRows; r++) {
        flatKey0[r] = o0(rows[r].tuple, undefined, rows[r].aggVals);
      }
      if (ordSpecs.length === 2) {
        flatKey1 = new Array<CellValue>(numRows);
        const o1 = ordSpecs[1].fn;
        for (let r = 0; r < numRows; r++) {
          flatKey1[r] = o1(rows[r].tuple, undefined, rows[r].aggVals);
        }
      }
    }

    const dir0 = ordSpecs[0]?.direction === 'DESC' ? -1 : 1;
    const col0 = ordSpecs[0]?.collation ?? 'BINARY';
    const dir1 = ordSpecs[1]?.direction === 'DESC' ? -1 : 1;
    const col1 = ordSpecs[1]?.collation ?? 'BINARY';

    for (let pi = 0; pi < partitionList.length; pi++) {
      const partIndices = partitionList[pi];
      const partLen = partIndices.length;
      let ordKeys: CellValue[][] | null = null;

      if (hasOrderBy && partLen > 1) {
        if (ordSpecs.length === 1 && flatKey0) {
          const k0 = flatKey0;
          partIndices.sort((ra, rb) => {
            const cmp = compareValues(k0[ra], k0[rb], col0);
            return cmp !== 0 ? cmp * dir0 : ra - rb;
          });
        } else if (ordSpecs.length === 2 && flatKey0 && flatKey1) {
          const k0 = flatKey0;
          const k1 = flatKey1;
          partIndices.sort((ra, rb) => {
            const c0 = compareValues(k0[ra], k0[rb], col0);
            if (c0 !== 0) return c0 * dir0;
            const c1 = compareValues(k1[ra], k1[rb], col1);
            return c1 !== 0 ? c1 * dir1 : ra - rb;
          });
        } else {
          ordKeys = new Array(partLen);
          const withKeys = partIndices.map((rowIdx) => {
            const entry = rows[rowIdx];
            return {
              rowIdx,
              keys: ordSpecs.map((o) => o.fn(entry.tuple, undefined, entry.aggVals)),
            };
          });
          withKeys.sort((a, b) => {
            for (let i = 0; i < ordSpecs.length; i++) {
              const cmp = compareValues(a.keys[i], b.keys[i], ordSpecs[i].collation);
              if (cmp !== 0) return ordSpecs[i].direction === 'DESC' ? -cmp : cmp;
            }
            return a.rowIdx - b.rowIdx;
          });
          for (let p = 0; p < partLen; p++) {
            partIndices[p] = withKeys[p].rowIdx;
            ordKeys[p] = withKeys[p].keys;
          }
        }
      } else if (hasOrderBy && ordSpecs.length > 2) {
        ordKeys = [ordSpecs.map((o) => o.fn(rows[partIndices[0]].tuple, undefined, rows[partIndices[0]].aggVals))];
      }

      // Ultra-fast path for ROW_NUMBER()
      if (fnName === 'ROW_NUMBER') {
        for (let p = 0; p < partLen; p++) {
          out[partIndices[p]][wIdx] = p + 1;
        }
        continue;
      }

      const keysEqual = (p1: number, p2: number): boolean => {
        if (!hasOrderBy) return true;
        if (ordSpecs.length === 1 && flatKey0) {
          return compareValues(flatKey0[partIndices[p1]], flatKey0[partIndices[p2]], col0) === 0;
        }
        if (ordSpecs.length === 2 && flatKey0 && flatKey1) {
          const r1 = partIndices[p1];
          const r2 = partIndices[p2];
          return (
            compareValues(flatKey0[r1], flatKey0[r2], col0) === 0 &&
            compareValues(flatKey1[r1], flatKey1[r2], col1) === 0
          );
        }
        const k1 = ordKeys![p1];
        const k2 = ordKeys![p2];
        for (let i = 0; i < ordSpecs.length; i++) {
          if (compareValues(k1[i], k2[i], ordSpecs[i].collation) !== 0) return false;
        }
        return true;
      };

      const arg0Vals: CellValue[] | null = arg0Fn
        ? new Array<CellValue>(partLen)
        : null;
      if (arg0Vals && arg0Fn) {
        for (let p = 0; p < partLen; p++) {
          const rIdx = partIndices[p];
          arg0Vals[p] = arg0Fn(rows[rIdx].tuple, undefined, rows[rIdx].aggVals);
        }
      }

      // O(P) running prefix-sum fast path for UNBOUNDED PRECEDING TO CURRENT ROW
      if (isRunningPrefixAgg) {
        let sum = 0;
        let cnt = 0;
        if (effectiveFrame.mode === 'ROWS' || !hasOrderBy) {
          for (let p = 0; p < partLen; p++) {
            if (!arg0Vals) {
              cnt++;
            } else {
              const v = arg0Vals[p];
              if (v !== null) {
                sum += Number(v);
                cnt++;
              }
            }
            const rowIdx = partIndices[p];
            if (fnName === 'COUNT') out[rowIdx][wIdx] = cnt;
            else if (fnName === 'TOTAL') out[rowIdx][wIdx] = cnt > 0 ? sum : 0;
            else if (cnt === 0) out[rowIdx][wIdx] = null;
            else out[rowIdx][wIdx] = fnName === 'SUM' ? sum : sum / cnt;
          }
        } else {
          // RANGE mode: advance through peer groups in O(P) total
          let p = 0;
          while (p < partLen) {
            let groupEnd = p;
            while (groupEnd + 1 < partLen && keysEqual(p, groupEnd + 1)) groupEnd++;
            for (let k = p; k <= groupEnd; k++) {
              if (!arg0Vals) {
                cnt++;
              } else {
                const v = arg0Vals[k];
                if (v !== null) {
                  sum += Number(v);
                  cnt++;
                }
              }
            }
            const res: CellValue =
              fnName === 'COUNT'
                ? cnt
                : fnName === 'TOTAL'
                  ? cnt > 0 ? sum : 0
                  : cnt === 0
                    ? null
                    : fnName === 'SUM'
                      ? sum
                      : sum / cnt;
            for (let k = p; k <= groupEnd; k++) {
              out[partIndices[k]][wIdx] = res;
            }
            p = groupEnd + 1;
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

        if (fnName === 'RANK') {
          out[rowIdx][wIdx] = currentRank;
          continue;
        }
        if (fnName === 'DENSE_RANK') {
          out[rowIdx][wIdx] = currentDenseRank;
          continue;
        }
        if (fnName === 'NTILE') {
          const nBuckets = arg0Vals ? Math.max(1, Math.trunc(Number(arg0Vals[p] ?? 1))) : 1;
          const baseSize = Math.floor(partLen / nBuckets);
          const rem = partLen % nBuckets;
          const cutoff = rem * (baseSize + 1);
          const tile = p < cutoff
            ? Math.floor(p / (baseSize + 1)) + 1
            : rem + Math.floor((p - cutoff) / Math.max(1, baseSize)) + 1;
          out[rowIdx][wIdx] = Math.min(nBuckets, tile);
          continue;
        }
        if (fnName === 'LAG' || fnName === 'LEAD') {
          const offset = arg1Fn ? Math.trunc(Number(arg1Fn(rows[rowIdx].tuple, undefined, rows[rowIdx].aggVals) ?? 1)) : 1;
          const targetP = fnName === 'LAG' ? p - offset : p + offset;
          if (targetP >= 0 && targetP < partLen) {
            out[rowIdx][wIdx] = arg0Vals ? arg0Vals[targetP] : null;
          } else {
            out[rowIdx][wIdx] = arg2Fn ? arg2Fn(rows[rowIdx].tuple, undefined, rows[rowIdx].aggVals) : null;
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
          out[rowIdx][wIdx] = fnName === 'COUNT' ? 0 : fnName === 'TOTAL' ? 0 : null;
          continue;
        }

        if (fnName === 'FIRST_VALUE') {
          out[rowIdx][wIdx] = arg0Vals ? arg0Vals[fStart] : null;
        } else if (fnName === 'LAST_VALUE') {
          out[rowIdx][wIdx] = arg0Vals ? arg0Vals[fEnd] : null;
        } else if (fnName === 'NTH_VALUE') {
          const n = arg1Fn ? Math.trunc(Number(arg1Fn(rows[rowIdx].tuple, undefined, rows[rowIdx].aggVals) ?? 0)) : 0;
          const idx = fStart + n - 1;
          out[rowIdx][wIdx] = n >= 1 && idx <= fEnd && arg0Vals ? arg0Vals[idx] : null;
        } else if (fnName === 'COUNT') {
          if (!arg0Vals) {
            out[rowIdx][wIdx] = fEnd - fStart + 1;
          } else {
            let cnt = 0;
            for (let k = fStart; k <= fEnd; k++) {
              if (arg0Vals[k] !== null) cnt++;
            }
            out[rowIdx][wIdx] = cnt;
          }
        } else if (fnName === 'SUM' || fnName === 'AVG' || fnName === 'TOTAL') {
          let sum = 0;
          let cnt = 0;
          if (arg0Vals) {
            for (let k = fStart; k <= fEnd; k++) {
              const v = arg0Vals[k];
              if (v !== null) {
                sum += Number(v);
                cnt++;
              }
            }
          }
          if (fnName === 'TOTAL') out[rowIdx][wIdx] = cnt > 0 ? sum : 0;
          else if (cnt === 0) out[rowIdx][wIdx] = null;
          else out[rowIdx][wIdx] = fnName === 'SUM' ? sum : sum / cnt;
        } else if (fnName === 'MIN' || fnName === 'MAX') {
          let best: CellValue = null;
          let hasBest = false;
          if (arg0Vals) {
            for (let k = fStart; k <= fEnd; k++) {
              const v = arg0Vals[k];
              if (v === null) continue;
              if (!hasBest || (fnName === 'MIN' ? compareValues(v, best) < 0 : compareValues(v, best) > 0)) {
                best = v;
                hasBest = true;
              }
            }
          }
          out[rowIdx][wIdx] = hasBest ? best : null;
        }
      }
    }
  }
  return out;
}
