import type {
  CellValue,
  CompiledExprFn,
  CompiledSource,
  RowScope,
  RowTuple,
} from '../core/types';
import {
  castSqliteValue,
  cleanFloat,
  compareValues,
  evalRowValueCompare,
  fromInt64,
  isTruthy,
  sqliteBitShiftLeft,
  sqliteBitShiftRight,
  toInt64,
  toSqliteNumber,
} from '../core/values';
import type { Expr } from '../sql/ast';
import { getActiveCustomRegistry } from './customFunctions';
import {
  type AggExprNode,
  buildRowScope,
  collectExprSources,
  evalExpr,
  getExprCollation,
  isAggregateFunc,
  isConstantExpr,
  lookupColumn,
  resolveColumnRef,
  resolveComparisonCollation,
  type SubqueryExecutor,
  subqueryNeedsOuter,
} from './expressions';
import { evalJsonArrow } from './jsonFunctions';
import { evalScalarFunc, globMatch, likeMatch } from './scalarFunctions';
import type { WinExprNode } from './windows';

export type RowNumFn = (row: CellValue[]) => number | null;

function asciiCaseFoldLength(s: string, isUpper: boolean): number {
  const len = s.length;
  for (let i = 0; i < len; i++) {
    if (s.charCodeAt(i) >= 128) {
      return isUpper ? s.toUpperCase().length : s.toLowerCase().length;
    }
  }
  return len;
}

export function compileRowArithNode(
  expr: Expr,
  srcIdx: number,
  sources: CompiledSource[],
): RowNumFn | null {
  if (expr.kind === 'literal') {
    if (typeof expr.value !== 'number') return null;
    const v = expr.value;
    return () => v;
  }
  if (expr.kind === 'column') {
    const ref = resolveColumnRef(expr.table, expr.name, sources);
    if (ref?.kind !== 'source' || ref.srcIdx !== srcIdx) return null;
    const ci = ref.colIdx;
    return (row) => {
      const v = row[ci];
      return v === null ? null : typeof v === 'number' ? v : toSqliteNumber(v);
    };
  }
  if (expr.kind === 'unary' && (expr.op === '-' || expr.op === '+')) {
    const inner = compileRowArithNode(expr.expr, srcIdx, sources);
    if (!inner) return null;
    if (expr.op === '+') return inner;
    return (row) => {
      const v = inner(row);
      return v === null ? null : -v;
    };
  }
  if (
    expr.kind === 'binary' &&
    (expr.op === '+' || expr.op === '-' || expr.op === '*' || expr.op === '/')
  ) {
    const op = expr.op;
    // Ultra-fast pattern: (((colA * colB) * (k - colC)) / k1) * k2
    if (
      op === '*' &&
      expr.right.kind === 'literal' &&
      typeof expr.right.value === 'number' &&
      expr.left.kind === 'binary' &&
      expr.left.op === '/' &&
      expr.left.right.kind === 'literal' &&
      typeof expr.left.right.value === 'number' &&
      expr.left.right.value !== 0
    ) {
      const k2 = expr.right.value;
      const invK1 = 1 / expr.left.right.value;
      const inner = compileRowArithNode(expr.left.left, srcIdx, sources);
      if (inner) {
        return (row) => {
          const v = inner(row);
          return v === null ? null : v * invK1 * k2;
        };
      }
    }
    // Ultra-fast pattern: (colA * colB) * (k - colC)
    if (
      op === '*' &&
      expr.left.kind === 'binary' &&
      expr.left.op === '*' &&
      expr.left.left.kind === 'column' &&
      expr.left.right.kind === 'column' &&
      expr.right.kind === 'binary' &&
      expr.right.op === '-' &&
      expr.right.left.kind === 'literal' &&
      typeof expr.right.left.value === 'number' &&
      expr.right.right.kind === 'column'
    ) {
      const rA = resolveColumnRef(
        expr.left.left.table,
        expr.left.left.name,
        sources,
      );
      const rB = resolveColumnRef(
        expr.left.right.table,
        expr.left.right.name,
        sources,
      );
      const rC = resolveColumnRef(
        expr.right.right.table,
        expr.right.right.name,
        sources,
      );
      if (
        rA?.kind === 'source' &&
        rA.srcIdx === srcIdx &&
        rB?.kind === 'source' &&
        rB.srcIdx === srcIdx &&
        rC?.kind === 'source' &&
        rC.srcIdx === srcIdx
      ) {
        const cA = rA.colIdx,
          cB = rB.colIdx,
          cC = rC.colIdx,
          k = expr.right.left.value;
        return (row) => {
          const a = row[cA];
          const b = row[cB];
          const c = row[cC];
          if (a === null || b === null || c === null) return null;
          const na = typeof a === 'number' ? a : toSqliteNumber(a);
          const nb = typeof b === 'number' ? b : toSqliteNumber(b);
          const nc = typeof c === 'number' ? c : toSqliteNumber(c);
          return na * nb * (k - nc);
        };
      }
    }
    const lFn = compileRowArithNode(expr.left, srcIdx, sources);
    const rFn = compileRowArithNode(expr.right, srcIdx, sources);
    if (!lFn || !rFn) return null;
    if (op === '+')
      return (row) => {
        const l = lFn(row);
        const r = rFn(row);
        return l === null || r === null ? null : l + r;
      };
    if (op === '-')
      return (row) => {
        const l = lFn(row);
        const r = rFn(row);
        return l === null || r === null ? null : l - r;
      };
    if (op === '*')
      return (row) => {
        const l = lFn(row);
        const r = rFn(row);
        return l === null || r === null ? null : l * r;
      };
    return (row) => {
      const l = lFn(row);
      const r = rFn(row);
      return l === null || r === null || r === 0 ? null : l / r;
    };
  }
  if (
    expr.kind === 'case' &&
    !expr.baseExpr &&
    expr.whens.length === 1 &&
    expr.elseExpr
  ) {
    const cond = expr.whens[0].cond;
    if (
      cond.kind === 'binary' &&
      (cond.op === '=' ||
        cond.op === '!=' ||
        cond.op === '<>' ||
        cond.op === '>' ||
        cond.op === '>=' ||
        cond.op === '<' ||
        cond.op === '<=') &&
      cond.left.kind === 'column' &&
      cond.right.kind === 'literal' &&
      typeof cond.right.value === 'number' &&
      resolveComparisonCollation(cond.left, cond.right, sources) === 'BINARY'
    ) {
      const ref = resolveColumnRef(cond.left.table, cond.left.name, sources);
      if (ref && ref.kind === 'source' && ref.srcIdx === srcIdx) {
        const thenFn = compileRowArithNode(expr.whens[0].then, srcIdx, sources);
        const elseFn = compileRowArithNode(expr.elseExpr, srcIdx, sources);
        if (thenFn && elseFn) {
          const ci = ref.colIdx;
          const rv = cond.right.value;
          const cop = cond.op;
          if (cop === '=') {
            return (row) => {
              const cv = row[ci];
              const hit =
                typeof cv === 'number'
                  ? cv === rv
                  : cv !== null && compareValues(cv, rv, 'BINARY') === 0;
              return hit ? thenFn(row) : elseFn(row);
            };
          }
          if (cop === '!=' || cop === '<>') {
            return (row) => {
              const cv = row[ci];
              const hit =
                typeof cv === 'number'
                  ? cv !== rv
                  : cv !== null && compareValues(cv, rv, 'BINARY') !== 0;
              return hit ? thenFn(row) : elseFn(row);
            };
          }
          if (cop === '>') {
            return (row) => {
              const cv = row[ci];
              const hit =
                typeof cv === 'number'
                  ? cv > rv
                  : cv !== null && compareValues(cv, rv, 'BINARY') > 0;
              return hit ? thenFn(row) : elseFn(row);
            };
          }
          if (cop === '>=') {
            return (row) => {
              const cv = row[ci];
              const hit =
                typeof cv === 'number'
                  ? cv >= rv
                  : cv !== null && compareValues(cv, rv, 'BINARY') >= 0;
              return hit ? thenFn(row) : elseFn(row);
            };
          }
          if (cop === '<') {
            return (row) => {
              const cv = row[ci];
              const hit =
                typeof cv === 'number'
                  ? cv < rv
                  : cv !== null && compareValues(cv, rv, 'BINARY') < 0;
              return hit ? thenFn(row) : elseFn(row);
            };
          }
          return (row) => {
            const cv = row[ci];
            const hit =
              typeof cv === 'number'
                ? cv <= rv
                : cv !== null && compareValues(cv, rv, 'BINARY') <= 0;
            return hit ? thenFn(row) : elseFn(row);
          };
        }
      }
    }
  }
  return null;
}

export function tryCompileSingleSourceRowArith(
  expr: Expr,
  sources: CompiledSource[],
  raw = false,
): { srcIdx: number; rowFn: RowNumFn } | null {
  if (
    expr.kind === 'func' &&
    expr.name === 'LENGTH' &&
    expr.args.length === 1
  ) {
    const customReg = getActiveCustomRegistry();
    if (!customReg?.findScalar('LENGTH', 1)) {
      const arg0 = expr.args[0];
      if (arg0.kind === 'column') {
        const ref = resolveColumnRef(arg0.table, arg0.name, sources);
        if (ref && ref.kind === 'source') {
          const ci = ref.colIdx;
          return {
            srcIdx: ref.srcIdx,
            rowFn: (row) => {
              const v = row[ci];
              if (v === null) return null;
              if (typeof v === 'string') return v.length;
              if (v instanceof Uint8Array) return v.byteLength;
              return String(v).length;
            },
          };
        }
      } else if (
        arg0.kind === 'func' &&
        (arg0.name === 'UPPER' || arg0.name === 'LOWER') &&
        arg0.args.length === 1 &&
        arg0.args[0].kind === 'column' &&
        !customReg?.findScalar(arg0.name, 1)
      ) {
        const ref = resolveColumnRef(
          arg0.args[0].table,
          arg0.args[0].name,
          sources,
        );
        if (ref && ref.kind === 'source') {
          const ci = ref.colIdx;
          const isUpper = arg0.name === 'UPPER';
          return {
            srcIdx: ref.srcIdx,
            rowFn: (row) => {
              const v = row[ci];
              if (v === null) return null;
              const s = typeof v === 'string' ? v : String(v);
              return asciiCaseFoldLength(s, isUpper);
            },
          };
        }
      }
    }
    return null;
  }
  if (
    expr.kind !== 'case' &&
    (expr.kind !== 'binary' || !['+', '-', '*', '/'].includes(expr.op))
  ) {
    return null;
  }
  const refs = collectExprSources(expr, sources);
  if (refs.size !== 1) return null;
  const [srcIdx] = refs;
  if (srcIdx < 0) return null;
  const rawFn = compileRowArithNode(expr, srcIdx, sources);
  if (!rawFn) return null;
  if (raw) return { srcIdx, rowFn: rawFn };
  const rowFn: RowNumFn = (row) => {
    const v = rawFn(row);
    return v === null ? null : cleanFloat(v);
  };
  return { srcIdx, rowFn };
}

export function compileTupleExpr(
  expr: Expr,
  sources: CompiledSource[],
  outputAliases?: Map<string, number>,
  aggSlotMap?: Map<AggExprNode, number>,
  execSubquery?: SubqueryExecutor,
  outerScope?: RowScope,
  winSlotMap?: Map<WinExprNode, number>,
): CompiledExprFn {
  if (isConstantExpr(expr)) {
    const constVal = evalExpr(expr, {}, undefined, execSubquery);
    return () => constVal;
  }

  switch (expr.kind) {
    case 'literal': {
      const v = expr.value;
      return () => v;
    }

    case 'star':
      return () => 1;

    case 'subquery': {
      if (!execSubquery) return () => null;
      if (
        subqueryNeedsOuter(
          expr.query,
          sources,
          !!outerScope,
          execSubquery.resolveSourceCols,
        )
      ) {
        const q = expr.query;
        return (t) => {
          const scope = buildRowScope(sources, t, outerScope);
          const res = execSubquery(q, scope);
          return res.values[0]?.[0] ?? null;
        };
      }
      const res = execSubquery(expr.query, outerScope);
      const val = res.values[0]?.[0] ?? null;
      return () => val;
    }

    case 'exists': {
      if (!execSubquery) return () => 0;
      if (
        subqueryNeedsOuter(
          expr.query,
          sources,
          !!outerScope,
          execSubquery.resolveSourceCols,
        )
      ) {
        const q = expr.query;
        return (t) => {
          const scope = buildRowScope(sources, t, outerScope);
          const res = execSubquery(q, scope);
          return res.values.length > 0 ? 1 : 0;
        };
      }
      const res = execSubquery(expr.query, outerScope);
      const val = res.values.length > 0 ? 1 : 0;
      return () => val;
    }

    case 'inSubquery': {
      const neg = expr.negated;
      if (!execSubquery) return () => (neg ? 1 : 0);
      if (expr.expr.kind === 'rowValue') {
        const lhsFns = expr.expr.items.map((it) =>
          compileTupleExpr(
            it,
            sources,
            outputAliases,
            aggSlotMap,
            execSubquery,
            outerScope,
          ),
        );
        const lhsCollations = expr.expr.items.map(
          (it) => getExprCollation(it, sources) ?? 'BINARY',
        );
        if (
          subqueryNeedsOuter(
            expr.query,
            sources,
            !!outerScope,
            execSubquery.resolveSourceCols,
          )
        ) {
          const q = expr.query;
          return (t, o, a) => {
            const scope = buildRowScope(sources, t, outerScope);
            const res = execSubquery(q, scope);
            if (res.values.length === 0) return neg ? 1 : 0;
            const lhs = lhsFns.map((fn) => fn(t, o, a));
            let hasNull = false;
            for (let i = 0; i < res.values.length; i++) {
              const cmp = evalRowValueCompare(
                '=',
                lhs,
                res.values[i],
                lhsCollations,
              );
              if (cmp === 1) return neg ? 0 : 1;
              if (cmp === null) hasNull = true;
            }
            if (hasNull) return null;
            return neg ? 1 : 0;
          };
        }
        const res = execSubquery(expr.query, outerScope);
        if (res.values.length === 0) return () => (neg ? 1 : 0);
        return (t, o, a) => {
          const lhs = lhsFns.map((fn) => fn(t, o, a));
          let hasNull = false;
          for (let i = 0; i < res.values.length; i++) {
            const cmp = evalRowValueCompare(
              '=',
              lhs,
              res.values[i],
              lhsCollations,
            );
            if (cmp === 1) return neg ? 0 : 1;
            if (cmp === null) hasNull = true;
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const valFn = compileTupleExpr(
        expr.expr,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      const valCollation = getExprCollation(expr.expr, sources) ?? 'BINARY';
      if (
        subqueryNeedsOuter(
          expr.query,
          sources,
          !!outerScope,
          execSubquery.resolveSourceCols,
        )
      ) {
        const q = expr.query;
        return (t, o, a) => {
          const scope = buildRowScope(sources, t, outerScope);
          const res = execSubquery(q, scope);
          if (res.values.length === 0) return neg ? 1 : 0;
          const v = valFn(t, o, a);
          if (v === null) return null;
          let hasNull = false;
          for (let i = 0; i < res.values.length; i++) {
            const cv = res.values[i][0];
            if (cv === null || cv === undefined) {
              hasNull = true;
            } else if (compareValues(v, cv, valCollation) === 0) {
              return neg ? 0 : 1;
            }
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const res = execSubquery(expr.query, outerScope);
      if (res.values.length === 0) return () => (neg ? 1 : 0);
      if (valCollation !== 'BINARY') {
        const vals = res.values.map((r) => r[0]);
        return (t, o, a) => {
          const v = valFn(t, o, a);
          if (v === null) return null;
          let hasNull = false;
          for (let i = 0; i < vals.length; i++) {
            const cv = vals[i];
            if (cv === null || cv === undefined) hasNull = true;
            else if (compareValues(v, cv, valCollation) === 0)
              return neg ? 0 : 1;
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const valueSet = new Set<CellValue>();
      let hasNull = false;
      for (let i = 0; i < res.values.length; i++) {
        const cv = res.values[i][0];
        if (cv === null || cv === undefined) hasNull = true;
        else valueSet.add(cv);
      }
      return (t, o, a) => {
        const v = valFn(t, o, a);
        if (v === null) return null;
        if (valueSet.has(v)) return neg ? 0 : 1;
        if (hasNull) return null;
        return neg ? 1 : 0;
      };
    }

    case 'column': {
      const ref = resolveColumnRef(
        expr.table,
        expr.name,
        sources,
        outputAliases,
      );
      if (!ref) {
        if (outerScope) {
          const outerVal = lookupColumn(outerScope, expr.table, expr.name);
          return () => outerVal;
        }
        return () => null;
      }
      if (ref.kind === 'output') {
        const oi = ref.outIdx;
        return (_t, outVals) => (outVals ? outVals[oi] : null);
      }
      const si = ref.srcIdx;
      const ci = ref.colIdx;
      return (tuple) => {
        const row = tuple[si];
        return row !== null ? row[ci] : null;
      };
    }

    case 'unary': {
      const inner = compileTupleExpr(
        expr.expr,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      if (expr.op === 'NOT') {
        return (t, o, a) => {
          const v = inner(t, o, a);
          return v === null ? null : isTruthy(v) ? 0 : 1;
        };
      }
      if (expr.op === '~') {
        return (t, o, a) => {
          const v = inner(t, o, a);
          return v === null ? null : fromInt64(~toInt64(v));
        };
      }
      if (expr.op === '+') {
        return inner;
      }
      return (t, o, a) => {
        const v = inner(t, o, a);
        if (v === null) return null;
        if (typeof v === 'bigint') return -v;
        const num = typeof v === 'number' ? v : toSqliteNumber(v);
        return num === 0 ? 0 : -num;
      };
    }

    case 'isNull': {
      const inner = compileTupleExpr(
        expr.expr,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      const neg = expr.negated;
      return (t, o, a) => {
        const isN = inner(t, o, a) === null;
        return (neg ? !isN : isN) ? 1 : 0;
      };
    }

    case 'between': {
      const valFn = compileTupleExpr(
        expr.expr,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      const loFn = compileTupleExpr(
        expr.low,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      const hiFn = compileTupleExpr(
        expr.high,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      const loCollation = resolveComparisonCollation(
        expr.expr,
        expr.low,
        sources,
      );
      const hiCollation = resolveComparisonCollation(
        expr.expr,
        expr.high,
        sources,
      );
      const neg = expr.negated;
      return (t, o, a) => {
        const v = valFn(t, o, a);
        const lo = loFn(t, o, a);
        const hi = hiFn(t, o, a);
        if (v === null || lo === null || hi === null) return null;
        const inRange =
          compareValues(v, lo, loCollation) >= 0 &&
          compareValues(v, hi, hiCollation) <= 0;
        return (neg ? !inRange : inRange) ? 1 : 0;
      };
    }

    case 'inList': {
      const neg = expr.negated;
      if (expr.expr.kind === 'rowValue') {
        const lhsFns = expr.expr.items.map((it) =>
          compileTupleExpr(
            it,
            sources,
            outputAliases,
            aggSlotMap,
            execSubquery,
            outerScope,
          ),
        );
        const listTupleFns = expr.list.map((cand) => {
          if (cand.kind === 'rowValue') {
            const cFns = cand.items.map((it) =>
              compileTupleExpr(
                it,
                sources,
                outputAliases,
                aggSlotMap,
                execSubquery,
                outerScope,
              ),
            );
            return (t: RowTuple, o?: CellValue[], a?: CellValue[]) =>
              cFns.map((fn) => fn(t, o, a));
          }
          const fn = compileTupleExpr(
            cand,
            sources,
            outputAliases,
            aggSlotMap,
            execSubquery,
            outerScope,
          );
          return (t: RowTuple, o?: CellValue[], a?: CellValue[]) => [
            fn(t, o, a),
          ];
        });
        const lhsCollations = expr.expr.items.map(
          (it) => getExprCollation(it, sources) ?? 'BINARY',
        );
        if (listTupleFns.length === 0) return () => (neg ? 1 : 0);
        return (t, o, a) => {
          const lhs = lhsFns.map((fn) => fn(t, o, a));
          let hasNull = false;
          for (let i = 0; i < listTupleFns.length; i++) {
            const cmp = evalRowValueCompare(
              '=',
              lhs,
              listTupleFns[i](t, o, a),
              lhsCollations,
            );
            if (cmp === 1) return neg ? 0 : 1;
            if (cmp === null) hasNull = true;
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const valFn = compileTupleExpr(
        expr.expr,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      if (expr.list.length === 0) return () => (neg ? 1 : 0);
      const exprCollation = getExprCollation(expr.expr, sources) ?? 'BINARY';
      if (
        exprCollation === 'BINARY' &&
        expr.list.every(
          (it) =>
            isConstantExpr(it) &&
            (getExprCollation(it, sources) ?? 'BINARY') === 'BINARY',
        )
      ) {
        const valueSet = new Set<CellValue>();
        let hasNull = false;
        for (let i = 0; i < expr.list.length; i++) {
          const iv = evalExpr(expr.list[i], {}, undefined, execSubquery);
          if (iv === null) hasNull = true;
          else valueSet.add(iv === 0 ? 0 : iv);
        }
        return (t, o, a) => {
          const v = valFn(t, o, a);
          if (v === null) return null;
          if (valueSet.has(v === 0 ? 0 : v)) return neg ? 0 : 1;
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const listFns = expr.list.map((i) => ({
        fn: compileTupleExpr(
          i,
          sources,
          outputAliases,
          aggSlotMap,
          execSubquery,
          outerScope,
        ),
        collation: resolveComparisonCollation(expr.expr, i, sources),
      }));
      return (t, o, a) => {
        const v = valFn(t, o, a);
        if (v === null) return null;
        let hasNull = false;
        for (let i = 0; i < listFns.length; i++) {
          const iv = listFns[i].fn(t, o, a);
          if (iv === null) {
            hasNull = true;
          } else if (compareValues(v, iv, listFns[i].collation) === 0) {
            return neg ? 0 : 1;
          }
        }
        if (hasNull) return null;
        return neg ? 1 : 0;
      };
    }

    case 'binary': {
      const op = expr.op;
      if (expr.left.kind === 'rowValue' || expr.right.kind === 'rowValue') {
        const compileTupleSide = (
          side: Expr,
        ): ((t: RowTuple, o?: CellValue[], a?: CellValue[]) => CellValue[]) => {
          if (side.kind === 'rowValue') {
            const fns = side.items.map((it) =>
              compileTupleExpr(
                it,
                sources,
                outputAliases,
                aggSlotMap,
                execSubquery,
                outerScope,
              ),
            );
            return (t, o, a) => fns.map((fn) => fn(t, o, a));
          }
          if (side.kind === 'subquery' && execSubquery) {
            const q = side.query;
            const width =
              expr.left.kind === 'rowValue'
                ? expr.left.items.length
                : expr.right.kind === 'rowValue'
                  ? expr.right.items.length
                  : 1;
            if (
              subqueryNeedsOuter(
                q,
                sources,
                !!outerScope,
                execSubquery.resolveSourceCols,
              )
            ) {
              return (t) => {
                const scope = buildRowScope(sources, t, outerScope);
                const res = execSubquery(q, scope);
                return res.values[0] ?? new Array(width).fill(null);
              };
            }
            const res = execSubquery(q, outerScope);
            const rowVals = res.values[0] ?? new Array(width).fill(null);
            return () => rowVals;
          }
          const fn = compileTupleExpr(
            side,
            sources,
            outputAliases,
            aggSlotMap,
            execSubquery,
            outerScope,
          );
          return (t, o, a) => [fn(t, o, a)];
        };
        const leftTupleFn = compileTupleSide(expr.left);
        const rightTupleFn = compileTupleSide(expr.right);
        const leftItems =
          expr.left.kind === 'rowValue' ? expr.left.items : [expr.left];
        const rightItems =
          expr.right.kind === 'rowValue' ? expr.right.items : [expr.right];
        const collations = leftItems.map((li, idx) =>
          resolveComparisonCollation(li, rightItems[idx] ?? li, sources),
        );
        return (t, o, a) =>
          evalRowValueCompare(
            op,
            leftTupleFn(t, o, a),
            rightTupleFn(t, o, a),
            collations,
          );
      }
      const leftFn = compileTupleExpr(
        expr.left,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      const rightFn = compileTupleExpr(
        expr.right,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      if (op === 'AND') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          if (l !== null && !isTruthy(l)) return 0;
          const r = rightFn(t, o, a);
          if (r !== null && !isTruthy(r)) return 0;
          if (l === null || r === null) return null;
          return 1;
        };
      }
      if (op === 'OR') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          if (isTruthy(l)) return 1;
          const r = rightFn(t, o, a);
          if (isTruthy(r)) return 1;
          if (l === null || r === null) return null;
          return 0;
        };
      }
      if (op === 'LIKE' || op === 'NOT LIKE') {
        const negated = op === 'NOT LIKE';
        if (!expr.escape && isConstantExpr(expr.right)) {
          const patVal = evalExpr(expr.right, {}, undefined, execSubquery);
          if (patVal === null) return () => null;
          const pat = String(patVal);
          const hasUnderscore = pat.indexOf('_') !== -1;
          if (!hasUnderscore) {
            // Ultra-fast paths for %needle%, prefix%, %suffix, and exact literal
            if (pat === '%' || pat === '%%') {
              return (t, o, a) => {
                const l = leftFn(t, o, a);
                if (l === null) return null;
                return negated ? 0 : 1;
              };
            }
            if (pat.startsWith('%') && pat.endsWith('%') && pat.length >= 2) {
              const inner = pat.slice(1, -1);
              if (inner.indexOf('%') === -1) {
                if (inner.length === 1) {
                  const lo = inner.toLowerCase();
                  const hi = inner.toUpperCase();
                  if (lo !== hi) {
                    return (t, o, a) => {
                      const l = leftFn(t, o, a);
                      if (l === null) return null;
                      const s = typeof l === 'string' ? l : String(l);
                      const matched =
                        s.indexOf(lo) !== -1 || s.indexOf(hi) !== -1;
                      return (negated ? !matched : matched) ? 1 : 0;
                    };
                  }
                  return (t, o, a) => {
                    const l = leftFn(t, o, a);
                    if (l === null) return null;
                    const s = typeof l === 'string' ? l : String(l);
                    const matched = s.indexOf(lo) !== -1;
                    return (negated ? !matched : matched) ? 1 : 0;
                  };
                }
                const needle = inner.toLowerCase();
                return (t, o, a) => {
                  const l = leftFn(t, o, a);
                  if (l === null) return null;
                  const s = typeof l === 'string' ? l : String(l);
                  const matched = s.toLowerCase().indexOf(needle) !== -1;
                  return (negated ? !matched : matched) ? 1 : 0;
                };
              }
            } else if (
              pat.endsWith('%') &&
              pat.indexOf('%') === pat.length - 1
            ) {
              const prefix = pat.slice(0, -1).toLowerCase();
              return (t, o, a) => {
                const l = leftFn(t, o, a);
                if (l === null) return null;
                const matched = String(l).toLowerCase().startsWith(prefix);
                return (negated ? !matched : matched) ? 1 : 0;
              };
            } else if (pat.startsWith('%') && pat.indexOf('%', 1) === -1) {
              const suffix = pat.slice(1).toLowerCase();
              return (t, o, a) => {
                const l = leftFn(t, o, a);
                if (l === null) return null;
                const matched = String(l).toLowerCase().endsWith(suffix);
                return (negated ? !matched : matched) ? 1 : 0;
              };
            }
          }
          // Precompile RegExp once for any other constant LIKE pattern
          const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(
            '^' + escaped.replace(/%/g, '[\\s\\S]*').replace(/_/g, '.') + '$',
            'i',
          );
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            if (l === null) return null;
            const matched = re.test(String(l));
            return (negated ? !matched : matched) ? 1 : 0;
          };
        }
        const escapeFn = expr.escape
          ? compileTupleExpr(
              expr.escape,
              sources,
              outputAliases,
              aggSlotMap,
              execSubquery,
              outerScope,
            )
          : null;
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          const esc = escapeFn ? escapeFn(t, o, a) : undefined;
          if (escapeFn && esc === null) return null;
          const matched = likeMatch(l, r, esc);
          return (negated ? !matched : matched) ? 1 : 0;
        };
      }
      if (op === 'GLOB' || op === 'NOT GLOB') {
        const negated = op === 'NOT GLOB';
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          const matched = globMatch(l, r);
          return (negated ? !matched : matched) ? 1 : 0;
        };
      }
      if (op === 'REGEXP' || op === 'NOT REGEXP') {
        const negated = op === 'NOT REGEXP';
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          const matched = new RegExp(String(r)).test(String(l));
          return (negated ? !matched : matched) ? 1 : 0;
        };
      }
      if (op === '||') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          return l === null || r === null ? null : `${l}${r}`;
        };
      }
      if (op === '->' || op === '->>') {
        const extractText = op === '->>';
        return (t, o, a) =>
          evalJsonArrow(leftFn(t, o, a), rightFn(t, o, a), extractText);
      }
      if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
        if (!outputAliases) {
          const singleArith = tryCompileSingleSourceRowArith(expr, sources);
          if (singleArith) {
            const si = singleArith.srcIdx;
            const rFn = singleArith.rowFn;
            return (t) => {
              const row = t[si];
              return row === null ? null : rFn(row);
            };
          }
        }
        const lColRef =
          expr.left.kind === 'column'
            ? resolveColumnRef(
                expr.left.table,
                expr.left.name,
                sources,
                outputAliases,
              )
            : null;
        const rColRef =
          expr.right.kind === 'column'
            ? resolveColumnRef(
                expr.right.table,
                expr.right.name,
                sources,
                outputAliases,
              )
            : null;

        // Fast path: col op col (e.g. UnitPrice * Quantity)
        if (lColRef?.kind === 'source' && rColRef?.kind === 'source') {
          const ls = lColRef.srcIdx,
            lc = lColRef.colIdx;
          const rs = rColRef.srcIdx,
            rc = rColRef.colIdx;
          if (op === '*') {
            return (t) => {
              const lr = t[ls];
              const rr = t[rs];
              if (lr === null || rr === null) return null;
              const l = lr[lc];
              const r = rr[rc];
              if (l === null || r === null) return null;
              return cleanFloat(
                (typeof l === 'number' ? l : toSqliteNumber(l)) *
                  (typeof r === 'number' ? r : toSqliteNumber(r)),
              );
            };
          }
          if (op === '+') {
            return (t) => {
              const lr = t[ls];
              const rr = t[rs];
              if (lr === null || rr === null) return null;
              const l = lr[lc];
              const r = rr[rc];
              if (l === null || r === null) return null;
              return cleanFloat(
                (typeof l === 'number' ? l : toSqliteNumber(l)) +
                  (typeof r === 'number' ? r : toSqliteNumber(r)),
              );
            };
          }
          if (op === '-') {
            return (t) => {
              const lr = t[ls];
              const rr = t[rs];
              if (lr === null || rr === null) return null;
              const l = lr[lc];
              const r = rr[rc];
              if (l === null || r === null) return null;
              return cleanFloat(
                (typeof l === 'number' ? l : toSqliteNumber(l)) -
                  (typeof r === 'number' ? r : toSqliteNumber(r)),
              );
            };
          }
        }

        // Fast path: literalNum op col (e.g. 1 - Discount)
        if (
          expr.left.kind === 'literal' &&
          typeof expr.left.value === 'number' &&
          rColRef?.kind === 'source'
        ) {
          const lv = expr.left.value;
          const rs = rColRef.srcIdx,
            rc = rColRef.colIdx;
          if (op === '-') {
            return (t) => {
              const rr = t[rs];
              if (rr === null) return null;
              const r = rr[rc];
              return r === null
                ? null
                : cleanFloat(
                    lv - (typeof r === 'number' ? r : toSqliteNumber(r)),
                  );
            };
          }
          if (op === '*') {
            return (t) => {
              const rr = t[rs];
              if (rr === null) return null;
              const r = rr[rc];
              return r === null
                ? null
                : cleanFloat(
                    lv * (typeof r === 'number' ? r : toSqliteNumber(r)),
                  );
            };
          }
        }

        // Fast path: expr op literalNum (e.g. expr / 100, expr * 100)
        if (
          expr.right.kind === 'literal' &&
          typeof expr.right.value === 'number'
        ) {
          const rv = expr.right.value;
          if (op === '*') {
            return (t, o, a) => {
              const l = leftFn(t, o, a);
              return l === null
                ? null
                : cleanFloat(
                    (typeof l === 'number' ? l : toSqliteNumber(l)) * rv,
                  );
            };
          }
          if (op === '/') {
            if (rv === 0) return () => null;
            const inv = 1 / rv;
            return (t, o, a) => {
              const l = leftFn(t, o, a);
              return l === null
                ? null
                : cleanFloat(
                    (typeof l === 'number' ? l : toSqliteNumber(l)) * inv,
                  );
            };
          }
        }

        if (op === '+') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            if (l === null || r === null) return null;
            if (typeof l === 'bigint' || typeof r === 'bigint') {
              const lb =
                typeof l === 'bigint'
                  ? l
                  : Number.isInteger(l)
                    ? BigInt(l as number)
                    : null;
              const rb =
                typeof r === 'bigint'
                  ? r
                  : Number.isInteger(r)
                    ? BigInt(r as number)
                    : null;
              if (lb !== null && rb !== null) return lb + rb;
            }
            return cleanFloat(
              (typeof l === 'number' ? l : toSqliteNumber(l)) +
                (typeof r === 'number' ? r : toSqliteNumber(r)),
            );
          };
        }
        if (op === '-') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            if (l === null || r === null) return null;
            if (typeof l === 'bigint' || typeof r === 'bigint') {
              const lb =
                typeof l === 'bigint'
                  ? l
                  : Number.isInteger(l)
                    ? BigInt(l as number)
                    : null;
              const rb =
                typeof r === 'bigint'
                  ? r
                  : Number.isInteger(r)
                    ? BigInt(r as number)
                    : null;
              if (lb !== null && rb !== null) return lb - rb;
            }
            return cleanFloat(
              (typeof l === 'number' ? l : toSqliteNumber(l)) -
                (typeof r === 'number' ? r : toSqliteNumber(r)),
            );
          };
        }
        if (op === '*') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            if (l === null || r === null) return null;
            if (typeof l === 'bigint' || typeof r === 'bigint') {
              const lb =
                typeof l === 'bigint'
                  ? l
                  : Number.isInteger(l)
                    ? BigInt(l as number)
                    : null;
              const rb =
                typeof r === 'bigint'
                  ? r
                  : Number.isInteger(r)
                    ? BigInt(r as number)
                    : null;
              if (lb !== null && rb !== null) return lb * rb;
            }
            return cleanFloat(
              (typeof l === 'number' ? l : toSqliteNumber(l)) *
                (typeof r === 'number' ? r : toSqliteNumber(r)),
            );
          };
        }
        if (op === '/') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            if (l === null || r === null) return null;
            if (typeof l === 'bigint' || typeof r === 'bigint') {
              const lb =
                typeof l === 'bigint'
                  ? l
                  : Number.isInteger(l)
                    ? BigInt(l as number)
                    : null;
              const rb =
                typeof r === 'bigint'
                  ? r
                  : Number.isInteger(r)
                    ? BigInt(r as number)
                    : null;
              if (lb !== null && rb !== null) return rb === 0n ? null : lb / rb;
            }
            const rn = typeof r === 'number' ? r : toSqliteNumber(r);
            return rn === 0
              ? null
              : cleanFloat(
                  (typeof l === 'number' ? l : toSqliteNumber(l)) / rn,
                );
          };
        }
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          if (typeof l === 'bigint' || typeof r === 'bigint') {
            const lb =
              typeof l === 'bigint'
                ? l
                : Number.isInteger(l)
                  ? BigInt(l as number)
                  : null;
            const rb =
              typeof r === 'bigint'
                ? r
                : Number.isInteger(r)
                  ? BigInt(r as number)
                  : null;
            if (lb !== null && rb !== null) return rb === 0n ? null : lb % rb;
          }
          const rn = Math.trunc(typeof r === 'number' ? r : toSqliteNumber(r));
          if (rn === 0) return null;
          const res =
            Math.trunc(typeof l === 'number' ? l : toSqliteNumber(l)) % rn;
          return res === 0 ? 0 : res;
        };
      }
      const cmpCollation = resolveComparisonCollation(
        expr.left,
        expr.right,
        sources,
      );
      if (op === 'IS' || op === 'IS NOT') {
        const neg = op === 'IS NOT';
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          const eq =
            (l === null && r === null) ||
            (l !== null &&
              r !== null &&
              compareValues(l, r, cmpCollation) === 0);
          return (neg ? !eq : eq) ? 1 : 0;
        };
      }
      if (op === '&' || op === '|' || op === '<<' || op === '>>') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          if (op === '&') return fromInt64(toInt64(l) & toInt64(r));
          if (op === '|') return fromInt64(toInt64(l) | toInt64(r));
          if (op === '<<') return sqliteBitShiftLeft(l, r);
          return sqliteBitShiftRight(l, r);
        };
      }
      if (
        cmpCollation === 'BINARY' &&
        expr.left.kind === 'column' &&
        expr.right.kind === 'literal' &&
        expr.right.value !== null
      ) {
        const lRef = resolveColumnRef(
          expr.left.table,
          expr.left.name,
          sources,
          outputAliases,
        );
        if (lRef && lRef.kind === 'source') {
          const si = lRef.srcIdx;
          const ci = lRef.colIdx;
          const rv = expr.right.value;
          if (
            typeof rv === 'string' &&
            (op === '=' || op === '!=' || op === '<>')
          ) {
            const eqRes = op === '=' ? 1 : 0;
            const neqRes = op === '=' ? 0 : 1;
            return (t) => {
              const row = t[si];
              if (row === null) return null;
              const v = row[ci];
              if (v === null) return null;
              if (v === rv) return eqRes;
              if (typeof v === 'string') return neqRes;
              return compareValues(v, rv, 'BINARY') === 0 ? eqRes : neqRes;
            };
          }
          if (typeof rv === 'number') {
            if (op === '=') {
              return (t) => {
                const row = t[si];
                if (row === null) return null;
                const v = row[ci];
                if (v === null) return null;
                if (typeof v === 'number') return v === rv ? 1 : 0;
                return compareValues(v, rv, 'BINARY') === 0 ? 1 : 0;
              };
            }
            if (op === '!=' || op === '<>') {
              return (t) => {
                const row = t[si];
                if (row === null) return null;
                const v = row[ci];
                if (v === null) return null;
                if (typeof v === 'number') return v !== rv ? 1 : 0;
                return compareValues(v, rv, 'BINARY') !== 0 ? 1 : 0;
              };
            }
            if (op === '>') {
              return (t) => {
                const row = t[si];
                if (row === null) return null;
                const v = row[ci];
                if (v === null) return null;
                if (typeof v === 'number') return v > rv ? 1 : 0;
                return compareValues(v, rv, 'BINARY') > 0 ? 1 : 0;
              };
            }
            if (op === '>=') {
              return (t) => {
                const row = t[si];
                if (row === null) return null;
                const v = row[ci];
                if (v === null) return null;
                if (typeof v === 'number') return v >= rv ? 1 : 0;
                return compareValues(v, rv, 'BINARY') >= 0 ? 1 : 0;
              };
            }
            if (op === '<') {
              return (t) => {
                const row = t[si];
                if (row === null) return null;
                const v = row[ci];
                if (v === null) return null;
                if (typeof v === 'number') return v < rv ? 1 : 0;
                return compareValues(v, rv, 'BINARY') < 0 ? 1 : 0;
              };
            }
            if (op === '<=') {
              return (t) => {
                const row = t[si];
                if (row === null) return null;
                const v = row[ci];
                if (v === null) return null;
                if (typeof v === 'number') return v <= rv ? 1 : 0;
                return compareValues(v, rv, 'BINARY') <= 0 ? 1 : 0;
              };
            }
          }
        }
      }
      return (t, o, a) => {
        const l = leftFn(t, o, a);
        const r = rightFn(t, o, a);
        if (l === null || r === null) return null;
        const cmp = compareValues(l, r, cmpCollation);
        switch (op) {
          case '=':
            return cmp === 0 ? 1 : 0;
          case '!=':
          case '<>':
            return cmp !== 0 ? 1 : 0;
          case '<':
            return cmp < 0 ? 1 : 0;
          case '<=':
            return cmp <= 0 ? 1 : 0;
          case '>':
            return cmp > 0 ? 1 : 0;
          case '>=':
            return cmp >= 0 ? 1 : 0;
          default:
            return null;
        }
      };
    }

    case 'collate': {
      return compileTupleExpr(
        expr.expr,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
    }

    case 'rowValue': {
      const fns = expr.items.map((it) =>
        compileTupleExpr(
          it,
          sources,
          outputAliases,
          aggSlotMap,
          execSubquery,
          outerScope,
        ),
      );
      return (t, o, a) => (fns.length > 0 ? fns[0](t, o, a) : null);
    }

    case 'cast': {
      const inner = compileTupleExpr(
        expr.expr,
        sources,
        outputAliases,
        aggSlotMap,
        execSubquery,
        outerScope,
      );
      const target = expr.targetType;
      return (t, o, a) => castSqliteValue(inner(t, o, a), target);
    }

    case 'case': {
      const baseFn = expr.baseExpr
        ? compileTupleExpr(
            expr.baseExpr,
            sources,
            outputAliases,
            aggSlotMap,
            execSubquery,
            outerScope,
          )
        : null;
      const baseCollation = expr.baseExpr
        ? getExprCollation(expr.baseExpr, sources)
        : undefined;
      const whens = expr.whens.map((w) => ({
        cond: compileTupleExpr(
          w.cond,
          sources,
          outputAliases,
          aggSlotMap,
          execSubquery,
          outerScope,
        ),
        // biome-ignore lint/suspicious/noThenProperty: SQL CASE WHEN/THEN clause object
        then: compileTupleExpr(
          w.then,
          sources,
          outputAliases,
          aggSlotMap,
          execSubquery,
          outerScope,
        ),
        collation:
          baseCollation ?? getExprCollation(w.cond, sources) ?? 'BINARY',
      }));
      const elseFn = expr.elseExpr
        ? compileTupleExpr(
            expr.elseExpr,
            sources,
            outputAliases,
            aggSlotMap,
            execSubquery,
            outerScope,
          )
        : null;
      if (baseFn) {
        return (t, o, a) => {
          const baseVal = baseFn(t, o, a);
          if (baseVal !== null) {
            for (let i = 0; i < whens.length; i++) {
              const wVal = whens[i].cond(t, o, a);
              if (
                wVal !== null &&
                compareValues(baseVal, wVal, whens[i].collation) === 0
              ) {
                return whens[i].then(t, o, a);
              }
            }
          }
          return elseFn ? elseFn(t, o, a) : null;
        };
      }
      return (t, o, a) => {
        for (let i = 0; i < whens.length; i++) {
          if (isTruthy(whens[i].cond(t, o, a))) return whens[i].then(t, o, a);
        }
        return elseFn ? elseFn(t, o, a) : null;
      };
    }

    case 'func': {
      if (expr.over) {
        const slot = winSlotMap?.get(expr as WinExprNode);
        if (slot !== undefined) {
          return (_t, _o, _a, winVals) => (winVals ? winVals[slot] : null);
        }
        return () => null;
      }
      if (isAggregateFunc(expr)) {
        const slot = aggSlotMap?.get(expr);
        if (slot !== undefined) {
          return (_t, _o, aggVals) => (aggVals ? aggVals[slot] : null);
        }
        return () => null;
      }
      const fn = expr.name;
      const argFns = expr.args.map((arg) =>
        compileTupleExpr(
          arg,
          sources,
          outputAliases,
          aggSlotMap,
          execSubquery,
          outerScope,
          winSlotMap,
        ),
      );
      if (
        fn === 'ROUND' &&
        argFns.length === 2 &&
        expr.args[1].kind === 'literal' &&
        typeof expr.args[1].value === 'number'
      ) {
        const digits = Math.max(
          0,
          Math.min(15, Math.trunc(expr.args[1].value)),
        );
        const factor = 10 ** digits;
        const a0 = argFns[0];
        return (t, o, a, w) => {
          const v = a0(t, o, a, w);
          if (v === null) return null;
          const n = typeof v === 'number' ? v : toSqliteNumber(v);
          if (Number.isNaN(n)) return 0;
          const scaled = n * factor;
          const rounded =
            scaled >= 0 ? Math.floor(scaled + 0.5) : Math.ceil(scaled - 0.5);
          return rounded === 0 ? 0 : rounded / factor;
        };
      }
      if (argFns.length === 1) {
        const a0 = argFns[0];
        if (fn === 'UPPER') {
          return (t, o, a, w) => {
            const v = a0(t, o, a, w);
            if (v === null) return null;
            return (typeof v === 'string' ? v : String(v)).toUpperCase();
          };
        }
        if (fn === 'LOWER') {
          return (t, o, a, w) => {
            const v = a0(t, o, a, w);
            if (v === null) return null;
            return (typeof v === 'string' ? v : String(v)).toLowerCase();
          };
        }
        if (fn === 'LENGTH') {
          const arg0Expr = expr.args[0];
          if (
            arg0Expr.kind === 'func' &&
            (arg0Expr.name === 'UPPER' || arg0Expr.name === 'LOWER') &&
            arg0Expr.args.length === 1 &&
            arg0Expr.args[0].kind === 'column'
          ) {
            const cRef = resolveColumnRef(
              arg0Expr.args[0].table,
              arg0Expr.args[0].name,
              sources,
              outputAliases,
            );
            if (cRef && cRef.kind === 'source') {
              const si = cRef.srcIdx;
              const ci = cRef.colIdx;
              const isUpper = arg0Expr.name === 'UPPER';
              return (t) => {
                const row = t[si];
                if (row === null) return null;
                const v = row[ci];
                if (v === null) return null;
                const s = typeof v === 'string' ? v : String(v);
                return asciiCaseFoldLength(s, isUpper);
              };
            }
          }
          return (t, o, a, w) => {
            const v = a0(t, o, a, w);
            if (v === null) return null;
            if (typeof v === 'string') return v.length;
            if (v instanceof Uint8Array) return v.byteLength;
            return String(v).length;
          };
        }
        if (fn === 'ABS') {
          return (t, o, a, w) => {
            const v = a0(t, o, a, w);
            return v === null
              ? null
              : Math.abs(typeof v === 'number' ? v : toSqliteNumber(v));
          };
        }
      }
      return (t, o, a, w) =>
        evalScalarFunc(
          fn,
          argFns.map((f) => f(t, o, a, w)),
        );
    }
  }
}
