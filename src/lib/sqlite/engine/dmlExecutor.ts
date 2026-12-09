import type { CellValue, CollationName, ColumnInfo, QueryResult } from '../core/types';
import type { RowScope } from '../core/types';
import { coerceValueByAffinity, compareValues, isTruthy } from '../core/values';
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
  defaultColumnLabel,
  evalExpr,
  parseDefaultLiteral,
  type SubqueryExecutor,
} from '../eval/expressions';
import { substituteTriggerRefs } from '../eval/triggers';
import {
  computeGeneratedColumns,
  enforceParentDeleteFk,
  enforceParentUpdateFk,
  findUniqueOrPkConflict,
  validateNonUniqueConstraints,
} from './constraintsEnforcer';
import { restoreSnapshot, takeSnapshot } from './transactions';
import type { EngineContext } from './types';

export function fireTriggers(
  ctx: EngineContext,
  timing: 'BEFORE' | 'AFTER',
  event: 'INSERT' | 'UPDATE' | 'DELETE',
  tableName: string,
  cols: ColumnInfo[],
  oldRow: CellValue[] | null,
  newRow: CellValue[] | null
): void {
  const tblKey = tableName.toLowerCase();
  const triggers = ctx.masterRows.filter(
    (r) => r.type === 'trigger' && r.tbl_name.toLowerCase() === tblKey && r.sql
  );
  if (triggers.length === 0) return;

  for (const trg of triggers) {
    const sql = trg.sql!;
    const hdrMatch = sql.match(
      /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s+(BEFORE|AFTER|INSTEAD\s+OF)?\s*(INSERT|UPDATE|DELETE)(?:\s+OF\s+[\s\S]*?)?\s+ON\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)(?:\s+FOR\s+EACH\s+ROW)?(?:\s+WHEN\s+([\s\S]*?))?\s+BEGIN\s+([\s\S]+)\s+END\s*;?\s*$/i
    );
    if (!hdrMatch) continue;
    const trgTiming = (hdrMatch[1] ?? 'BEFORE').replace(/\s+/g, ' ').trim().toUpperCase();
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
      const execSubquery: SubqueryExecutor = (q, outer) => ctx.executeSelect(q, performance.now(), outer);
      if (!isTruthy(evalExpr(whenExpr, scope, undefined, execSubquery))) {
        continue;
      }
    }

    const substitutedBody = substituteTriggerRefs(bodySql, cols, oldRow, newRow);
    ctx.exec(substitutedBody);
  }
}

export function evalReturning(
  returning: SelectItem[],
  cols: ColumnInfo[],
  affectedRows: CellValue[][],
  tableName: string,
  execSubquery: SubqueryExecutor
): { columns: string[]; values: CellValue[][] } {
  const expanded: { expr: Expr; label: string }[] = [];
  for (let i = 0; i < returning.length; i++) {
    const item = returning[i];
    if (item.expr.kind === 'star') {
      for (const c of cols) {
        expanded.push({ expr: { kind: 'column', name: c.name }, label: c.name });
      }
    } else {
      expanded.push({ expr: item.expr, label: item.alias ?? defaultColumnLabel(item.expr, i) });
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
    return expanded.map((it) => evalExpr(it.expr, scope, undefined, execSubquery));
  });
  return {
    columns: expanded.map((it) => it.label),
    values: outValues,
  };
}

export function executeInsert(
  ctx: EngineContext,
  stmt: InsertStatement,
  start: number
): QueryResult {
  const { data, cols } = ctx.ensureMutableTable(stmt.table);
  const execSubquery: SubqueryExecutor = (q, outer) => ctx.executeSelect(q, start, outer);
  const rowidIdx = getRowidAliasIndex(cols);
  const tblKey = stmt.table.toLowerCase();

  let rawValueRows: CellValue[][];
  if (stmt.select) {
    const selRes = ctx.executeSelect(stmt.select, start);
    rawValueRows = selRes.values;
  } else if (stmt.defaultValues) {
    rawValueRows = [[]];
  } else {
    rawValueRows = stmt.rows.map((exprRow) =>
      exprRow.map((e) => evalExpr(e, {}, undefined, execSubquery))
    );
  }

  const nonGenColIndices: number[] = [];
  cols.forEach((c, idx) => {
    if (c.generatedExpr === undefined) nonGenColIndices.push(idx);
  });

  const stmtSnap = takeSnapshot(ctx);
  let inserted = 0;
  const returnedRows: CellValue[][] = [];

  try {
    for (const rawVals of rawValueRows) {
      const row: CellValue[] = cols.map((c) => parseDefaultLiteral(c.dflt_value));
      if (stmt.defaultValues) {
        // keep defaults
      } else if (stmt.columns) {
        if (stmt.columns.length !== rawVals.length) {
          throw new Error(
            `Column count (${stmt.columns.length}) does not match value count (${rawVals.length}).`
          );
        }
        stmt.columns.forEach((colName, i) => {
          const colIdx = cols.findIndex((c) => c.name.toLowerCase() === colName.toLowerCase());
          if (colIdx === -1) {
            throw new Error(`No such column "${colName}" in table "${stmt.table}".`);
          }
          row[colIdx] = coerceValueByAffinity(rawVals[i], cols[colIdx].type);
        });
      } else {
        for (let i = 0; i < rawVals.length; i++) {
          const targetIdx = i < nonGenColIndices.length ? nonGenColIndices[i] : i;
          if (targetIdx < cols.length) {
            row[targetIdx] = coerceValueByAffinity(rawVals[i], cols[targetIdx].type);
          }
        }
      }

      if (rowidIdx >= 0 && (row[rowidIdx] === null || row[rowidIdx] === undefined)) {
        let maxId = ctx.autoIncSeq.get(tblKey) ?? 0;
        for (const existing of data.rows) {
          const v = existing[rowidIdx];
          if (typeof v === 'number' && v > maxId) maxId = v;
        }
        row[rowidIdx] = maxId + 1;
      }
      if (rowidIdx >= 0 && typeof row[rowidIdx] === 'number') {
        const curSeq = ctx.autoIncSeq.get(tblKey) ?? 0;
        if ((row[rowidIdx] as number) > curSeq) {
          ctx.autoIncSeq.set(tblKey, row[rowidIdx] as number);
        }
      }

      computeGeneratedColumns(cols, row, execSubquery);

      const conflict = findUniqueOrPkConflict(ctx, stmt.table, cols, data, row);
      if (conflict) {
        if (stmt.orAction === 'IGNORE') {
          continue;
        }
        if (stmt.orAction === 'REPLACE') {
          const toRemove = new Set<number>();
          let c: ReturnType<typeof findUniqueOrPkConflict> = conflict;
          while (c) {
            toRemove.add(c.conflictRowIdx);
            c = findUniqueOrPkConflict(ctx, stmt.table, cols, data, row, toRemove);
          }
          const sortedIdx = Array.from(toRemove).sort((a, b) => b - a);
          for (const ri of sortedIdx) {
            const oldRow = data.rows[ri];
            enforceParentDeleteFk(ctx, stmt.table, cols, oldRow);
            data.rows.splice(ri, 1);
          }
          validateNonUniqueConstraints(ctx, stmt.table, cols, row, execSubquery);
          data.rows.push(row);
          inserted++;
          returnedRows.push(row.slice());
          continue;
        }
        if (stmt.onConflict) {
          const targetCols = stmt.onConflict.targetCols;
          const targetMatches =
            !targetCols ||
            targetCols.length === 0 ||
            (targetCols.length === conflict.columns.length &&
              targetCols.every((tc) => conflict.columns.some((cc) => cc.toLowerCase() === tc.toLowerCase())));
          if (targetMatches) {
            if (stmt.onConflict.action === 'NOTHING') {
              continue;
            }
            if (stmt.onConflict.action === 'UPDATE' && stmt.onConflict.assignments) {
              const existingRow = data.rows[conflict.conflictRowIdx];
              const scope: RowScope = {};
              const alias = stmt.table.toLowerCase();
              cols.forEach((c, i) => {
                const cn = c.name.toLowerCase();
                scope[cn] = existingRow[i];
                scope[`${alias}.${cn}`] = existingRow[i];
                scope[`excluded.${cn}`] = row[i];
              });
              if (!stmt.onConflict.where || isTruthy(evalExpr(stmt.onConflict.where, scope, undefined, execSubquery))) {
                const updatedRow = existingRow.slice();
                for (const assign of stmt.onConflict.assignments) {
                  const colIdx = cols.findIndex((c) => c.name.toLowerCase() === assign.column.toLowerCase());
                  if (colIdx === -1) {
                    throw new Error(`No such column "${assign.column}" in table "${stmt.table}".`);
                  }
                  updatedRow[colIdx] = coerceValueByAffinity(
                    evalExpr(assign.value, scope, undefined, execSubquery),
                    cols[colIdx].type
                  );
                }
                computeGeneratedColumns(cols, updatedRow, execSubquery);
                const updConflict = findUniqueOrPkConflict(
                  ctx,
                  stmt.table,
                  cols,
                  data,
                  updatedRow,
                  new Set([conflict.conflictRowIdx])
                );
                if (updConflict) {
                  throw new Error(`UNIQUE constraint failed: ${stmt.table}.${updConflict.columns.join(', ')}`);
                }
                validateNonUniqueConstraints(ctx, stmt.table, cols, updatedRow, execSubquery);
                data.rows[conflict.conflictRowIdx] = updatedRow;
                inserted++;
                returnedRows.push(updatedRow.slice());
              }
              continue;
            }
          }
        }
        throw new Error(
          `${conflict.kind === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} constraint failed: ${stmt.table}.${conflict.columns.join(', ')}`
        );
      }

      fireTriggers(ctx, 'BEFORE', 'INSERT', stmt.table, cols, null, row);
      validateNonUniqueConstraints(ctx, stmt.table, cols, row, execSubquery);
      data.rows.push(row);
      if (rowidIdx >= 0 && typeof row[rowidIdx] === 'number') {
        ctx.lastInsertRowid = row[rowidIdx] as number;
      } else {
        ctx.lastInsertRowid = data.rows.length;
      }
      fireTriggers(ctx, 'AFTER', 'INSERT', stmt.table, cols, null, row);
      inserted++;
      returnedRows.push(row.slice());
    }
  } catch (err) {
    restoreSnapshot(ctx, stmtSnap);
    throw err;
  }

  if (inserted > 0) ctx.isDirty = true;

  if (stmt.returning && stmt.returning.length > 0) {
    const ret = evalReturning(stmt.returning, cols, returnedRows, stmt.table, execSubquery);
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
  start: number
): QueryResult {
  const { data, cols } = ctx.ensureMutableTable(stmt.table);
  const execSubquery: SubqueryExecutor = (q, outer) => ctx.executeSelect(q, start, outer);
  const targetAlias = (stmt.alias ?? stmt.table).toLowerCase();
  const targetTableLower = stmt.table.toLowerCase();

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
    const fromSources: { alias: string; tableName: string; cols: string[] }[] = [
      {
        alias: fromAlias,
        tableName: stmt.from.name.toLowerCase(),
        cols: stmt.from.subquery ? fromRes.columns : ctx.getSourceColumnNames(stmt.from.name),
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
          for (let ci = 0; ci < fs.cols.length && offset + ci < fRow.length; ci++) {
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
        if (!stmt.where || isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))) {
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
      if (!stmt.where || isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))) {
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
        const col = (ord.collation ?? (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName;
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
      for (const assign of stmt.assignments) {
        const colIdx = cols.findIndex((c) => c.name.toLowerCase() === assign.column.toLowerCase());
        if (colIdx === -1) {
          throw new Error(`No such column "${assign.column}" in table "${stmt.table}".`);
        }
        newRow[colIdx] = coerceValueByAffinity(
          evalExpr(assign.value, m.scope, undefined, execSubquery),
          cols[colIdx].type
        );
      }
      computeGeneratedColumns(cols, newRow, execSubquery);

      const conflict = findUniqueOrPkConflict(ctx, stmt.table, cols, data, newRow, new Set([m.rowIdx]));
      if (conflict) {
        if (stmt.orAction === 'IGNORE') continue;
        throw new Error(
          `${conflict.kind === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} constraint failed: ${stmt.table}.${conflict.columns.join(', ')}`
        );
      }
      fireTriggers(ctx, 'BEFORE', 'UPDATE', stmt.table, cols, oldRow, newRow);
      validateNonUniqueConstraints(ctx, stmt.table, cols, newRow, execSubquery);
      data.rows[m.rowIdx] = newRow;
      enforceParentUpdateFk(ctx, stmt.table, cols, oldRow, newRow);
      fireTriggers(ctx, 'AFTER', 'UPDATE', stmt.table, cols, oldRow, newRow);
      updated++;
      returnedRows.push(newRow.slice());
    }
  } catch (err) {
    restoreSnapshot(ctx, stmtSnap);
    throw err;
  }

  if (updated > 0) ctx.isDirty = true;

  if (stmt.returning && stmt.returning.length > 0) {
    const ret = evalReturning(stmt.returning, cols, returnedRows, stmt.table, execSubquery);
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
  start: number
): QueryResult {
  const { data, cols } = ctx.ensureMutableTable(stmt.table);
  const execSubquery: SubqueryExecutor = (q, outer) => ctx.executeSelect(q, start, outer);
  const targetAlias = (stmt.alias ?? stmt.table).toLowerCase();
  const targetTableLower = stmt.table.toLowerCase();

  let matches: { rowIdx: number; scope: RowScope }[] = [];
  for (let ri = 0; ri < data.rows.length; ri++) {
    const row = data.rows[ri];
    const scope: RowScope = {};
    cols.forEach((c, i) => {
      const cn = c.name.toLowerCase();
      scope[cn] = row[i];
      scope[`${targetAlias}.${cn}`] = row[i];
      scope[`${targetTableLower}.${cn}`] = row[i];
    });
    if (!stmt.where || isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))) {
      matches.push({ rowIdx: ri, scope });
    }
  }

  if (stmt.orderBy && stmt.orderBy.length > 0) {
    const ordSpecs = stmt.orderBy;
    matches.sort((a, b) => {
      for (const ord of ordSpecs) {
        const va = evalExpr(ord.expr, a.scope, undefined, execSubquery);
        const vb = evalExpr(ord.expr, b.scope, undefined, execSubquery);
        const col = (ord.collation ?? (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName;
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
  const returnedRows: CellValue[][] = [];
  const deleteSet = new Set(matches.map((m) => m.rowIdx));

  try {
    const deletedRows = matches.map((m) => data.rows[m.rowIdx].slice());
    const sortedDesc = Array.from(deleteSet).sort((a, b) => b - a);
    for (const ri of sortedDesc) {
      data.rows.splice(ri, 1);
    }
    for (const oldRow of deletedRows) {
      fireTriggers(ctx, 'BEFORE', 'DELETE', stmt.table, cols, oldRow, null);
      enforceParentDeleteFk(ctx, stmt.table, cols, oldRow);
      fireTriggers(ctx, 'AFTER', 'DELETE', stmt.table, cols, oldRow, null);
      returnedRows.push(oldRow);
    }
  } catch (err) {
    restoreSnapshot(ctx, stmtSnap);
    throw err;
  }

  const deleted = matches.length;
  if (deleted > 0) ctx.isDirty = true;

  if (stmt.returning && stmt.returning.length > 0) {
    const ret = evalReturning(stmt.returning, cols, returnedRows, stmt.table, execSubquery);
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
