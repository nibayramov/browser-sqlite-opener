import type {
  CellValue,
  CollationName,
  ColumnInfo,
  CompiledSource,
  QueryResult,
  RowScope,
  RowTuple,
} from '../core/types';
import {
  coerceByAffinity,
  coerceValueByAffinity,
  compareValues,
  getColumnAffinity,
  isTruthy,
} from '../core/values';
import { compileTupleExpr } from '../eval/compiler';
import {
  defaultColumnLabel,
  evalExpr,
  parseDefaultLiteral,
  type SubqueryExecutor,
  splitAndConjuncts,
} from '../eval/expressions';
import { substituteTriggerRefs } from '../eval/triggers';
import { getRowidAliasIndex } from '../schema/constraints';
import type {
  DeleteStatement,
  Expr,
  InsertStatement,
  SelectItem,
  SelectStatement,
  UpdateStatement,
} from '../sql/ast';
import { parseSqlExpr } from '../sql/parser';
import {
  computeGeneratedColumns,
  enforceParentDeleteFk,
  enforceParentUpdateFk,
  findUniqueOrPkConflict,
  getOrBuildPkIndex,
  getTableConstraints,
  validateNonUniqueConstraints,
} from './constraintsEnforcer';
import { tryMatchCachedTableIndex } from './secondaryIndex';
import { restoreSnapshot, takeSnapshot } from './transactions';
import type { DatabaseSnapshot, EngineContext } from './types';

function tableHasTriggers(ctx: EngineContext, tblKey: string): boolean {
  for (let i = 0; i < ctx.masterRows.length; i++) {
    const r = ctx.masterRows[i];
    if (r.type === 'trigger' && r.tbl_name.toLowerCase() === tblKey && r.sql)
      return true;
  }
  return false;
}

export function fireTriggers(
  ctx: EngineContext,
  timing: 'BEFORE' | 'AFTER',
  event: 'INSERT' | 'UPDATE' | 'DELETE',
  tableName: string,
  cols: ColumnInfo[],
  oldRow: CellValue[] | null,
  newRow: CellValue[] | null,
): void {
  const tblKey = tableName.toLowerCase();
  const triggers = ctx.masterRows.filter(
    (r) => r.type === 'trigger' && r.tbl_name.toLowerCase() === tblKey && r.sql,
  );
  if (triggers.length === 0) return;

  for (const trg of triggers) {
    const sql = trg.sql;
    if (!sql) continue;
    const hdrMatch = sql.match(
      /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s+(BEFORE|AFTER|INSTEAD\s+OF)?\s*(INSERT|UPDATE|DELETE)(?:\s+OF\s+[\s\S]*?)?\s+ON\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)(?:\s+FOR\s+EACH\s+ROW)?(?:\s+WHEN\s+([\s\S]*?))?\s+BEGIN\s+([\s\S]+)\s+END\s*;?\s*$/i,
    );
    if (!hdrMatch) continue;
    const trgTiming = (hdrMatch[1] ?? 'BEFORE')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
    const trgEvent = hdrMatch[2].toUpperCase();
    if (trgTiming !== timing || trgEvent !== event) continue;

    const whenSql = hdrMatch[3]?.trim();
    const bodySql = hdrMatch[4].trim();

    const scope: RowScope = {};
    cols.forEach((c, idx) => {
      const cn = c.name.toLowerCase();
      if (newRow) scope[`new.${cn}`] = newRow[idx];
      if (oldRow) scope[`old.${cn}`] = oldRow[idx];
    });

    if (whenSql) {
      const whenExpr = parseSqlExpr(whenSql);
      const execSubquery: SubqueryExecutor = (q, outer) =>
        ctx.executeSelect(q, performance.now(), outer);
      if (!isTruthy(evalExpr(whenExpr, scope, undefined, execSubquery))) {
        continue;
      }
    }

    const substitutedBody = substituteTriggerRefs(
      bodySql,
      cols,
      oldRow,
      newRow,
    );
    ctx.execRaw(substitutedBody);
  }
}

export function evalReturning(
  returning: SelectItem[],
  cols: ColumnInfo[],
  affectedRows: CellValue[][],
  tableName: string,
  execSubquery: SubqueryExecutor,
): { columns: string[]; values: CellValue[][] } {
  const expanded: { expr: Expr; label: string }[] = [];
  for (let i = 0; i < returning.length; i++) {
    const item = returning[i];
    if (item.expr.kind === 'star') {
      for (const c of cols) {
        expanded.push({
          expr: { kind: 'column', name: c.name },
          label: c.name,
        });
      }
    } else {
      expanded.push({
        expr: item.expr,
        label: item.alias ?? defaultColumnLabel(item.expr, i),
      });
    }
  }
  const alias = tableName.toLowerCase();
  const outValues: CellValue[][] = affectedRows.map((row) => {
    const scope: RowScope = {};
    cols.forEach((c, idx) => {
      const cn = c.name.toLowerCase();
      scope[cn] = row[idx];
      scope[`${alias}.${cn}`] = row[idx];
    });
    return expanded.map((it) =>
      evalExpr(it.expr, scope, undefined, execSubquery),
    );
  });
  return {
    columns: expanded.map((it) => it.label),
    values: outValues,
  };
}

export function executeInsert(
  ctx: EngineContext,
  stmt: InsertStatement,
  start: number,
): QueryResult {
  const { data, cols } = ctx.ensureMutableTable(stmt.table);
  const execSubquery: SubqueryExecutor = (q, outer) =>
    ctx.executeSelect(q, start, outer);
  const rowidIdx = getRowidAliasIndex(cols);
  const tblKey = stmt.table.toLowerCase();

  let rawValueRows: CellValue[][];
  if (stmt.literalRows) {
    rawValueRows = stmt.literalRows;
  } else if (stmt.select) {
    const selRes = ctx.executeSelect(stmt.select, start);
    rawValueRows = selRes.values;
  } else if (stmt.defaultValues) {
    rawValueRows = [[]];
  } else {
    const rowCount = stmt.rows.length;
    rawValueRows = new Array<CellValue[]>(rowCount);
    for (let r = 0; r < rowCount; r++) {
      const exprRow = stmt.rows[r];
      const eLen = exprRow.length;
      const vals = new Array<CellValue>(eLen);
      for (let c = 0; c < eLen; c++) {
        const e = exprRow[c];
        vals[c] =
          e.kind === 'literal'
            ? e.value
            : evalExpr(e, {}, undefined, execSubquery);
      }
      rawValueRows[r] = vals;
    }
  }

  const nonGenColIndices: number[] = [];
  let hasGenCols = false;
  for (let idx = 0; idx < cols.length; idx++) {
    if (cols[idx].generatedExpr === undefined) nonGenColIndices.push(idx);
    else hasGenCols = true;
  }

  // Hoist column index mapping & default row template outside the row loop
  let targetColIndices: number[] | null = null;
  if (!stmt.defaultValues && stmt.columns) {
    targetColIndices = stmt.columns.map((colName) => {
      const colIdx = cols.findIndex(
        (c) => c.name.toLowerCase() === colName.toLowerCase(),
      );
      if (colIdx === -1) {
        throw new Error(
          `No such column "${colName}" in table "${stmt.table}".`,
        );
      }
      return colIdx;
    });
  }
  const colCount = cols.length;
  const colAffinities = cols.map((c) => getColumnAffinity(c.type));
  const hasDynamicDefault = cols.some(
    (c) =>
      c.dflt_value !== null &&
      /CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP|\(/i.test(c.dflt_value),
  );
  const defaultTemplate = hasDynamicDefault
    ? null
    : cols.map((c) => parseDefaultLiteral(c.dflt_value));
  const allColsTargeted =
    !stmt.defaultValues &&
    targetColIndices !== null &&
    targetColIndices.length === colCount &&
    new Set(targetColIndices).size === colCount;
  const allColsIdentity =
    allColsTargeted &&
    (targetColIndices?.every((colIdx, i) => colIdx === i) ?? false);

  const hasTriggers = tableHasTriggers(ctx, tblKey);
  const hasReturning = !!(stmt.returning && stmt.returning.length > 0);
  const needsFullSnap =
    hasTriggers ||
    stmt.orAction === 'REPLACE' ||
    !!stmt.onConflict ||
    ctx.foreignKeysEnabled;
  const stmtSnap: DatabaseSnapshot | null = needsFullSnap
    ? takeSnapshot(ctx)
    : null;
  const startRowCount = data.rows.length;
  const prevAutoInc = ctx.autoIncSeq.get(tblKey);
  const prevLastRowid = ctx.lastInsertRowid;
  let curAutoIncSeq = prevAutoInc ?? 0;
  let autoIncDirty = false;
  const onRowChange = ctx.onRowChange;

  let pkIdx = getOrBuildPkIndex(ctx, stmt.table, cols, data);
  const constraints = getTableConstraints(ctx, stmt.table);
  let hasUniqueIndex = false;
  for (let i = 0; i < ctx.masterRows.length; i++) {
    const m = ctx.masterRows[i];
    if (
      m.type === 'index' &&
      m.tbl_name.toLowerCase() === tblKey &&
      m.sql &&
      /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(m.sql)
    ) {
      hasUniqueIndex = true;
      break;
    }
  }
  const simplePkOnly =
    constraints.uniqueGroups.length === 0 &&
    !hasUniqueIndex &&
    (constraints.primaryKey.length === 0 || pkIdx !== null);
  const hasNonUniqueConstraints =
    cols.some((c) => c.notnull) ||
    constraints.checks.length > 0 ||
    (ctx.foreignKeysEnabled && constraints.foreignKeys.length > 0);
  let inserted = 0;
  const returnedRows: CellValue[][] = [];

  try {
    for (let r = 0; r < rawValueRows.length; r++) {
      const rawVals = rawValueRows[r];
      let row: CellValue[];
      if (allColsIdentity) {
        if (colCount !== rawVals.length) {
          throw new Error(
            `Column count (${colCount}) does not match value count (${rawVals.length}).`,
          );
        }
        row = new Array<CellValue>(colCount);
        for (let i = 0; i < colCount; i++) {
          const v = rawVals[i];
          const aff = colAffinities[i];
          if (v === null || aff === 'BLOB') {
            row[i] = v;
          } else if (aff === 'TEXT') {
            row[i] = typeof v === 'string' ? v : coerceByAffinity(v, aff);
          } else {
            row[i] =
              typeof v === 'number' || typeof v === 'bigint'
                ? v
                : coerceByAffinity(v, aff);
          }
        }
      } else if (allColsTargeted && targetColIndices) {
        if (targetColIndices.length !== rawVals.length) {
          throw new Error(
            `Column count (${targetColIndices.length}) does not match value count (${rawVals.length}).`,
          );
        }
        row = new Array<CellValue>(colCount);
        for (let i = 0; i < colCount; i++) {
          const colIdx = targetColIndices[i];
          row[colIdx] = coerceByAffinity(rawVals[i], colAffinities[colIdx]);
        }
      } else {
        row = defaultTemplate
          ? defaultTemplate.slice()
          : cols.map((c) => parseDefaultLiteral(c.dflt_value));
        if (stmt.defaultValues) {
          // keep defaults
        } else if (targetColIndices) {
          if (targetColIndices.length !== rawVals.length) {
            throw new Error(
              `Column count (${targetColIndices.length}) does not match value count (${rawVals.length}).`,
            );
          }
          for (let i = 0; i < targetColIndices.length; i++) {
            const colIdx = targetColIndices[i];
            row[colIdx] = coerceByAffinity(rawVals[i], colAffinities[colIdx]);
          }
        } else {
          for (let i = 0; i < rawVals.length; i++) {
            const targetIdx =
              i < nonGenColIndices.length ? nonGenColIndices[i] : i;
            if (targetIdx < colCount) {
              row[targetIdx] = coerceByAffinity(
                rawVals[i],
                colAffinities[targetIdx],
              );
            }
          }
        }
      }

      if (rowidIdx >= 0) {
        let rid = row[rowidIdx];
        if (rid === null || rid === undefined) {
          let maxId = curAutoIncSeq;
          if (maxId === 0 && data.rows.length > 0) {
            for (let ri = 0; ri < data.rows.length; ri++) {
              const v = data.rows[ri][rowidIdx];
              if (typeof v === 'number' && v > maxId) maxId = v;
            }
          }
          rid = maxId + 1;
          row[rowidIdx] = rid;
        }
        if (typeof rid === 'number' && rid > curAutoIncSeq) {
          curAutoIncSeq = rid;
          autoIncDirty = true;
        }
      }

      if (hasGenCols) {
        computeGeneratedColumns(cols, row, execSubquery);
      }

      let conflict: {
        kind: 'pk' | 'unique';
        columns: string[];
        conflictRowIdx: number;
      } | null = null;
      if (simplePkOnly) {
        if (pkIdx) {
          const v = row[pkIdx.colIdx];
          if (v !== null && v !== undefined) {
            const hit = pkIdx.map.get(v === 0 ? 0 : v);
            if (hit !== undefined) {
              conflict = {
                kind: 'pk',
                columns: constraints.primaryKey,
                conflictRowIdx: hit,
              };
            }
          }
        }
      } else {
        conflict = findUniqueOrPkConflict(ctx, stmt.table, cols, data, row);
      }
      if (conflict) {
        if (stmt.orAction === 'IGNORE') {
          continue;
        }
        if (stmt.orAction === 'REPLACE') {
          const toRemove = new Set<number>();
          let c: ReturnType<typeof findUniqueOrPkConflict> = conflict;
          while (c) {
            toRemove.add(c.conflictRowIdx);
            c = findUniqueOrPkConflict(
              ctx,
              stmt.table,
              cols,
              data,
              row,
              toRemove,
            );
          }
          const sortedIdx = Array.from(toRemove).sort((a, b) => b - a);
          for (const ri of sortedIdx) {
            const oldRow = data.rows[ri];
            enforceParentDeleteFk(ctx, stmt.table, cols, oldRow);
            data.rows.splice(ri, 1);
          }
          ctx.pkIndexCache.delete(tblKey);
          validateNonUniqueConstraints(
            ctx,
            stmt.table,
            cols,
            row,
            execSubquery,
          );
          data.rows.push(row);
          pkIdx = getOrBuildPkIndex(ctx, stmt.table, cols, data);
          const repRowid =
            rowidIdx >= 0 &&
            (typeof row[rowidIdx] === 'number' ||
              typeof row[rowidIdx] === 'bigint')
              ? (row[rowidIdx] as number | bigint)
              : data.rows.length;
          ctx.lastInsertRowid = Number(repRowid);
          if (onRowChange) onRowChange('insert', stmt.table, repRowid, 'main');
          inserted++;
          if (hasReturning) returnedRows.push(row.slice());
          continue;
        }
        if (stmt.onConflict) {
          const targetCols = stmt.onConflict.targetCols;
          const targetMatches =
            !targetCols ||
            targetCols.length === 0 ||
            (targetCols.length === conflict.columns.length &&
              targetCols.every((tc) =>
                conflict.columns.some(
                  (cc) => cc.toLowerCase() === tc.toLowerCase(),
                ),
              ));
          if (targetMatches) {
            if (stmt.onConflict.action === 'NOTHING') {
              continue;
            }
            if (
              stmt.onConflict.action === 'UPDATE' &&
              stmt.onConflict.assignments
            ) {
              const existingRow = data.rows[conflict.conflictRowIdx];
              const scope: RowScope = {};
              const alias = stmt.table.toLowerCase();
              cols.forEach((c, i) => {
                const cn = c.name.toLowerCase();
                scope[cn] = existingRow[i];
                scope[`${alias}.${cn}`] = existingRow[i];
                scope[`excluded.${cn}`] = row[i];
              });
              if (
                !stmt.onConflict.where ||
                isTruthy(
                  evalExpr(
                    stmt.onConflict.where,
                    scope,
                    undefined,
                    execSubquery,
                  ),
                )
              ) {
                const updatedRow = existingRow.slice();
                for (const assign of stmt.onConflict.assignments) {
                  const colIdx = cols.findIndex(
                    (c) => c.name.toLowerCase() === assign.column.toLowerCase(),
                  );
                  if (colIdx === -1) {
                    throw new Error(
                      `No such column "${assign.column}" in table "${stmt.table}".`,
                    );
                  }
                  updatedRow[colIdx] = coerceValueByAffinity(
                    evalExpr(assign.value, scope, undefined, execSubquery),
                    cols[colIdx].type,
                  );
                }
                if (hasGenCols)
                  computeGeneratedColumns(cols, updatedRow, execSubquery);
                const updConflict = findUniqueOrPkConflict(
                  ctx,
                  stmt.table,
                  cols,
                  data,
                  updatedRow,
                  new Set([conflict.conflictRowIdx]),
                );
                if (updConflict) {
                  throw new Error(
                    `UNIQUE constraint failed: ${stmt.table}.${updConflict.columns.join(', ')}`,
                  );
                }
                validateNonUniqueConstraints(
                  ctx,
                  stmt.table,
                  cols,
                  updatedRow,
                  execSubquery,
                );
                data.rows[conflict.conflictRowIdx] = updatedRow;
                if (pkIdx) {
                  const oldPk = existingRow[pkIdx.colIdx];
                  const newPk = updatedRow[pkIdx.colIdx];
                  if (oldPk !== newPk) {
                    if (oldPk !== null && oldPk !== undefined)
                      pkIdx.map.delete(oldPk === 0 ? 0 : oldPk);
                    if (newPk !== null && newPk !== undefined)
                      pkIdx.map.set(
                        newPk === 0 ? 0 : newPk,
                        conflict.conflictRowIdx,
                      );
                  }
                }
                const updRowid =
                  rowidIdx >= 0 &&
                  (typeof updatedRow[rowidIdx] === 'number' ||
                    typeof updatedRow[rowidIdx] === 'bigint')
                    ? (updatedRow[rowidIdx] as number | bigint)
                    : conflict.conflictRowIdx + 1;
                if (onRowChange)
                  onRowChange('update', stmt.table, updRowid, 'main');
                inserted++;
                if (hasReturning) returnedRows.push(updatedRow.slice());
              }
              continue;
            }
          }
        }
        throw new Error(
          `${conflict.kind === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} constraint failed: ${stmt.table}.${conflict.columns.join(', ')}`,
        );
      }

      if (hasTriggers)
        fireTriggers(ctx, 'BEFORE', 'INSERT', stmt.table, cols, null, row);
      if (hasNonUniqueConstraints)
        validateNonUniqueConstraints(ctx, stmt.table, cols, row, execSubquery);
      const newIdx = data.rows.length;
      data.rows.push(row);
      if (pkIdx) {
        const pkVal = row[pkIdx.colIdx];
        if (pkVal !== null && pkVal !== undefined) {
          pkIdx.map.set(pkVal === 0 ? 0 : pkVal, newIdx);
        }
      }
      const insRowid: number | bigint =
        rowidIdx >= 0 &&
        (typeof row[rowidIdx] === 'number' || typeof row[rowidIdx] === 'bigint')
          ? (row[rowidIdx] as number | bigint)
          : data.rows.length;
      ctx.lastInsertRowid = Number(insRowid);
      if (onRowChange) onRowChange('insert', stmt.table, insRowid, 'main');
      if (hasTriggers)
        fireTriggers(ctx, 'AFTER', 'INSERT', stmt.table, cols, null, row);
      inserted++;
      if (hasReturning) returnedRows.push(row.slice());
    }
    if (autoIncDirty) {
      ctx.autoIncSeq.set(tblKey, curAutoIncSeq);
    }
  } catch (err) {
    if (stmtSnap) {
      restoreSnapshot(ctx, stmtSnap);
    } else {
      data.rows.length = startRowCount;
      if (prevAutoInc === undefined) ctx.autoIncSeq.delete(tblKey);
      else ctx.autoIncSeq.set(tblKey, prevAutoInc);
      ctx.lastInsertRowid = prevLastRowid;
      ctx.pkIndexCache.delete(tblKey);
    }
    throw err;
  }

  if (inserted > 0) ctx.markTableDirty(stmt.table);

  if (stmt.returning && stmt.returning.length > 0) {
    const ret = evalReturning(
      stmt.returning,
      cols,
      returnedRows,
      stmt.table,
      execSubquery,
    );
    return {
      columns: ret.columns,
      values: ret.values,
      executionTimeMs: performance.now() - start,
      rowsAffected: inserted,
    };
  }

  return {
    columns: [],
    values: [],
    executionTimeMs: performance.now() - start,
    rowsAffected: inserted,
  };
}

export function executeUpdate(
  ctx: EngineContext,
  stmt: UpdateStatement,
  start: number,
): QueryResult {
  const { data, cols } = ctx.ensureMutableTable(stmt.table);
  const execSubquery: SubqueryExecutor = (q, outer) =>
    ctx.executeSelect(q, start, outer);
  execSubquery.resolveSourceCols = (name: string) => {
    try {
      return ctx.getSourceColumnNames(name);
    } catch {
      return [];
    }
  };
  const targetAlias = (stmt.alias ?? stmt.table).toLowerCase();
  const targetTableLower = stmt.table.toLowerCase();

  const resolvedAssignments = stmt.assignments.map((assign) => {
    const colIdx = cols.findIndex(
      (c) => c.name.toLowerCase() === assign.column.toLowerCase(),
    );
    if (colIdx === -1) {
      throw new Error(
        `No such column "${assign.column}" in table "${stmt.table}".`,
      );
    }
    return { colIdx, value: assign.value, type: cols[colIdx].type };
  });
  const modifiedColIndices = new Set<number>(
    resolvedAssignments.map((a) => a.colIdx),
  );
  const hasGenCols = cols.some((c) => c.generatedExpr !== undefined);
  const hasTriggers = tableHasTriggers(ctx, targetTableLower);
  const hasReturning = !!(stmt.returning && stmt.returning.length > 0);
  const needsFullSnap = hasTriggers || ctx.foreignKeysEnabled;

  // Fast compiled single-table UPDATE path (no FROM, no ORDER BY)
  if (!stmt.from && (!stmt.orderBy || stmt.orderBy.length === 0)) {
    const colMap = new Map<string, number>();
    cols.forEach((c, i) => {
      colMap.set(c.name.toLowerCase(), i);
    });
    const singleSource: CompiledSource[] = [
      {
        alias: targetAlias,
        tableName: stmt.table,
        columns: cols.map((c) => c.name),
        colMap,
        collations: cols.map((c) => c.collation),
      },
    ];
    const whereFn = stmt.where
      ? compileTupleExpr(
          stmt.where,
          singleSource,
          undefined,
          undefined,
          execSubquery,
        )
      : null;
    const assignFns = resolvedAssignments.map((a) => ({
      colIdx: a.colIdx,
      affinity: getColumnAffinity(a.type),
      fn: compileTupleExpr(
        a.value,
        singleSource,
        undefined,
        undefined,
        execSubquery,
      ),
    }));

    const tmpTuple: RowTuple = [null];
    const rows = data.rows;
    const pkIdx = getOrBuildPkIndex(ctx, stmt.table, cols, data);
    const pkModified = pkIdx !== null && modifiedColIndices.has(pkIdx.colIdx);
    const constraints = getTableConstraints(ctx, stmt.table);
    let hasUniqueIndex = false;
    for (let i = 0; i < ctx.masterRows.length; i++) {
      const m = ctx.masterRows[i];
      if (
        m.type === 'index' &&
        m.tbl_name.toLowerCase() === targetTableLower &&
        m.sql &&
        /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(m.sql)
      ) {
        hasUniqueIndex = true;
        break;
      }
    }
    const needUniqueCheck =
      pkModified ||
      constraints.primaryKey.length > 1 ||
      (constraints.primaryKey.length === 1 && pkIdx === null) ||
      constraints.uniqueGroups.length > 0 ||
      hasUniqueIndex;
    const needNonUniqueCheck =
      cols.some((c, idx) => c.notnull && modifiedColIndices.has(idx)) ||
      constraints.checks.length > 0 ||
      (ctx.foreignKeysEnabled && constraints.foreignKeys.length > 0);
    const canThrow =
      needUniqueCheck ||
      needNonUniqueCheck ||
      hasTriggers ||
      ctx.foreignKeysEnabled;

    const updRowidIdx = getRowidAliasIndex(cols);
    // Ultra-fast single-pass UPDATE when no LIMIT/constraints/triggers/RETURNING
    if (stmt.limit === undefined && !canThrow && !hasGenCols && !hasReturning) {
      let updated = 0;
      const updatedRowIndices: number[] = [];
      let tooManyForPatch = false;
      const aLen = assignFns.length;
      const idxMatch = stmt.where
        ? tryMatchCachedTableIndex(
            ctx,
            stmt.table,
            data,
            cols,
            splitAndConjuncts(stmt.where),
            singleSource,
            execSubquery,
          )
        : null;
      if (idxMatch) {
        const rIdx = idxMatch.slice.rowIndices;
        const lo = idxMatch.lo;
        const hi = idxMatch.hi;
        const checkWhere = !idxMatch.coveredAll && whereFn !== null;
        for (let k = lo; k < hi; k++) {
          const ri = rIdx[k];
          const oldRow = rows[ri];
          tmpTuple[0] = oldRow;
          if (checkWhere && whereFn && !isTruthy(whereFn(tmpTuple))) continue;
          const newRow = oldRow.slice();
          for (let a = 0; a < aLen; a++) {
            const af = assignFns[a];
            newRow[af.colIdx] = coerceByAffinity(af.fn(tmpTuple), af.affinity);
          }
          rows[ri] = newRow;
          if (ctx.onRowChange) {
            const rid =
              updRowidIdx >= 0 &&
              (typeof newRow[updRowidIdx] === 'number' ||
                typeof newRow[updRowidIdx] === 'bigint')
                ? (newRow[updRowidIdx] as number | bigint)
                : ri + 1;
            ctx.onRowChange('update', stmt.table, rid, 'main');
          }
          updated++;
          if (!tooManyForPatch) {
            if (updatedRowIndices.length < 512) updatedRowIndices.push(ri);
            else tooManyForPatch = true;
          }
        }
      } else {
        for (let ri = 0; ri < rows.length; ri++) {
          const oldRow = rows[ri];
          tmpTuple[0] = oldRow;
          if (whereFn && !isTruthy(whereFn(tmpTuple))) continue;
          const newRow = oldRow.slice();
          for (let a = 0; a < aLen; a++) {
            const af = assignFns[a];
            newRow[af.colIdx] = coerceByAffinity(af.fn(tmpTuple), af.affinity);
          }
          rows[ri] = newRow;
          if (ctx.onRowChange) {
            const rid =
              updRowidIdx >= 0 &&
              (typeof newRow[updRowidIdx] === 'number' ||
                typeof newRow[updRowidIdx] === 'bigint')
                ? (newRow[updRowidIdx] as number | bigint)
                : ri + 1;
            ctx.onRowChange('update', stmt.table, rid, 'main');
          }
          updated++;
          if (!tooManyForPatch) {
            if (updatedRowIndices.length < 512) updatedRowIndices.push(ri);
            else tooManyForPatch = true;
          }
        }
      }
      if (updated > 0) {
        if (tooManyForPatch) ctx.markTableDirty(stmt.table, modifiedColIndices);
        else
          ctx.markTableRowsPatched(
            stmt.table,
            updatedRowIndices,
            modifiedColIndices,
          );
      }
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
        rowsAffected: updated,
      };
    }

    const matchedRowIndices: number[] = [];
    const off = stmt.offset ?? 0;
    const maxNeeded = stmt.limit !== undefined ? off + stmt.limit : Infinity;

    for (let ri = 0; ri < rows.length; ri++) {
      if (whereFn) {
        tmpTuple[0] = rows[ri];
        if (!isTruthy(whereFn(tmpTuple))) continue;
      }
      matchedRowIndices.push(ri);
      if (matchedRowIndices.length >= maxNeeded) break;
    }

    const finalIndices =
      stmt.limit !== undefined
        ? matchedRowIndices.slice(off, off + stmt.limit)
        : matchedRowIndices;

    const stmtSnap: DatabaseSnapshot | null = needsFullSnap
      ? takeSnapshot(ctx)
      : null;
    const backups: { rowIdx: number; oldRow: CellValue[] }[] = [];
    let updated = 0;
    const updatedRowIndices: number[] = [];
    let tooManyForPatch = false;
    const returnedRows: CellValue[][] = [];

    try {
      for (let i = 0; i < finalIndices.length; i++) {
        const ri = finalIndices[i];
        const oldRow = rows[ri];
        const newRow = oldRow.slice();
        tmpTuple[0] = oldRow;
        for (let a = 0; a < assignFns.length; a++) {
          const af = assignFns[a];
          newRow[af.colIdx] = coerceByAffinity(af.fn(tmpTuple), af.affinity);
        }
        if (hasGenCols) computeGeneratedColumns(cols, newRow, execSubquery);

        if (needUniqueCheck) {
          const conflict = findUniqueOrPkConflict(
            ctx,
            stmt.table,
            cols,
            data,
            newRow,
            new Set([ri]),
            modifiedColIndices,
          );
          if (conflict) {
            if (stmt.orAction === 'IGNORE') continue;
            throw new Error(
              `${conflict.kind === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} constraint failed: ${stmt.table}.${conflict.columns.join(', ')}`,
            );
          }
        }
        if (hasTriggers)
          fireTriggers(
            ctx,
            'BEFORE',
            'UPDATE',
            stmt.table,
            cols,
            oldRow,
            newRow,
          );
        if (needNonUniqueCheck)
          validateNonUniqueConstraints(
            ctx,
            stmt.table,
            cols,
            newRow,
            execSubquery,
          );
        if (!needsFullSnap && canThrow) backups.push({ rowIdx: ri, oldRow });
        rows[ri] = newRow;
        if (pkModified && pkIdx) {
          const oldPk = oldRow[pkIdx.colIdx];
          const newPk = newRow[pkIdx.colIdx];
          if (oldPk !== newPk) {
            if (oldPk !== null && oldPk !== undefined)
              pkIdx.map.delete(oldPk === 0 ? 0 : oldPk);
            if (newPk !== null && newPk !== undefined)
              pkIdx.map.set(newPk === 0 ? 0 : newPk, ri);
          }
        }
        if (ctx.onRowChange) {
          const rid =
            updRowidIdx >= 0 &&
            (typeof newRow[updRowidIdx] === 'number' ||
              typeof newRow[updRowidIdx] === 'bigint')
              ? (newRow[updRowidIdx] as number | bigint)
              : ri + 1;
          ctx.onRowChange('update', stmt.table, rid, 'main');
        }
        if (ctx.foreignKeysEnabled)
          enforceParentUpdateFk(ctx, stmt.table, cols, oldRow, newRow);
        if (hasTriggers)
          fireTriggers(
            ctx,
            'AFTER',
            'UPDATE',
            stmt.table,
            cols,
            oldRow,
            newRow,
          );
        updated++;
        if (!tooManyForPatch) {
          if (updatedRowIndices.length < 512) updatedRowIndices.push(ri);
          else tooManyForPatch = true;
        }
        if (hasReturning) returnedRows.push(newRow.slice());
      }
    } catch (err) {
      if (stmtSnap) {
        restoreSnapshot(ctx, stmtSnap);
      } else {
        for (let i = backups.length - 1; i >= 0; i--) {
          rows[backups[i].rowIdx] = backups[i].oldRow;
        }
        if (pkModified) ctx.pkIndexCache.delete(targetTableLower);
      }
      throw err;
    }

    if (updated > 0) {
      if (tooManyForPatch || hasGenCols) ctx.markTableDirty(stmt.table);
      else
        ctx.markTableRowsPatched(
          stmt.table,
          updatedRowIndices,
          modifiedColIndices,
        );
    }

    if (stmt.returning && stmt.returning.length > 0) {
      const ret = evalReturning(
        stmt.returning,
        cols,
        returnedRows,
        stmt.table,
        execSubquery,
      );
      return {
        columns: ret.columns,
        values: ret.values,
        executionTimeMs: performance.now() - start,
        rowsAffected: updated,
      };
    }

    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: updated,
    };
  }

  let matches: { rowIdx: number; scope: RowScope }[] = [];

  if (stmt.from) {
    const fromSelect: SelectStatement = {
      kind: 'select',
      distinct: false,
      items: [{ expr: { kind: 'star' } }],
      from: stmt.from,
      joins: stmt.joins ?? [],
      groupBy: [],
      orderBy: [],
    };
    const fromRes = ctx.executeSelect(fromSelect, start);
    const fromAlias = (stmt.from.alias ?? stmt.from.name).toLowerCase();
    const fromSources: { alias: string; tableName: string; cols: string[] }[] =
      [
        {
          alias: fromAlias,
          tableName: stmt.from.name.toLowerCase(),
          cols: stmt.from.subquery
            ? fromRes.columns
            : ctx.getSourceColumnNames(stmt.from.name),
        },
      ];
    for (const j of stmt.joins ?? []) {
      fromSources.push({
        alias: (j.table.alias ?? j.table.name).toLowerCase(),
        tableName: j.table.name.toLowerCase(),
        cols: ctx.getSourceColumnNames(j.table.name),
      });
    }

    const matchedTargetRows = new Set<number>();
    for (let ri = 0; ri < data.rows.length; ri++) {
      const row = data.rows[ri];
      for (const fRow of fromRes.values) {
        const scope: RowScope = {};
        let offset = 0;
        for (const fs of fromSources) {
          for (
            let ci = 0;
            ci < fs.cols.length && offset + ci < fRow.length;
            ci++
          ) {
            const cn = fs.cols[ci].toLowerCase();
            const val = fRow[offset + ci];
            if (!(cn in scope)) scope[cn] = val;
            scope[`${fs.alias}.${cn}`] = val;
            scope[`${fs.tableName}.${cn}`] = val;
          }
          offset += fs.cols.length;
        }
        cols.forEach((c, i) => {
          const cn = c.name.toLowerCase();
          scope[cn] = row[i];
          scope[`${targetAlias}.${cn}`] = row[i];
          scope[`${targetTableLower}.${cn}`] = row[i];
        });
        if (
          !stmt.where ||
          isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))
        ) {
          if (!matchedTargetRows.has(ri)) {
            matchedTargetRows.add(ri);
            matches.push({ rowIdx: ri, scope });
          }
        }
      }
    }
  } else {
    for (let ri = 0; ri < data.rows.length; ri++) {
      const row = data.rows[ri];
      const scope: RowScope = {};
      cols.forEach((c, i) => {
        const cn = c.name.toLowerCase();
        scope[cn] = row[i];
        scope[`${targetAlias}.${cn}`] = row[i];
        scope[`${targetTableLower}.${cn}`] = row[i];
      });
      if (
        !stmt.where ||
        isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))
      ) {
        matches.push({ rowIdx: ri, scope });
      }
    }
  }

  if (stmt.orderBy && stmt.orderBy.length > 0) {
    const ordSpecs = stmt.orderBy;
    matches.sort((a, b) => {
      for (const ord of ordSpecs) {
        const va = evalExpr(ord.expr, a.scope, undefined, execSubquery);
        const vb = evalExpr(ord.expr, b.scope, undefined, execSubquery);
        const col = (ord.collation ??
          (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName;
        const cmp = compareValues(va, vb, col);
        if (cmp !== 0) return ord.direction === 'DESC' ? -cmp : cmp;
      }
      return 0;
    });
  }
  if (stmt.limit !== undefined) {
    const off = stmt.offset ?? 0;
    matches = matches.slice(off, off + stmt.limit);
  }

  const stmtSnap = takeSnapshot(ctx);
  let updated = 0;
  const returnedRows: CellValue[][] = [];

  try {
    for (const m of matches) {
      const oldRow = data.rows[m.rowIdx].slice();
      const newRow = oldRow.slice();
      for (const assign of resolvedAssignments) {
        newRow[assign.colIdx] = coerceValueByAffinity(
          evalExpr(assign.value, m.scope, undefined, execSubquery),
          assign.type,
        );
      }
      if (hasGenCols) computeGeneratedColumns(cols, newRow, execSubquery);

      const conflict = findUniqueOrPkConflict(
        ctx,
        stmt.table,
        cols,
        data,
        newRow,
        new Set([m.rowIdx]),
        modifiedColIndices,
      );
      if (conflict) {
        if (stmt.orAction === 'IGNORE') continue;
        throw new Error(
          `${conflict.kind === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} constraint failed: ${stmt.table}.${conflict.columns.join(', ')}`,
        );
      }
      if (hasTriggers)
        fireTriggers(ctx, 'BEFORE', 'UPDATE', stmt.table, cols, oldRow, newRow);
      validateNonUniqueConstraints(ctx, stmt.table, cols, newRow, execSubquery);
      data.rows[m.rowIdx] = newRow;
      if (ctx.onRowChange) {
        const updRowidIdx2 = getRowidAliasIndex(cols);
        const rid =
          updRowidIdx2 >= 0 &&
          (typeof newRow[updRowidIdx2] === 'number' ||
            typeof newRow[updRowidIdx2] === 'bigint')
            ? (newRow[updRowidIdx2] as number | bigint)
            : m.rowIdx + 1;
        ctx.onRowChange('update', stmt.table, rid, 'main');
      }
      if (ctx.foreignKeysEnabled)
        enforceParentUpdateFk(ctx, stmt.table, cols, oldRow, newRow);
      if (hasTriggers)
        fireTriggers(ctx, 'AFTER', 'UPDATE', stmt.table, cols, oldRow, newRow);
      updated++;
      if (hasReturning) returnedRows.push(newRow.slice());
    }
    ctx.pkIndexCache.delete(targetTableLower);
  } catch (err) {
    restoreSnapshot(ctx, stmtSnap);
    throw err;
  }

  if (updated > 0) ctx.markTableDirty(stmt.table);

  if (stmt.returning && stmt.returning.length > 0) {
    const ret = evalReturning(
      stmt.returning,
      cols,
      returnedRows,
      stmt.table,
      execSubquery,
    );
    return {
      columns: ret.columns,
      values: ret.values,
      executionTimeMs: performance.now() - start,
      rowsAffected: updated,
    };
  }

  return {
    columns: [],
    values: [],
    executionTimeMs: performance.now() - start,
    rowsAffected: updated,
  };
}

export function executeDelete(
  ctx: EngineContext,
  stmt: DeleteStatement,
  start: number,
): QueryResult {
  const { data, cols } = ctx.ensureMutableTable(stmt.table);
  const execSubquery: SubqueryExecutor = (q, outer) =>
    ctx.executeSelect(q, start, outer);
  const targetAlias = (stmt.alias ?? stmt.table).toLowerCase();
  const targetTableLower = stmt.table.toLowerCase();

  const hasTriggers = tableHasTriggers(ctx, targetTableLower);
  const hasReturning = !!(stmt.returning && stmt.returning.length > 0);

  // Ultra-fast single-pass DELETE when no ORDER BY / LIMIT / triggers / FK / RETURNING
  if (
    (!stmt.orderBy || stmt.orderBy.length === 0) &&
    stmt.limit === undefined &&
    !hasTriggers &&
    !ctx.foreignKeysEnabled &&
    !hasReturning
  ) {
    const rows = data.rows;
    let deleted = 0;
    if (!stmt.where) {
      deleted = rows.length;
      data.rows = [];
    } else {
      const colMap = new Map<string, number>();
      cols.forEach((c, i) => {
        colMap.set(c.name.toLowerCase(), i);
      });
      const singleSource: CompiledSource[] = [
        {
          alias: targetAlias,
          tableName: stmt.table,
          columns: cols.map((c) => c.name),
          colMap,
          collations: cols.map((c) => c.collation),
        },
      ];
      const delRowidIdx = getRowidAliasIndex(cols);
      const whereFn = compileTupleExpr(
        stmt.where,
        singleSource,
        undefined,
        undefined,
        execSubquery,
      );
      const tmpTuple: RowTuple = [null];
      const kept: CellValue[][] = [];
      for (let ri = 0; ri < rows.length; ri++) {
        const r = rows[ri];
        tmpTuple[0] = r;
        if (isTruthy(whereFn(tmpTuple))) {
          if (ctx.onRowChange) {
            const rid =
              delRowidIdx >= 0 &&
              (typeof r[delRowidIdx] === 'number' ||
                typeof r[delRowidIdx] === 'bigint')
                ? (r[delRowidIdx] as number | bigint)
                : ri + 1;
            ctx.onRowChange('delete', stmt.table, rid, 'main');
          }
          deleted++;
        } else {
          kept.push(r);
        }
      }
      if (deleted > 0) data.rows = kept;
    }
    if (deleted > 0) {
      ctx.pkIndexCache.delete(targetTableLower);
      ctx.markTableDirty(stmt.table);
    }
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: deleted,
    };
  }

  let matches: { rowIdx: number; scope: RowScope }[] = [];
  if (!stmt.orderBy || stmt.orderBy.length === 0) {
    const colMap = new Map<string, number>();
    cols.forEach((c, i) => {
      colMap.set(c.name.toLowerCase(), i);
    });
    const singleSource: CompiledSource[] = [
      {
        alias: targetAlias,
        tableName: stmt.table,
        columns: cols.map((c) => c.name),
        colMap,
        collations: cols.map((c) => c.collation),
      },
    ];
    const whereFn = stmt.where
      ? compileTupleExpr(
          stmt.where,
          singleSource,
          undefined,
          undefined,
          execSubquery,
        )
      : null;
    const tmpTuple: RowTuple = [null];
    const off = stmt.offset ?? 0;
    const maxNeeded = stmt.limit !== undefined ? off + stmt.limit : Infinity;
    for (let ri = 0; ri < data.rows.length; ri++) {
      if (whereFn) {
        tmpTuple[0] = data.rows[ri];
        if (!isTruthy(whereFn(tmpTuple))) continue;
      }
      matches.push({ rowIdx: ri, scope: {} });
      if (matches.length >= maxNeeded) break;
    }
    if (stmt.limit !== undefined) {
      matches = matches.slice(off, off + stmt.limit);
    }
  } else {
    for (let ri = 0; ri < data.rows.length; ri++) {
      const row = data.rows[ri];
      const scope: RowScope = {};
      cols.forEach((c, i) => {
        const cn = c.name.toLowerCase();
        scope[cn] = row[i];
        scope[`${targetAlias}.${cn}`] = row[i];
        scope[`${targetTableLower}.${cn}`] = row[i];
      });
      if (
        !stmt.where ||
        isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))
      ) {
        matches.push({ rowIdx: ri, scope });
      }
    }
    const ordSpecs = stmt.orderBy;
    matches.sort((a, b) => {
      for (const ord of ordSpecs) {
        const va = evalExpr(ord.expr, a.scope, undefined, execSubquery);
        const vb = evalExpr(ord.expr, b.scope, undefined, execSubquery);
        const col = (ord.collation ??
          (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName;
        const cmp = compareValues(va, vb, col);
        if (cmp !== 0) return ord.direction === 'DESC' ? -cmp : cmp;
      }
      return 0;
    });
    if (stmt.limit !== undefined) {
      const off = stmt.offset ?? 0;
      matches = matches.slice(off, off + stmt.limit);
    }
  }

  const needsFullSnap = hasTriggers || ctx.foreignKeysEnabled;
  const stmtSnap: DatabaseSnapshot | null = needsFullSnap
    ? takeSnapshot(ctx)
    : null;
  const returnedRows: CellValue[][] = [];
  const deleteSet = new Set(matches.map((m) => m.rowIdx));

  try {
    const delRowidIdx2 = getRowidAliasIndex(cols);
    const shouldFireDelHook = Boolean(
      ctx.onRowChange && (stmt.where || hasTriggers),
    );
    const deletedRows =
      hasTriggers || ctx.foreignKeysEnabled || hasReturning || shouldFireDelHook
        ? matches.map((m) => ({
            rowIdx: m.rowIdx,
            row: data.rows[m.rowIdx].slice(),
          }))
        : [];

    if (deleteSet.size > 0) {
      if (deleteSet.size === data.rows.length) {
        data.rows = [];
      } else {
        const kept: CellValue[][] = [];
        for (let ri = 0; ri < data.rows.length; ri++) {
          if (!deleteSet.has(ri)) kept.push(data.rows[ri]);
        }
        data.rows = kept;
      }
      ctx.pkIndexCache.delete(targetTableLower);
    }

    if (hasTriggers || ctx.foreignKeysEnabled || shouldFireDelHook) {
      for (const entry of deletedRows) {
        const oldRow = entry.row;
        if (hasTriggers)
          fireTriggers(ctx, 'BEFORE', 'DELETE', stmt.table, cols, oldRow, null);
        if (shouldFireDelHook) {
          const rid =
            delRowidIdx2 >= 0 &&
            (typeof oldRow[delRowidIdx2] === 'number' ||
              typeof oldRow[delRowidIdx2] === 'bigint')
              ? (oldRow[delRowidIdx2] as number | bigint)
              : entry.rowIdx + 1;
          ctx.onRowChange?.('delete', stmt.table, rid, 'main');
        }
        if (ctx.foreignKeysEnabled)
          enforceParentDeleteFk(ctx, stmt.table, cols, oldRow);
        if (hasTriggers)
          fireTriggers(ctx, 'AFTER', 'DELETE', stmt.table, cols, oldRow, null);
        if (hasReturning) returnedRows.push(oldRow);
      }
    } else if (hasReturning) {
      for (const entry of deletedRows) returnedRows.push(entry.row);
    }
  } catch (err) {
    if (stmtSnap) restoreSnapshot(ctx, stmtSnap);
    throw err;
  }

  const deleted = matches.length;
  if (deleted > 0) ctx.markTableDirty(stmt.table);

  if (stmt.returning && stmt.returning.length > 0) {
    const ret = evalReturning(
      stmt.returning,
      cols,
      returnedRows,
      stmt.table,
      execSubquery,
    );
    return {
      columns: ret.columns,
      values: ret.values,
      executionTimeMs: performance.now() - start,
      rowsAffected: deleted,
    };
  }

  return {
    columns: [],
    values: [],
    executionTimeMs: performance.now() - start,
    rowsAffected: deleted,
  };
}
