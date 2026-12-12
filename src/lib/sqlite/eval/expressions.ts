import type {
  CellValue,
  CollationName,
  CompiledSource,
  QueryResult,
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
import type {
  Expr,
  OrderByItem,
  SelectStatement,
  WindowSpec,
} from '../sql/ast';
import { parseSqlExpr } from '../sql/parser';
import {
  finalizeCustomAggregateState,
  getActiveCustomRegistry,
  initCustomAggregateState,
  stepCustomAggregateState,
} from './customFunctions';
import { evalJsonArrow } from './jsonFunctions';
import { evalScalarFunc, globMatch, likeMatch } from './scalarFunctions';

export const AGG_FUNCS = new Set([
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'TOTAL',
  'GROUP_CONCAT',
]);

export function isAggregateFunc(expr: {
  name: string;
  args: Expr[];
  over?: WindowSpec;
}): boolean {
  if (expr.over) return false;
  const reg = getActiveCustomRegistry();
  if (reg?.findAggregate(expr.name, expr.args.length)) return true;
  if (expr.name === 'MIN' || expr.name === 'MAX') return expr.args.length === 1;
  return AGG_FUNCS.has(expr.name);
}

export type SubqueryExecutor = ((
  query: SelectStatement,
  outerScope?: RowScope,
) => QueryResult) & {
  resolveSourceCols?: (tableName: string) => string[];
};

export function hasAggregate(expr: Expr): boolean {
  switch (expr.kind) {
    case 'func':
      if (isAggregateFunc(expr)) return true;
      return (
        expr.args.some(hasAggregate) ||
        (expr.filter ? hasAggregate(expr.filter) : false) ||
        (expr.over
          ? expr.over.partitionBy.some(hasAggregate) ||
            expr.over.orderBy.some((o) => hasAggregate(o.expr))
          : false)
      );
    case 'binary':
      return (
        hasAggregate(expr.left) ||
        hasAggregate(expr.right) ||
        (expr.escape ? hasAggregate(expr.escape) : false)
      );
    case 'between':
      return (
        hasAggregate(expr.expr) ||
        hasAggregate(expr.low) ||
        hasAggregate(expr.high)
      );
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'collate':
    case 'inSubquery':
      return hasAggregate(expr.expr);
    case 'inList':
      return hasAggregate(expr.expr) || expr.list.some(hasAggregate);
    case 'rowValue':
      return expr.items.some(hasAggregate);
    case 'case':
      return (
        (expr.baseExpr ? hasAggregate(expr.baseExpr) : false) ||
        expr.whens.some((w) => hasAggregate(w.cond) || hasAggregate(w.then)) ||
        (expr.elseExpr ? hasAggregate(expr.elseExpr) : false)
      );
    default:
      return false;
  }
}

export type AggExprNode = Extract<Expr, { kind: 'func' }>;

export function getExprCollation(
  expr: Expr,
  sources?: CompiledSource[],
): CollationName | undefined {
  if (expr.kind === 'collate') return expr.collation;
  if (expr.kind === 'column' && sources) {
    const ref = resolveColumnRef(expr.table, expr.name, sources);
    if (ref && ref.kind === 'source') {
      return sources[ref.srcIdx].collations?.[ref.colIdx];
    }
  }
  return undefined;
}

export function resolveComparisonCollation(
  left: Expr,
  right: Expr,
  sources?: CompiledSource[],
): CollationName {
  if (left.kind === 'collate') return left.collation;
  if (right.kind === 'collate') return right.collation;
  return (
    getExprCollation(left, sources) ??
    getExprCollation(right, sources) ??
    'BINARY'
  );
}

export function resolveOrderCollation(
  ord: OrderByItem,
  sources: CompiledSource[],
  expandedItems: { expr: Expr; label: string }[],
  outputAliases: Map<string, number>,
): CollationName {
  if (ord.collation) return ord.collation;
  if (ord.nocase) return 'NOCASE';
  let target = ord.expr;
  if (target.kind === 'column' && !target.table) {
    const outIdx = outputAliases.get(target.name.toLowerCase());
    if (outIdx !== undefined) target = expandedItems[outIdx].expr;
  }
  return getExprCollation(target, sources) ?? 'BINARY';
}

export function lookupColumn(
  scope: RowScope,
  table: string | undefined,
  name: string,
): CellValue {
  if (table) {
    const key = `${table.toLowerCase()}.${name.toLowerCase()}`;
    if (key in scope) return scope[key];
  }
  const bareKey = name.toLowerCase();
  if (bareKey in scope) return scope[bareKey];

  const suffix = `.${bareKey}`;
  for (const k of Object.keys(scope)) {
    if (k.endsWith(suffix)) return scope[k];
  }
  return null;
}

export function evalExpr(
  expr: Expr,
  row: RowScope,
  groupRows?: RowScope[],
  execSubquery?: SubqueryExecutor,
): CellValue {
  switch (expr.kind) {
    case 'literal':
      return expr.value;

    case 'column':
      return lookupColumn(row, expr.table, expr.name);

    case 'star':
      return 1;

    case 'subquery': {
      if (!execSubquery) return null;
      const res = execSubquery(expr.query, row);
      return res.values[0]?.[0] ?? null;
    }

    case 'exists': {
      if (!execSubquery) return 0;
      const res = execSubquery(expr.query, row);
      return res.values.length > 0 ? 1 : 0;
    }

    case 'inSubquery': {
      if (!execSubquery) return expr.negated ? 1 : 0;
      const res = execSubquery(expr.query, row);
      if (res.values.length === 0) return expr.negated ? 1 : 0;
      if (expr.expr.kind === 'rowValue') {
        const lhs = expr.expr.items.map((it) =>
          evalExpr(it, row, groupRows, execSubquery),
        );
        const lhsCollations = expr.expr.items.map(
          (it) => getExprCollation(it) ?? 'BINARY',
        );
        let hasNull = false;
        for (let i = 0; i < res.values.length; i++) {
          const cmp = evalRowValueCompare(
            '=',
            lhs,
            res.values[i],
            lhsCollations,
          );
          if (cmp === 1) return expr.negated ? 0 : 1;
          if (cmp === null) hasNull = true;
        }
        if (hasNull) return null;
        return expr.negated ? 1 : 0;
      }
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      if (v === null) return null;
      const col = getExprCollation(expr.expr) ?? 'BINARY';
      let hasNull = false;
      for (let i = 0; i < res.values.length; i++) {
        const cv = res.values[i][0];
        if (cv === null || cv === undefined) {
          hasNull = true;
        } else if (compareValues(v, cv, col) === 0) {
          return expr.negated ? 0 : 1;
        }
      }
      if (hasNull) return null;
      return expr.negated ? 1 : 0;
    }

    case 'unary': {
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      if (expr.op === 'NOT') return v === null ? null : isTruthy(v) ? 0 : 1;
      if (v === null) return null;
      if (expr.op === '~') return fromInt64(~toInt64(v));
      if (expr.op === '+') return v;
      if (typeof v === 'bigint') return -v;
      const num = typeof v === 'number' ? v : toSqliteNumber(v);
      return num === 0 ? 0 : -num;
    }

    case 'isNull': {
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      const isNull = v === null;
      return (expr.negated ? !isNull : isNull) ? 1 : 0;
    }

    case 'between': {
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      const lo = evalExpr(expr.low, row, groupRows, execSubquery);
      const hi = evalExpr(expr.high, row, groupRows, execSubquery);
      if (v === null || lo === null || hi === null) return null;
      const loCol = resolveComparisonCollation(expr.expr, expr.low);
      const hiCol = resolveComparisonCollation(expr.expr, expr.high);
      const inRange =
        compareValues(v, lo, loCol) >= 0 && compareValues(v, hi, hiCol) <= 0;
      return (expr.negated ? !inRange : inRange) ? 1 : 0;
    }

    case 'inList': {
      if (expr.list.length === 0) return expr.negated ? 1 : 0;
      if (expr.expr.kind === 'rowValue') {
        const lhs = expr.expr.items.map((it) =>
          evalExpr(it, row, groupRows, execSubquery),
        );
        const lhsCollations = expr.expr.items.map(
          (it) => getExprCollation(it) ?? 'BINARY',
        );
        let hasNull = false;
        for (let i = 0; i < expr.list.length; i++) {
          const cand = expr.list[i];
          const rhs =
            cand.kind === 'rowValue'
              ? cand.items.map((it) =>
                  evalExpr(it, row, groupRows, execSubquery),
                )
              : [evalExpr(cand, row, groupRows, execSubquery)];
          const cmp = evalRowValueCompare('=', lhs, rhs, lhsCollations);
          if (cmp === 1) return expr.negated ? 0 : 1;
          if (cmp === null) hasNull = true;
        }
        if (hasNull) return null;
        return expr.negated ? 1 : 0;
      }
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      if (v === null) return null;
      let hasNull = false;
      for (let i = 0; i < expr.list.length; i++) {
        const iv = evalExpr(expr.list[i], row, groupRows, execSubquery);
        if (iv === null) {
          hasNull = true;
        } else if (
          compareValues(
            v,
            iv,
            resolveComparisonCollation(expr.expr, expr.list[i]),
          ) === 0
        ) {
          return expr.negated ? 0 : 1;
        }
      }
      if (hasNull) return null;
      return expr.negated ? 1 : 0;
    }

    case 'binary': {
      if (expr.left.kind === 'rowValue' || expr.right.kind === 'rowValue') {
        const evalSide = (side: Expr): CellValue[] => {
          if (side.kind === 'rowValue')
            return side.items.map((it) =>
              evalExpr(it, row, groupRows, execSubquery),
            );
          if (side.kind === 'subquery' && execSubquery) {
            const width =
              expr.left.kind === 'rowValue'
                ? expr.left.items.length
                : expr.right.kind === 'rowValue'
                  ? expr.right.items.length
                  : 1;
            const res = execSubquery(side.query, row);
            return res.values[0] ?? new Array(width).fill(null);
          }
          return [evalExpr(side, row, groupRows, execSubquery)];
        };
        const leftItems =
          expr.left.kind === 'rowValue' ? expr.left.items : [expr.left];
        const rightItems =
          expr.right.kind === 'rowValue' ? expr.right.items : [expr.right];
        const collations = leftItems.map((li, idx) =>
          resolveComparisonCollation(li, rightItems[idx] ?? li),
        );
        return evalRowValueCompare(
          expr.op,
          evalSide(expr.left),
          evalSide(expr.right),
          collations,
        );
      }
      if (expr.op === 'AND') {
        const l = evalExpr(expr.left, row, groupRows, execSubquery);
        if (l !== null && !isTruthy(l)) return 0;
        const r = evalExpr(expr.right, row, groupRows, execSubquery);
        if (r !== null && !isTruthy(r)) return 0;
        if (l === null || r === null) return null;
        return 1;
      }
      if (expr.op === 'OR') {
        const l = evalExpr(expr.left, row, groupRows, execSubquery);
        if (isTruthy(l)) return 1;
        const r = evalExpr(expr.right, row, groupRows, execSubquery);
        if (isTruthy(r)) return 1;
        if (l === null || r === null) return null;
        return 0;
      }

      const l = evalExpr(expr.left, row, groupRows, execSubquery);
      const r = evalExpr(expr.right, row, groupRows, execSubquery);

      if (expr.op === 'IS' || expr.op === 'IS NOT') {
        const col = resolveComparisonCollation(expr.left, expr.right);
        const eq =
          (l === null && r === null) ||
          (l !== null && r !== null && compareValues(l, r, col) === 0);
        return (expr.op === 'IS' ? eq : !eq) ? 1 : 0;
      }
      if (expr.op === 'LIKE' || expr.op === 'NOT LIKE') {
        if (l === null || r === null) return null;
        const esc = expr.escape
          ? evalExpr(expr.escape, row, groupRows, execSubquery)
          : undefined;
        if (expr.escape && esc === null) return null;
        const matched = likeMatch(l, r, esc);
        return (expr.op === 'NOT LIKE' ? !matched : matched) ? 1 : 0;
      }
      if (expr.op === 'GLOB' || expr.op === 'NOT GLOB') {
        if (l === null || r === null) return null;
        const matched = globMatch(l, r);
        return (expr.op === 'NOT GLOB' ? !matched : matched) ? 1 : 0;
      }
      if (expr.op === 'REGEXP' || expr.op === 'NOT REGEXP') {
        if (l === null || r === null) return null;
        const matched = new RegExp(String(r)).test(String(l));
        return (expr.op === 'NOT REGEXP' ? !matched : matched) ? 1 : 0;
      }
      if (expr.op === '||') {
        if (l === null || r === null) return null;
        return `${l}${r}`;
      }
      if (expr.op === '->' || expr.op === '->>') {
        return evalJsonArrow(l, r, expr.op === '->>');
      }

      if (l === null || r === null) return null;

      const cmpCol = resolveComparisonCollation(expr.left, expr.right);
      switch (expr.op) {
        case '=':
          return compareValues(l, r, cmpCol) === 0 ? 1 : 0;
        case '!=':
        case '<>':
          return compareValues(l, r, cmpCol) !== 0 ? 1 : 0;
        case '<':
          return compareValues(l, r, cmpCol) < 0 ? 1 : 0;
        case '<=':
          return compareValues(l, r, cmpCol) <= 0 ? 1 : 0;
        case '>':
          return compareValues(l, r, cmpCol) > 0 ? 1 : 0;
        case '>=':
          return compareValues(l, r, cmpCol) >= 0 ? 1 : 0;
        case '&':
          return fromInt64(toInt64(l) & toInt64(r));
        case '|':
          return fromInt64(toInt64(l) | toInt64(r));
        case '<<':
          return sqliteBitShiftLeft(l, r);
        case '>>':
          return sqliteBitShiftRight(l, r);
        case '+':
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
        case '-':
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
        case '*':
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
        case '/': {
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
            : cleanFloat((typeof l === 'number' ? l : toSqliteNumber(l)) / rn);
        }
        case '%': {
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
        }
        default:
          return null;
      }
    }

    case 'collate': {
      return evalExpr(expr.expr, row, groupRows, execSubquery);
    }

    case 'rowValue': {
      return expr.items.length > 0
        ? evalExpr(expr.items[0], row, groupRows, execSubquery)
        : null;
    }

    case 'cast': {
      return castSqliteValue(
        evalExpr(expr.expr, row, groupRows, execSubquery),
        expr.targetType,
      );
    }

    case 'case': {
      if (expr.baseExpr) {
        const baseVal = evalExpr(expr.baseExpr, row, groupRows, execSubquery);
        const baseCol = getExprCollation(expr.baseExpr);
        if (baseVal !== null) {
          for (const w of expr.whens) {
            const wVal = evalExpr(w.cond, row, groupRows, execSubquery);
            const col = baseCol ?? getExprCollation(w.cond) ?? 'BINARY';
            if (wVal !== null && compareValues(baseVal, wVal, col) === 0) {
              return evalExpr(w.then, row, groupRows, execSubquery);
            }
          }
        }
        return expr.elseExpr
          ? evalExpr(expr.elseExpr, row, groupRows, execSubquery)
          : null;
      }
      for (const w of expr.whens) {
        if (isTruthy(evalExpr(w.cond, row, groupRows, execSubquery))) {
          return evalExpr(w.then, row, groupRows, execSubquery);
        }
      }
      return expr.elseExpr
        ? evalExpr(expr.elseExpr, row, groupRows, execSubquery)
        : null;
    }

    case 'func': {
      const fn = expr.name;

      if (isAggregateFunc(expr)) {
        const rows = groupRows ?? [row];
        const reg = getActiveCustomRegistry();
        const customAgg = reg?.findAggregate(fn, expr.args.length);
        if (reg && customAgg) {
          let acc = initCustomAggregateState(reg, customAgg);
          const distinctSet = expr.distinct ? new Set<string>() : null;
          for (let ri = 0; ri < rows.length; ri++) {
            const r = rows[ri];
            if (
              expr.filter &&
              !isTruthy(evalExpr(expr.filter, r, undefined, execSubquery))
            )
              continue;
            const argVals = expr.args.map((a) =>
              evalExpr(a, r, undefined, execSubquery),
            );
            if (distinctSet) {
              const key = argVals
                .map((v) => (v === null ? 'N' : `${typeof v}:${String(v)}`))
                .join('\0');
              if (distinctSet.has(key)) continue;
              distinctSet.add(key);
            }
            acc = stepCustomAggregateState(reg, customAgg, acc, argVals);
          }
          return finalizeCustomAggregateState(reg, customAgg, acc);
        }
        if (fn === 'COUNT') {
          if (expr.args.length === 0 || expr.args[0].kind === 'star') {
            return rows.length;
          }
          const vals = rows
            .map((r) => evalExpr(expr.args[0], r, undefined, execSubquery))
            .filter((v) => v !== null);
          if (expr.distinct) {
            return new Set(vals.map((v) => String(v))).size;
          }
          return vals.length;
        }

        const vals = rows
          .map((r) => evalExpr(expr.args[0], r, undefined, execSubquery))
          .filter((v) => v !== null);
        const kbnSum = (): number => {
          let sum = 0;
          let err = 0;
          for (let i = 0; i < vals.length; i++) {
            const v = vals[i];
            const x = typeof v === 'number' ? v : toSqliteNumber(v);
            const s = sum;
            const t = s + x;
            if (Number.isFinite(t)) {
              err += Math.abs(s) > Math.abs(x) ? s - t + x : x - t + s;
            }
            sum = t;
          }
          return cleanFloat(sum + err);
        };
        if (fn === 'TOTAL') {
          return kbnSum();
        }
        if (fn === 'GROUP_CONCAT') {
          if (vals.length === 0) return null;
          const sep =
            expr.args.length >= 2
              ? evalExpr(expr.args[1], row, groupRows, execSubquery)
              : ',';
          if (sep === null) return null;
          const finalVals = expr.distinct
            ? Array.from(new Set(vals.map((v) => String(v))))
            : vals.map((v) => String(v));
          return finalVals.join(String(sep));
        }
        if (vals.length === 0) return null;

        if (fn === 'SUM') return kbnSum();
        if (fn === 'AVG') return cleanFloat(kbnSum() / vals.length);
        if (fn === 'MIN') {
          return vals.reduce(
            (min, v) => (compareValues(v, min) < 0 ? v : min),
            vals[0],
          );
        }
        if (fn === 'MAX') {
          return vals.reduce(
            (max, v) => (compareValues(v, max) > 0 ? v : max),
            vals[0],
          );
        }
      }

      const args = expr.args.map((a) =>
        evalExpr(a, row, groupRows, execSubquery),
      );
      return evalScalarFunc(fn, args);
    }
  }
}

export function resolveColumnRef(
  table: string | undefined,
  name: string,
  sources: CompiledSource[],
  outputAliases?: Map<string, number>,
):
  | { kind: 'source'; srcIdx: number; colIdx: number }
  | { kind: 'output'; outIdx: number }
  | null {
  const colLower = name.toLowerCase();
  if (table) {
    const tblLower = table.toLowerCase();
    for (let s = 0; s < sources.length; s++) {
      if (
        sources[s].alias === tblLower ||
        sources[s].tableName.toLowerCase() === tblLower
      ) {
        const c = sources[s].colMap.get(colLower);
        if (c !== undefined) return { kind: 'source', srcIdx: s, colIdx: c };
      }
    }
    return null;
  }
  if (outputAliases) {
    const outIdx = outputAliases.get(colLower);
    if (outIdx !== undefined) return { kind: 'output', outIdx };
  }
  for (let s = 0; s < sources.length; s++) {
    const c = sources[s].colMap.get(colLower);
    if (c !== undefined) return { kind: 'source', srcIdx: s, colIdx: c };
  }
  return null;
}

export function isConstantExpr(expr: Expr): boolean {
  switch (expr.kind) {
    case 'literal':
      return true;
    case 'column':
    case 'star':
    case 'subquery':
    case 'inSubquery':
    case 'exists':
      return false;
    case 'unary':
    case 'isNull':
    case 'cast':
      return isConstantExpr(expr.expr);
    case 'binary':
      return (
        isConstantExpr(expr.left) &&
        isConstantExpr(expr.right) &&
        (!expr.escape || isConstantExpr(expr.escape))
      );
    case 'between':
      return (
        isConstantExpr(expr.expr) &&
        isConstantExpr(expr.low) &&
        isConstantExpr(expr.high)
      );
    case 'inList':
      return isConstantExpr(expr.expr) && expr.list.every(isConstantExpr);
    case 'case':
      return (
        (!expr.baseExpr || isConstantExpr(expr.baseExpr)) &&
        expr.whens.every(
          (w) => isConstantExpr(w.cond) && isConstantExpr(w.then),
        ) &&
        (!expr.elseExpr || isConstantExpr(expr.elseExpr))
      );
    case 'rowValue':
      return expr.items.every(isConstantExpr);
    case 'collate':
      return isConstantExpr(expr.expr);
    case 'func':
      if (expr.over || expr.filter || isAggregateFunc(expr)) return false;
      return expr.args.every(isConstantExpr);
  }
}

export function collectAggNodes(expr: Expr, out: AggExprNode[]): void {
  switch (expr.kind) {
    case 'func':
      if (isAggregateFunc(expr)) {
        out.push(expr);
        return;
      }
      for (const a of expr.args) collectAggNodes(a, out);
      if (expr.filter) collectAggNodes(expr.filter, out);
      if (expr.over) {
        for (const p of expr.over.partitionBy) collectAggNodes(p, out);
        for (const o of expr.over.orderBy) collectAggNodes(o.expr, out);
      }
      return;
    case 'binary':
      collectAggNodes(expr.left, out);
      collectAggNodes(expr.right, out);
      if (expr.escape) collectAggNodes(expr.escape, out);
      return;
    case 'between':
      collectAggNodes(expr.expr, out);
      collectAggNodes(expr.low, out);
      collectAggNodes(expr.high, out);
      return;
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'inSubquery':
      collectAggNodes(expr.expr, out);
      return;
    case 'inList':
      collectAggNodes(expr.expr, out);
      for (const item of expr.list) collectAggNodes(item, out);
      return;
    case 'case':
      if (expr.baseExpr) collectAggNodes(expr.baseExpr, out);
      for (const w of expr.whens) {
        collectAggNodes(w.cond, out);
        collectAggNodes(w.then, out);
      }
      if (expr.elseExpr) collectAggNodes(expr.elseExpr, out);
      return;
    case 'rowValue':
      for (const item of expr.items) collectAggNodes(item, out);
      return;
    case 'collate':
      collectAggNodes(expr.expr, out);
      return;
  }
}

export function splitAndConjuncts(expr: Expr): Expr[] {
  if (expr.kind === 'binary' && expr.op === 'AND') {
    return [...splitAndConjuncts(expr.left), ...splitAndConjuncts(expr.right)];
  }
  return [expr];
}

export function buildRowScope(
  sources: CompiledSource[],
  tuple: RowTuple,
  parentScope?: RowScope,
): RowScope {
  const scope: RowScope = parentScope ? { ...parentScope } : {};
  const innerSet = new Set<string>();
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    const row = tuple[s];
    if (!row) continue;
    const cols = src.columns;
    for (let c = 0; c < cols.length; c++) {
      const colLower = cols[c].toLowerCase();
      const val = row[c];
      if (!innerSet.has(colLower)) {
        scope[colLower] = val;
        innerSet.add(colLower);
      }
      scope[`${src.alias}.${colLower}`] = val;
      const tblLower = src.tableName.toLowerCase();
      if (tblLower !== src.alias) {
        scope[`${tblLower}.${colLower}`] = val;
      }
    }
  }
  return scope;
}

export function subqueryNeedsOuter(
  stmt: SelectStatement,
  outerSources: CompiledSource[],
  hasOuterScope: boolean,
  resolveSourceCols?: (tableName: string) => string[],
): boolean {
  if (hasOuterScope) return true;
  if (outerSources.length === 0) return false;

  const collectInnerScope = (
    s: SelectStatement,
  ): { aliases: Set<string>; cols: Set<string> } => {
    const aliases = new Set<string>();
    const cols = new Set<string>();
    const addTableRef = (ref: SelectStatement['from']) => {
      if (!ref) return;
      aliases.add((ref.alias ?? ref.name).toLowerCase());
      aliases.add(ref.name.toLowerCase());
      if (ref.columnAliases) {
        for (const c of ref.columnAliases) cols.add(c.toLowerCase());
      }
      if (!ref.subquery && resolveSourceCols) {
        for (const c of resolveSourceCols(ref.name)) cols.add(c.toLowerCase());
      } else if (ref.subquery) {
        for (const it of ref.subquery.items) {
          if (it.alias) cols.add(it.alias.toLowerCase());
          else if (it.expr.kind === 'column')
            cols.add(it.expr.name.toLowerCase());
        }
      }
    };
    addTableRef(s.from);
    for (const j of s.joins) addTableRef(j.table);
    return { aliases, cols };
  };

  const checkExpr = (
    e: Expr,
    innerAliases: Set<string>,
    innerCols: Set<string>,
  ): boolean => {
    switch (e.kind) {
      case 'column': {
        if (e.table) {
          return !innerAliases.has(e.table.toLowerCase());
        }
        const colLower = e.name.toLowerCase();
        if (innerCols.has(colLower)) return false;
        return outerSources.some((s) => s.colMap.has(colLower));
      }
      case 'unary':
      case 'isNull':
      case 'cast':
        return checkExpr(e.expr, innerAliases, innerCols);
      case 'binary':
        return (
          checkExpr(e.left, innerAliases, innerCols) ||
          checkExpr(e.right, innerAliases, innerCols)
        );
      case 'between':
        return (
          checkExpr(e.expr, innerAliases, innerCols) ||
          checkExpr(e.low, innerAliases, innerCols) ||
          checkExpr(e.high, innerAliases, innerCols)
        );
      case 'inList':
        return (
          checkExpr(e.expr, innerAliases, innerCols) ||
          e.list.some((it) => checkExpr(it, innerAliases, innerCols))
        );
      case 'inSubquery':
        return checkExpr(e.expr, innerAliases, innerCols) || checkStmt(e.query);
      case 'subquery':
      case 'exists':
        return checkStmt(e.query);
      case 'case':
        return (
          (e.baseExpr
            ? checkExpr(e.baseExpr, innerAliases, innerCols)
            : false) ||
          e.whens.some(
            (w) =>
              checkExpr(w.cond, innerAliases, innerCols) ||
              checkExpr(w.then, innerAliases, innerCols),
          ) ||
          (e.elseExpr ? checkExpr(e.elseExpr, innerAliases, innerCols) : false)
        );
      case 'rowValue':
        return e.items.some((it) => checkExpr(it, innerAliases, innerCols));
      case 'collate':
        return checkExpr(e.expr, innerAliases, innerCols);
      case 'func':
        return (
          e.args.some((a) => checkExpr(a, innerAliases, innerCols)) ||
          (e.filter ? checkExpr(e.filter, innerAliases, innerCols) : false) ||
          (e.over
            ? e.over.partitionBy.some((p) =>
                checkExpr(p, innerAliases, innerCols),
              ) ||
              e.over.orderBy.some((o) =>
                checkExpr(o.expr, innerAliases, innerCols),
              )
            : false)
        );
      default:
        return false;
    }
  };

  const checkStmt = (s: SelectStatement): boolean => {
    const { aliases, cols } = collectInnerScope(s);
    if (s.from?.subquery && checkStmt(s.from.subquery)) return true;
    if (s.items.some((it) => checkExpr(it.expr, aliases, cols))) return true;
    if (
      s.joins.some(
        (j) =>
          (j.table.subquery ? checkStmt(j.table.subquery) : false) ||
          (j.on ? checkExpr(j.on, aliases, cols) : false),
      )
    )
      return true;
    if (s.where && checkExpr(s.where, aliases, cols)) return true;
    if (s.groupBy.some((g) => checkExpr(g, aliases, cols))) return true;
    if (s.having && checkExpr(s.having, aliases, cols)) return true;
    if (s.orderBy.some((o) => checkExpr(o.expr, aliases, cols))) return true;
    if (s.unions?.some((u) => checkStmt(u.query))) return true;
    if (s.compounds?.some((c) => checkStmt(c.query))) return true;
    if (s.ctes?.defs.some((d) => checkStmt(d.query))) return true;
    return false;
  };

  return checkStmt(stmt);
}

export function collectSubqueryCols(
  stmt: SelectStatement,
  outerSources: CompiledSource[],
  onCol: (ref: { srcIdx: number; colIdx: number }) => void,
): void {
  if (outerSources.length === 0) return;
  const innerAliases = new Set<string>();
  if (stmt.from) {
    innerAliases.add((stmt.from.alias ?? stmt.from.name).toLowerCase());
    innerAliases.add(stmt.from.name.toLowerCase());
  }
  for (const j of stmt.joins) {
    innerAliases.add((j.table.alias ?? j.table.name).toLowerCase());
    innerAliases.add(j.table.name.toLowerCase());
  }
  const walkExpr = (e: Expr) => {
    switch (e.kind) {
      case 'column': {
        if (e.table && innerAliases.has(e.table.toLowerCase())) return;
        const ref = resolveColumnRef(e.table, e.name, outerSources);
        if (ref && ref.kind === 'source') onCol(ref);
        break;
      }
      case 'unary':
      case 'isNull':
      case 'cast':
        walkExpr(e.expr);
        break;
      case 'binary':
        walkExpr(e.left);
        walkExpr(e.right);
        break;
      case 'between':
        walkExpr(e.expr);
        walkExpr(e.low);
        walkExpr(e.high);
        break;
      case 'inList':
        walkExpr(e.expr);
        e.list.forEach(walkExpr);
        break;
      case 'inSubquery':
        walkExpr(e.expr);
        walkStmt(e.query);
        break;
      case 'subquery':
      case 'exists':
        walkStmt(e.query);
        break;
      case 'case':
        if (e.baseExpr) walkExpr(e.baseExpr);
        e.whens.forEach((w) => {
          walkExpr(w.cond);
          walkExpr(w.then);
        });
        if (e.elseExpr) walkExpr(e.elseExpr);
        break;
      case 'rowValue':
        e.items.forEach(walkExpr);
        break;
      case 'collate':
        walkExpr(e.expr);
        break;
      case 'func':
        e.args.forEach(walkExpr);
        if (e.filter) walkExpr(e.filter);
        if (e.over) {
          e.over.partitionBy.forEach(walkExpr);
          e.over.orderBy.forEach((o) => {
            walkExpr(o.expr);
          });
        }
        break;
    }
  };
  const walkStmt = (s: SelectStatement) => {
    if (s.from?.subquery) walkStmt(s.from.subquery);
    s.items.forEach((it) => {
      walkExpr(it.expr);
    });
    s.joins.forEach((j) => {
      if (j.table.subquery) walkStmt(j.table.subquery);
      if (j.on) walkExpr(j.on);
    });
    if (s.where) walkExpr(s.where);
    s.groupBy.forEach(walkExpr);
    if (s.having) walkExpr(s.having);
    s.orderBy.forEach((o) => {
      walkExpr(o.expr);
    });
    s.unions?.forEach((u) => {
      walkStmt(u.query);
    });
    s.compounds?.forEach((c) => {
      walkStmt(c.query);
    });
    s.ctes?.defs.forEach((d) => {
      walkStmt(d.query);
    });
  };
  walkStmt(stmt);
}

export function collectExprSources(
  expr: Expr,
  sources: CompiledSource[],
  out = new Set<number>(),
  resolveSourceCols?: (tableName: string) => string[],
): Set<number> {
  switch (expr.kind) {
    case 'column': {
      const ref = resolveColumnRef(expr.table, expr.name, sources);
      if (ref && ref.kind === 'source') out.add(ref.srcIdx);
      else out.add(-1);
      break;
    }
    case 'unary':
    case 'isNull':
    case 'cast':
      collectExprSources(expr.expr, sources, out, resolveSourceCols);
      break;
    case 'inSubquery':
      collectExprSources(expr.expr, sources, out, resolveSourceCols);
      if (subqueryNeedsOuter(expr.query, sources, false, resolveSourceCols))
        out.add(-1);
      break;
    case 'subquery':
    case 'exists':
      if (subqueryNeedsOuter(expr.query, sources, false, resolveSourceCols))
        out.add(-1);
      break;
    case 'binary':
      collectExprSources(expr.left, sources, out);
      collectExprSources(expr.right, sources, out);
      if (expr.escape) collectExprSources(expr.escape, sources, out);
      break;
    case 'between':
      collectExprSources(expr.expr, sources, out);
      collectExprSources(expr.low, sources, out);
      collectExprSources(expr.high, sources, out);
      break;
    case 'inList':
      collectExprSources(expr.expr, sources, out);
      for (const item of expr.list) collectExprSources(item, sources, out);
      break;
    case 'case':
      if (expr.baseExpr) collectExprSources(expr.baseExpr, sources, out);
      for (const w of expr.whens) {
        collectExprSources(w.cond, sources, out);
        collectExprSources(w.then, sources, out);
      }
      if (expr.elseExpr) collectExprSources(expr.elseExpr, sources, out);
      break;
    case 'rowValue':
      for (const it of expr.items) collectExprSources(it, sources, out);
      break;
    case 'collate':
      collectExprSources(expr.expr, sources, out);
      break;
    case 'func':
      for (const a of expr.args) collectExprSources(a, sources, out);
      if (expr.filter) collectExprSources(expr.filter, sources, out);
      if (expr.over) {
        for (const p of expr.over.partitionBy)
          collectExprSources(p, sources, out);
        for (const o of expr.over.orderBy)
          collectExprSources(o.expr, sources, out);
      }
      break;
  }
  return out;
}

export function defaultColumnLabel(expr: Expr, idx: number): string {
  if (expr.kind === 'column') return expr.name;
  if (expr.kind === 'func') {
    if (expr.name === 'COUNT' && expr.args[0]?.kind === 'star')
      return 'COUNT(*)';
    return `${expr.name}(...)`;
  }
  return `col_${idx + 1}`;
}

export function parseDefaultLiteral(raw: string | null): CellValue {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.toUpperCase() === 'NULL') return null;
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  const upper = trimmed.toUpperCase();
  if (
    (trimmed.startsWith('(') && trimmed.endsWith(')')) ||
    upper === 'CURRENT_DATE' ||
    upper === 'CURRENT_TIME' ||
    upper === 'CURRENT_TIMESTAMP'
  ) {
    try {
      const expr = parseSqlExpr(trimmed);
      return evalExpr(expr, {});
    } catch {
      // fall through
    }
  }
  const num = Number(trimmed);
  if (!Number.isNaN(num)) return num;
  return trimmed;
}
