import type { CellValue, ColumnInfo, RowScope, TableData } from '../core/types';
import { coerceValueByAffinity, compareValues, isTruthy } from '../core/values';
import {
  evalExpr,
  parseDefaultLiteral,
  type SubqueryExecutor,
} from '../eval/expressions';
import {
  parseTableConstraints,
  type TableConstraints,
} from '../schema/constraints';
import { parseIndexSql } from '../schema/ddlParser';
import { parseSqlExpr } from '../sql/parser';
import type { EngineContext, PkIndexEntry } from './types';

export function getTableConstraints(
  ctx: EngineContext,
  tableName: string,
): TableConstraints {
  const key = tableName.toLowerCase();
  const cached = ctx.constraintsCache.get(key);
  if (cached) return cached;
  const master = ctx.masterRows.find(
    (r) => r.type === 'table' && r.name.toLowerCase() === key,
  );
  const parsed = parseTableConstraints(master?.sql ?? null);
  ctx.constraintsCache.set(key, parsed);
  return parsed;
}

export function computeGeneratedColumns(
  cols: ColumnInfo[],
  row: CellValue[],
  execSubquery: SubqueryExecutor,
): void {
  let hasGen = false;
  for (let i = 0; i < cols.length; i++) {
    if (cols[i].generatedExpr !== undefined) {
      hasGen = true;
      break;
    }
  }
  if (!hasGen) return;
  const scope: RowScope = {};
  cols.forEach((c, i) => {
    scope[c.name.toLowerCase()] = row[i];
  });
  for (let i = 0; i < cols.length; i++) {
    const genSql = cols[i].generatedExpr;
    if (genSql !== undefined) {
      const expr = parseSqlExpr(genSql);
      const val = coerceValueByAffinity(
        evalExpr(expr, scope, undefined, execSubquery),
        cols[i].type,
      );
      row[i] = val;
      scope[cols[i].name.toLowerCase()] = val;
    }
  }
}

export function getOrBuildPkIndex(
  ctx: EngineContext,
  tableName: string,
  cols: ColumnInfo[],
  data: TableData,
): PkIndexEntry | null {
  const key = tableName.toLowerCase();
  const cached = ctx.pkIndexCache.get(key);
  if (cached !== undefined) return cached;

  const constraints = getTableConstraints(ctx, tableName);
  if (constraints.primaryKey.length !== 1) {
    ctx.pkIndexCache.set(key, null);
    return null;
  }
  const pkName = constraints.primaryKey[0].toLowerCase();
  const colIdx = cols.findIndex((c) => c.name.toLowerCase() === pkName);
  if (colIdx < 0) {
    ctx.pkIndexCache.set(key, null);
    return null;
  }
  const collation = cols[colIdx].collation ?? 'BINARY';
  if (collation !== 'BINARY') {
    ctx.pkIndexCache.set(key, null);
    return null;
  }
  const map = new Map<CellValue, number>();
  const rows = data.rows;
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i][colIdx];
    if (v !== null && v !== undefined) {
      map.set(v === 0 ? 0 : v, i);
    }
  }
  const entry: PkIndexEntry = { colIdx, collation, map };
  ctx.pkIndexCache.set(key, entry);
  return entry;
}

export function findUniqueOrPkConflict(
  ctx: EngineContext,
  tableName: string,
  cols: ColumnInfo[],
  data: TableData,
  row: CellValue[],
  ignoreRowIndices?: Set<number>,
  modifiedColIndices?: Set<number>,
): { kind: 'pk' | 'unique'; columns: string[]; conflictRowIdx: number } | null {
  const constraints = getTableConstraints(ctx, tableName);

  // Fast O(1) path for single-column BINARY primary keys
  let checkedFastPk = false;
  if (constraints.primaryKey.length === 1) {
    const pkIdx = getOrBuildPkIndex(ctx, tableName, cols, data);
    if (pkIdx) {
      checkedFastPk = true;
      if (!modifiedColIndices || modifiedColIndices.has(pkIdx.colIdx)) {
        const v = row[pkIdx.colIdx];
        if (v !== null && v !== undefined) {
          const hit = pkIdx.map.get(v === 0 ? 0 : v);
          if (hit !== undefined && !ignoreRowIndices?.has(hit)) {
            return {
              kind: 'pk',
              columns: constraints.primaryKey,
              conflictRowIdx: hit,
            };
          }
        }
      }
    }
  }

  // Fast exit if no composite PK, no unique groups, and no unique indexes
  const tblLower = tableName.toLowerCase();
  let hasUniqueIndex = false;
  for (let i = 0; i < ctx.masterRows.length; i++) {
    const m = ctx.masterRows[i];
    if (
      m.type === 'index' &&
      m.tbl_name.toLowerCase() === tblLower &&
      m.sql &&
      /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(m.sql)
    ) {
      hasUniqueIndex = true;
      break;
    }
  }
  if (
    (checkedFastPk || constraints.primaryKey.length === 0) &&
    constraints.uniqueGroups.length === 0 &&
    !hasUniqueIndex
  ) {
    return null;
  }

  const colIndexByLower = new Map<string, number>();
  cols.forEach((c, i) => {
    colIndexByLower.set(c.name.toLowerCase(), i);
  });

  const checkGroup = (
    kind: 'pk' | 'unique',
    groupCols: string[],
  ): {
    kind: 'pk' | 'unique';
    columns: string[];
    conflictRowIdx: number;
  } | null => {
    if (groupCols.length === 0) return null;
    const idxs: number[] = [];
    let anyModified = !modifiedColIndices;
    for (const cn of groupCols) {
      const idx = colIndexByLower.get(cn.toLowerCase());
      if (idx === undefined) return null;
      if (modifiedColIndices?.has(idx)) anyModified = true;
      // In SQLite, NULL values in UNIQUE/PK never conflict with other NULLs
      if (row[idx] === null || row[idx] === undefined) return null;
      idxs.push(idx);
    }
    if (!anyModified) return null;
    for (let ri = 0; ri < data.rows.length; ri++) {
      if (ignoreRowIndices?.has(ri)) continue;
      const existing = data.rows[ri];
      let allEqual = true;
      for (let k = 0; k < idxs.length; k++) {
        const ci = idxs[k];
        const ev = existing[ci];
        if (ev === null || ev === undefined) {
          allEqual = false;
          break;
        }
        const colColl = cols[ci].collation ?? 'BINARY';
        if (compareValues(row[ci], ev, colColl) !== 0) {
          allEqual = false;
          break;
        }
      }
      if (allEqual) {
        return { kind, columns: groupCols, conflictRowIdx: ri };
      }
    }
    return null;
  };

  if (!checkedFastPk && constraints.primaryKey.length > 0) {
    const pkHit = checkGroup('pk', constraints.primaryKey);
    if (pkHit) return pkHit;
  }
  for (const uGroup of constraints.uniqueGroups) {
    const uHit = checkGroup('unique', uGroup);
    if (uHit) return uHit;
  }
  if (hasUniqueIndex) {
    for (const m of ctx.masterRows) {
      if (
        m.type === 'index' &&
        m.tbl_name.toLowerCase() === tblLower &&
        m.sql &&
        /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(m.sql)
      ) {
        const parsed = parseIndexSql(m.sql);
        if (parsed.columns.length > 0) {
          const uHit = checkGroup('unique', parsed.columns);
          if (uHit) return uHit;
        }
      }
    }
  }
  return null;
}

export function validateNonUniqueConstraints(
  ctx: EngineContext,
  tableName: string,
  cols: ColumnInfo[],
  row: CellValue[],
  execSubquery: SubqueryExecutor,
): void {
  // 1. NOT NULL
  for (let i = 0; i < cols.length; i++) {
    if (cols[i].notnull && (row[i] === null || row[i] === undefined)) {
      throw new Error(
        `NOT NULL constraint failed: ${tableName}.${cols[i].name}`,
      );
    }
  }

  const constraints = getTableConstraints(ctx, tableName);

  // 2. CHECK constraints
  if (constraints.checks.length > 0) {
    const scope: RowScope = {};
    const alias = tableName.toLowerCase();
    cols.forEach((c, i) => {
      scope[c.name.toLowerCase()] = row[i];
      scope[`${alias}.${c.name.toLowerCase()}`] = row[i];
    });
    for (const checkSql of constraints.checks) {
      const expr = parseSqlExpr(checkSql);
      const val = evalExpr(expr, scope, undefined, execSubquery);
      if (val !== null && !isTruthy(val)) {
        throw new Error(`CHECK constraint failed: ${checkSql}`);
      }
    }
  }

  // 3. FOREIGN KEY constraints (child -> parent)
  if (ctx.foreignKeysEnabled && constraints.foreignKeys.length > 0) {
    const colIndexByLower = new Map<string, number>();
    cols.forEach((c, i) => {
      colIndexByLower.set(c.name.toLowerCase(), i);
    });
    for (const fk of constraints.foreignKeys) {
      const childVals: CellValue[] = [];
      let hasNull = false;
      for (const cn of fk.columns) {
        const ci = colIndexByLower.get(cn.toLowerCase());
        const v = ci !== undefined ? row[ci] : null;
        if (v === null || v === undefined) {
          hasNull = true;
          break;
        }
        childVals.push(v);
      }
      if (hasNull) continue;

      const parentCols = ctx.getTableColumns(fk.refTable);
      const parentConstraints = getTableConstraints(ctx, fk.refTable);
      const refColNames =
        fk.refColumns && fk.refColumns.length > 0
          ? fk.refColumns
          : parentConstraints.primaryKey;
      const parentColIdxs = refColNames.map((rc) =>
        parentCols.findIndex((c) => c.name.toLowerCase() === rc.toLowerCase()),
      );
      if (
        parentColIdxs.some((i) => i < 0) ||
        parentColIdxs.length !== childVals.length
      ) {
        throw new Error('FOREIGN KEY constraint failed');
      }
      const parentData = ctx.readTableData(fk.refTable);
      let found = false;
      for (const pRow of parentData.rows) {
        let match = true;
        for (let k = 0; k < childVals.length; k++) {
          const pIdx = parentColIdxs[k];
          const pv = pRow[pIdx];
          if (
            pv === null ||
            pv === undefined ||
            compareValues(
              childVals[k],
              pv,
              parentCols[pIdx].collation ?? 'BINARY',
            ) !== 0
          ) {
            match = false;
            break;
          }
        }
        if (match) {
          found = true;
          break;
        }
      }
      if (!found) {
        throw new Error('FOREIGN KEY constraint failed');
      }
    }
  }
}

export function enforceParentDeleteFk(
  ctx: EngineContext,
  parentTable: string,
  parentCols: ColumnInfo[],
  deletedParentRow: CellValue[],
): void {
  if (!ctx.foreignKeysEnabled) return;
  const parentKey = parentTable.toLowerCase();
  const parentConstraints = getTableConstraints(ctx, parentTable);

  for (const m of ctx.masterRows) {
    if (m.type !== 'table') continue;
    const childConstraints = getTableConstraints(ctx, m.name);
    for (const fk of childConstraints.foreignKeys) {
      if (fk.refTable.toLowerCase() !== parentKey) continue;
      const refColNames =
        fk.refColumns && fk.refColumns.length > 0
          ? fk.refColumns
          : parentConstraints.primaryKey;
      const parentColIdxs = refColNames.map((rc) =>
        parentCols.findIndex((c) => c.name.toLowerCase() === rc.toLowerCase()),
      );
      if (parentColIdxs.some((i) => i < 0)) continue;
      const parentVals = parentColIdxs.map((i) => deletedParentRow[i]);
      if (parentVals.some((v) => v === null || v === undefined)) continue;

      const { data: childData, cols: childCols } = ctx.ensureMutableTable(
        m.name,
      );
      const childColIdxs = fk.columns.map((cc) =>
        childCols.findIndex((c) => c.name.toLowerCase() === cc.toLowerCase()),
      );
      if (childColIdxs.some((i) => i < 0)) continue;

      const matchingChildIndices: number[] = [];
      for (let ri = 0; ri < childData.rows.length; ri++) {
        const cRow = childData.rows[ri];
        let match = true;
        for (let k = 0; k < childColIdxs.length; k++) {
          const cv = cRow[childColIdxs[k]];
          if (
            cv === null ||
            cv === undefined ||
            compareValues(
              cv,
              parentVals[k],
              parentCols[parentColIdxs[k]].collation ?? 'BINARY',
            ) !== 0
          ) {
            match = false;
            break;
          }
        }
        if (match) matchingChildIndices.push(ri);
      }

      if (matchingChildIndices.length === 0) continue;

      if (fk.onDelete === 'RESTRICT' || fk.onDelete === 'NO ACTION') {
        throw new Error('FOREIGN KEY constraint failed');
      } else if (fk.onDelete === 'CASCADE') {
        const toDelete = matchingChildIndices.map((ri) =>
          childData.rows[ri].slice(),
        );
        for (let i = matchingChildIndices.length - 1; i >= 0; i--) {
          childData.rows.splice(matchingChildIndices[i], 1);
        }
        for (const cRow of toDelete) {
          enforceParentDeleteFk(ctx, m.name, childCols, cRow);
        }
      } else if (fk.onDelete === 'SET NULL') {
        for (const ri of matchingChildIndices) {
          const nextRow = childData.rows[ri].slice();
          for (const ci of childColIdxs) {
            if (childCols[ci].notnull)
              throw new Error(
                `NOT NULL constraint failed: ${m.name}.${childCols[ci].name}`,
              );
            nextRow[ci] = null;
          }
          childData.rows[ri] = nextRow;
        }
      } else if (fk.onDelete === 'SET DEFAULT') {
        for (const ri of matchingChildIndices) {
          const nextRow = childData.rows[ri].slice();
          for (const ci of childColIdxs) {
            nextRow[ci] = parseDefaultLiteral(childCols[ci].dflt_value);
          }
          childData.rows[ri] = nextRow;
        }
      }
    }
  }
}

export function enforceParentUpdateFk(
  ctx: EngineContext,
  parentTable: string,
  parentCols: ColumnInfo[],
  oldParentRow: CellValue[],
  newParentRow: CellValue[],
): void {
  if (!ctx.foreignKeysEnabled) return;
  const parentKey = parentTable.toLowerCase();
  const parentConstraints = getTableConstraints(ctx, parentTable);

  for (const m of ctx.masterRows) {
    if (m.type !== 'table') continue;
    const childConstraints = getTableConstraints(ctx, m.name);
    for (const fk of childConstraints.foreignKeys) {
      if (fk.refTable.toLowerCase() !== parentKey) continue;
      const refColNames =
        fk.refColumns && fk.refColumns.length > 0
          ? fk.refColumns
          : parentConstraints.primaryKey;
      const parentColIdxs = refColNames.map((rc) =>
        parentCols.findIndex((c) => c.name.toLowerCase() === rc.toLowerCase()),
      );
      if (parentColIdxs.some((i) => i < 0)) continue;
      const oldVals = parentColIdxs.map((i) => oldParentRow[i]);
      const newVals = parentColIdxs.map((i) => newParentRow[i]);
      // Only act if at least one referenced key column actually changed
      const changed = oldVals.some(
        (ov, k) =>
          compareValues(
            ov,
            newVals[k],
            parentCols[parentColIdxs[k]].collation ?? 'BINARY',
          ) !== 0,
      );
      if (!changed || oldVals.some((v) => v === null || v === undefined))
        continue;

      const { data: childData, cols: childCols } = ctx.ensureMutableTable(
        m.name,
      );
      const childColIdxs = fk.columns.map((cc) =>
        childCols.findIndex((c) => c.name.toLowerCase() === cc.toLowerCase()),
      );
      if (childColIdxs.some((i) => i < 0)) continue;

      const matchingChildIndices: number[] = [];
      for (let ri = 0; ri < childData.rows.length; ri++) {
        const cRow = childData.rows[ri];
        let match = true;
        for (let k = 0; k < childColIdxs.length; k++) {
          const cv = cRow[childColIdxs[k]];
          if (
            cv === null ||
            cv === undefined ||
            compareValues(
              cv,
              oldVals[k],
              parentCols[parentColIdxs[k]].collation ?? 'BINARY',
            ) !== 0
          ) {
            match = false;
            break;
          }
        }
        if (match) matchingChildIndices.push(ri);
      }

      if (matchingChildIndices.length === 0) continue;

      if (fk.onUpdate === 'RESTRICT' || fk.onUpdate === 'NO ACTION') {
        throw new Error('FOREIGN KEY constraint failed');
      } else if (fk.onUpdate === 'CASCADE') {
        for (const ri of matchingChildIndices) {
          const oldChild = childData.rows[ri];
          const nextRow = oldChild.slice();
          for (let k = 0; k < childColIdxs.length; k++) {
            nextRow[childColIdxs[k]] = newVals[k];
          }
          childData.rows[ri] = nextRow;
          enforceParentUpdateFk(ctx, m.name, childCols, oldChild, nextRow);
        }
      } else if (fk.onUpdate === 'SET NULL') {
        for (const ri of matchingChildIndices) {
          const nextRow = childData.rows[ri].slice();
          for (const ci of childColIdxs) {
            nextRow[ci] = null;
          }
          childData.rows[ri] = nextRow;
        }
      } else if (fk.onUpdate === 'SET DEFAULT') {
        for (const ri of matchingChildIndices) {
          const nextRow = childData.rows[ri].slice();
          for (const ci of childColIdxs) {
            nextRow[ci] = parseDefaultLiteral(childCols[ci].dflt_value);
          }
          childData.rows[ri] = nextRow;
        }
      }
    }
  }
}
