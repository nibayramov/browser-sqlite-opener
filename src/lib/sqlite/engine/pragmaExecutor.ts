import type { CellValue, QueryResult } from '../core/types';
import { parseIndexDetails } from '../schema/ddlParser';
import type { PragmaStatement } from '../sql/ast';
import { getTableConstraints } from './constraintsEnforcer';
import type { EngineContext } from './types';

export function executePragma(
  ctx: EngineContext,
  stmt: PragmaStatement,
  start: number,
): QueryResult {
  if (stmt.name === 'foreign_keys') {
    const rawVal = stmt.value ?? stmt.arg;
    if (rawVal !== undefined) {
      const u = rawVal.toUpperCase();
      if (u === '1' || u === 'ON' || u === 'TRUE' || u === 'YES') {
        ctx.foreignKeysEnabled = true;
      } else if (u === '0' || u === 'OFF' || u === 'FALSE' || u === 'NO') {
        ctx.foreignKeysEnabled = false;
      }
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
      };
    }
    return {
      columns: ['foreign_keys'],
      values: [[ctx.foreignKeysEnabled ? 1 : 0]],
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'table_info' && stmt.arg) {
    const cols = ctx.getTableColumns(stmt.arg);
    return {
      columns: ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'],
      values: cols.map((c) => [
        c.cid,
        c.name,
        c.type,
        c.notnull ? 1 : 0,
        c.dflt_value,
        c.pk ? 1 : 0,
      ]),
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'table_list') {
    const items = ctx.masterRows.filter(
      (r) => r.type === 'table' || r.type === 'view',
    );
    return {
      columns: ['schema', 'name', 'type', 'ncol'],
      values: items.map((r) => [
        'main',
        r.name,
        r.type,
        ctx.getTableColumns(r.name).length,
      ]),
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'index_list' && stmt.arg) {
    const tblKey = stmt.arg.toLowerCase();
    const idxs = ctx.masterRows.filter(
      (r) => r.type === 'index' && r.tbl_name.toLowerCase() === tblKey,
    );
    return {
      columns: ['seq', 'name', 'unique', 'origin', 'partial'],
      values: idxs.map((r, seq) => {
        const isUnique = r.sql
          ? /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(r.sql)
          : false;
        const isPartial = r.sql ? /\bWHERE\b/i.test(r.sql) : false;
        return [
          seq,
          r.name,
          isUnique ? 1 : 0,
          r.sql ? 'c' : 'u',
          isPartial ? 1 : 0,
        ];
      }),
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'index_info' && stmt.arg) {
    const idxKey = stmt.arg.toLowerCase();
    const idxRow = ctx.masterRows.find(
      (r) => r.type === 'index' && r.name.toLowerCase() === idxKey,
    );
    if (!idxRow?.sql) {
      return {
        columns: ['seqno', 'cid', 'name'],
        values: [],
        executionTimeMs: performance.now() - start,
      };
    }
    const parsed = parseIndexDetails(idxRow.sql);
    const tblCols = ctx.getTableColumns(idxRow.tbl_name);
    return {
      columns: ['seqno', 'cid', 'name'],
      values: parsed.columns.map((col, seqno) => {
        if (col.isExpression) {
          return [seqno, -2, null];
        }
        const cid = tblCols.findIndex(
          (c) => c.name.toLowerCase() === col.name.toLowerCase(),
        );
        return [seqno, cid, cid >= 0 ? tblCols[cid].name : col.name];
      }),
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'foreign_key_list' && stmt.arg) {
    const constraints = getTableConstraints(ctx, stmt.arg);
    const rows: CellValue[][] = [];
    constraints.foreignKeys.forEach((fk, fkId) => {
      const parentCols =
        fk.refColumns && fk.refColumns.length > 0
          ? fk.refColumns
          : getTableConstraints(ctx, fk.refTable).primaryKey;
      fk.columns.forEach((fromCol, seq) => {
        rows.push([
          fkId,
          seq,
          fk.refTable,
          fromCol,
          parentCols[seq] ?? null,
          fk.onUpdate,
          fk.onDelete,
          'NONE',
        ]);
      });
    });
    return {
      columns: [
        'id',
        'seq',
        'table',
        'from',
        'to',
        'on_update',
        'on_delete',
        'match',
      ],
      values: rows,
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'user_version') {
    const rawVal = stmt.value ?? stmt.arg;
    if (rawVal !== undefined) {
      ctx.userVersion = Math.trunc(Number(rawVal)) || 0;
      ctx.markSchemaDirty();
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
      };
    }
    return {
      columns: ['user_version'],
      values: [[ctx.userVersion]],
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'application_id') {
    const rawVal = stmt.value ?? stmt.arg;
    if (rawVal !== undefined) {
      ctx.applicationId = Math.trunc(Number(rawVal)) || 0;
      ctx.markSchemaDirty();
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
      };
    }
    return {
      columns: ['application_id'],
      values: [[ctx.applicationId]],
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'page_size') {
    return {
      columns: ['page_size'],
      values: [[ctx.header.pageSize || 4096]],
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'page_count') {
    const ps = ctx.header.pageSize || 4096;
    const pc = Math.max(1, Math.ceil(ctx.rawBytes.length / ps));
    return {
      columns: ['page_count'],
      values: [[pc]],
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'integrity_check') {
    return {
      columns: ['integrity_check'],
      values: [['ok']],
      executionTimeMs: performance.now() - start,
    };
  }

  if (stmt.name === 'header') {
    return {
      columns: ['property', 'value'],
      values: Object.entries(ctx.header).map(([k, v]) => [k, v]),
      executionTimeMs: performance.now() - start,
    };
  }

  throw new Error(
    `Unsupported PRAGMA "${stmt.name}". Supported: table_info, table_list, header, foreign_keys, index_list, index_info, foreign_key_list, user_version, application_id, page_size, page_count, integrity_check.`,
  );
}
