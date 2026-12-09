import type { CellValue, ColumnInfo, QueryResult, TableData } from '../core/types';
import { coerceByAffinity, getColumnAffinity, type SqliteAffinity } from '../core/values';
import { getRowidAliasIndex } from '../schema/constraints';
import type { InsertStatement, SelectStatement, Statement } from '../sql/ast';
import { bindSqlParams } from '../sql/params';
import { SqlParser } from '../sql/parser';
import { splitSqlStatements, tokenize } from '../sql/tokenizer';
import { parseDefaultLiteral } from '../eval/expressions';
import { getOrBuildPkIndex, getTableConstraints } from './constraintsEnforcer';
import type { EngineContext, PkIndexEntry } from './types';

export interface StatementDatabase {
  exec(sql: string): QueryResult[];
  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number };
}

type ParamSlot =
  | { kind: 'pos'; idx: number }
  | { kind: 'named'; fullKey: string; bareKey: string };

interface FastInsertPlan {
  kind: 'insert';
  schemaVersion: number;
  tableName: string;
  tblKey: string;
  cols: ColumnInfo[];
  data: TableData;
  pkIdx: PkIndexEntry | null;
  rowidIdx: number;
  defaultTemplate: CellValue[];
  /** For each value slot in VALUES(...): target column index, affinity, and either param index or static value */
  bindings: { colIdx: number; affinity: SqliteAffinity; paramSlotIdx: number; staticVal: CellValue }[];
  notNullIndices: number[];
  pkColName: string;
  paramSlots: ParamSlot[];
}

interface FastPkSelectPlan {
  kind: 'pkSelect';
  schemaVersion: number;
  tblKey: string;
  data: TableData;
  pkIdx: PkIndexEntry;
  paramSlotIdx: number;
  staticKey: CellValue;
  projColIndices: number[];
  projColNames: string[];
  paramSlots: ParamSlot[];
}

type PreparedFastPlan = FastInsertPlan | FastPkSelectPlan;

const PARAM_SENTINEL_PREFIX = '__SQLITE_P_';
const PARAM_SENTINEL_SUFFIX = '__';

function extractParamTemplate(sql: string): { templateSql: string; slots: ParamSlot[] } {
  const slots: ParamSlot[] = [];
  let posIdx = 0;
  let out = '';
  let i = 0;
  const len = sql.length;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        i += 2;
        inBlockComment = false;
        continue;
      }
      i++;
      continue;
    }
    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      inLineComment = true;
      out += '--';
      i += 2;
      continue;
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      inBlockComment = true;
      out += '/*';
      i += 2;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      i++;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === '?') {
        let j = i + 1;
        while (j < len && /[0-9]/.test(sql[j])) j++;
        const slotIdx = slots.length;
        if (j > i + 1) {
          slots.push({ kind: 'pos', idx: Number(sql.slice(i + 1, j)) - 1 });
          i = j;
        } else {
          slots.push({ kind: 'pos', idx: posIdx++ });
          i++;
        }
        out += `'${PARAM_SENTINEL_PREFIX}${slotIdx}${PARAM_SENTINEL_SUFFIX}'`;
        continue;
      }
      if ((ch === '$' || ch === ':' || ch === '@') && i + 1 < len && /[A-Za-z_]/.test(sql[i + 1])) {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_]/.test(sql[j])) j++;
        const fullKey = sql.slice(i, j);
        const bareKey = sql.slice(i + 1, j);
        const slotIdx = slots.length;
        slots.push({ kind: 'named', fullKey, bareKey });
        out += `'${PARAM_SENTINEL_PREFIX}${slotIdx}${PARAM_SENTINEL_SUFFIX}'`;
        i = j;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return { templateSql: out, slots };
}

function getSentinelSlotIndex(val: CellValue): number {
  if (
    typeof val === 'string' &&
    val.startsWith(PARAM_SENTINEL_PREFIX) &&
    val.endsWith(PARAM_SENTINEL_SUFFIX)
  ) {
    const num = Number(val.slice(PARAM_SENTINEL_PREFIX.length, -PARAM_SENTINEL_SUFFIX.length));
    if (Number.isInteger(num) && num >= 0) return num;
  }
  return -1;
}

function normalizeParamCell(val: unknown): CellValue {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'bigint') return Number(val);
  if (val instanceof Uint8Array) return val;
  return String(val);
}

function resolveParamValue(slots: ParamSlot[], slotIdx: number, params: unknown[]): CellValue {
  const slot = slots[slotIdx];
  if (!slot) return null;
  if (slot.kind === 'pos') {
    const positional = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
    return normalizeParamCell(positional[slot.idx]);
  }
  const namedObj =
    params.length === 1 &&
    params[0] !== null &&
    typeof params[0] === 'object' &&
    !(params[0] instanceof Uint8Array) &&
    !Array.isArray(params[0])
      ? (params[0] as Record<string, unknown>)
      : null;
  if (!namedObj) return null;
  if (slot.fullKey in namedObj) return normalizeParamCell(namedObj[slot.fullKey]);
  if (slot.bareKey in namedObj) return normalizeParamCell(namedObj[slot.bareKey]);
  return null;
}

function isEngineContext(db: StatementDatabase): db is StatementDatabase & EngineContext {
  return 'tableCache' in db && 'pkIndexCache' in db && 'schemaVersion' in db;
}

export class CustomSqliteStatement {
  private db: StatementDatabase;
  private sql: string;
  private finalized = false;
  private parsedTemplateStmt: Statement | null | undefined = undefined;
  private paramSlots: ParamSlot[] = [];
  private fastPlan: PreparedFastPlan | null = null;
  private fastPlanCheckedVersion = -1;

  constructor(db: StatementDatabase, sql: string) {
    this.db = db;
    this.sql = sql;
  }

  private assertNotFinalized(): void {
    if (this.finalized) {
      throw new Error('Statement has been finalized.');
    }
  }

  private ensureParsedTemplate(): Statement | null {
    if (this.parsedTemplateStmt !== undefined) return this.parsedTemplateStmt;
    try {
      const parts = splitSqlStatements(this.sql);
      if (parts.length !== 1) {
        this.parsedTemplateStmt = null;
        return null;
      }
      const { templateSql, slots } = extractParamTemplate(parts[0]);
      this.paramSlots = slots;
      const tokens = tokenize(templateSql);
      this.parsedTemplateStmt = new SqlParser(tokens, templateSql).parseSingle();
    } catch {
      this.parsedTemplateStmt = null;
    }
    return this.parsedTemplateStmt;
  }

  private tryBuildFastPlan(): PreparedFastPlan | null {
    if (!isEngineContext(this.db)) return null;
    const ctx = this.db;
    if (this.fastPlanCheckedVersion === ctx.schemaVersion) {
      if (this.fastPlan && ctx.tableCache.has(this.fastPlan.tblKey)) {
        // Ensure pkIdx is still valid if needed
        if (this.fastPlan.kind === 'pkSelect') {
          if (ctx.pkIndexCache.get(this.fastPlan.tblKey) === this.fastPlan.pkIdx) {
            return this.fastPlan;
          }
        } else if (this.fastPlan.kind === 'insert') {
          if (
            this.fastPlan.pkIdx === null ||
            ctx.pkIndexCache.get(this.fastPlan.tblKey) === this.fastPlan.pkIdx
          ) {
            return this.fastPlan;
          }
        }
      } else if (this.fastPlan === null) {
        return null;
      }
    }

    this.fastPlanCheckedVersion = ctx.schemaVersion;
    this.fastPlan = null;

    const stmt = this.ensureParsedTemplate();
    if (!stmt) return null;

    if (stmt.kind === 'insert') {
      this.fastPlan = this.tryBuildFastInsertPlan(ctx, stmt);
      return this.fastPlan;
    }
    if (stmt.kind === 'select') {
      this.fastPlan = this.tryBuildFastPkSelectPlan(ctx, stmt);
      return this.fastPlan;
    }
    return null;
  }

  private tryBuildFastInsertPlan(ctx: EngineContext, stmt: InsertStatement): FastInsertPlan | null {
    const hasOneLiteralRow = stmt.literalRows !== undefined && stmt.literalRows.length === 1;
    const hasOneExprRow = stmt.rows.length === 1;
    if (
      stmt.select ||
      stmt.defaultValues ||
      stmt.onConflict ||
      stmt.orAction ||
      (stmt.returning && stmt.returning.length > 0) ||
      (!hasOneLiteralRow && !hasOneExprRow)
    ) {
      return null;
    }
    const tblKey = stmt.table.toLowerCase();
    // Skip if table has triggers or foreign keys enabled
    for (let i = 0; i < ctx.masterRows.length; i++) {
      const m = ctx.masterRows[i];
      if (m.type === 'trigger' && m.tbl_name.toLowerCase() === tblKey && m.sql) return null;
      if (m.type === 'index' && m.tbl_name.toLowerCase() === tblKey && m.sql && /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(m.sql)) {
        return null;
      }
    }
    const constraints = getTableConstraints(ctx, stmt.table);
    if (constraints.uniqueGroups.length > 0 || constraints.checks.length > 0) return null;
    if (ctx.foreignKeysEnabled && constraints.foreignKeys.length > 0) return null;
    if (constraints.primaryKey.length > 1) return null;

    let data: TableData;
    let cols: ColumnInfo[];
    try {
      const mut = ctx.ensureMutableTable(stmt.table);
      data = mut.data;
      cols = mut.cols;
    } catch {
      return null;
    }

    if (cols.some((c) => c.generatedExpr !== undefined)) return null;
    if (
      cols.some(
        (c) =>
          c.dflt_value !== null &&
          /CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP|\(/i.test(c.dflt_value)
      )
    ) {
      return null;
    }

    const pkIdx = getOrBuildPkIndex(ctx, stmt.table, cols, data);
    if (constraints.primaryKey.length === 1 && !pkIdx) return null;

    const valRow: CellValue[] = [];
    if (hasOneLiteralRow) {
      const litRow = stmt.literalRows![0];
      for (let i = 0; i < litRow.length; i++) valRow.push(litRow[i]);
    } else {
      const exprRow = stmt.rows[0];
      for (let i = 0; i < exprRow.length; i++) {
        const e = exprRow[i];
        if (e.kind !== 'literal') return null;
        valRow.push(e.value);
      }
    }
    const bindings: FastInsertPlan['bindings'] = [];
    if (stmt.columns) {
      if (stmt.columns.length !== valRow.length) return null;
      for (let i = 0; i < stmt.columns.length; i++) {
        const colIdx = cols.findIndex((c) => c.name.toLowerCase() === stmt.columns![i].toLowerCase());
        if (colIdx === -1) return null;
        const val = valRow[i];
        const affinity = getColumnAffinity(cols[colIdx].type);
        const slotIdx = getSentinelSlotIndex(val);
        bindings.push({
          colIdx,
          affinity,
          paramSlotIdx: slotIdx,
          staticVal: slotIdx >= 0 ? null : coerceByAffinity(val, affinity),
        });
      }
    } else {
      for (let i = 0; i < valRow.length; i++) {
        if (i >= cols.length) break;
        const val = valRow[i];
        const affinity = getColumnAffinity(cols[i].type);
        const slotIdx = getSentinelSlotIndex(val);
        bindings.push({
          colIdx: i,
          affinity,
          paramSlotIdx: slotIdx,
          staticVal: slotIdx >= 0 ? null : coerceByAffinity(val, affinity),
        });
      }
    }

    const notNullIndices: number[] = [];
    for (let i = 0; i < cols.length; i++) {
      if (cols[i].notnull) notNullIndices.push(i);
    }

    return {
      kind: 'insert',
      schemaVersion: ctx.schemaVersion,
      tableName: stmt.table,
      tblKey,
      cols,
      data,
      pkIdx,
      rowidIdx: getRowidAliasIndex(cols),
      defaultTemplate: cols.map((c) => parseDefaultLiteral(c.dflt_value)),
      bindings,
      notNullIndices,
      pkColName: constraints.primaryKey[0] ?? '',
      paramSlots: this.paramSlots,
    };
  }

  private tryBuildFastPkSelectPlan(ctx: EngineContext, stmt: SelectStatement): FastPkSelectPlan | null {
    if (
      !stmt.from ||
      stmt.from.subquery ||
      stmt.joins.length > 0 ||
      stmt.distinct ||
      stmt.groupBy.length > 0 ||
      stmt.having ||
      stmt.orderBy.length > 0 ||
      stmt.unions?.length ||
      stmt.compounds?.length ||
      stmt.ctes ||
      stmt.valuesRows ||
      stmt.offset !== undefined ||
      (stmt.limit !== undefined && stmt.limit <= 0) ||
      !stmt.where ||
      stmt.where.kind !== 'binary' ||
      stmt.where.op !== '='
    ) {
      return null;
    }

    const tblName = stmt.from.name;
    const tblKey = tblName.toLowerCase();
    const cachedData = ctx.tableCache.get(tblKey);
    if (!cachedData) return null;

    const cols = ctx.getTableColumns(tblName);
    const pkIdx = getOrBuildPkIndex(ctx, tblName, cols, cachedData);
    if (!pkIdx) return null;

    const alias = (stmt.from.alias ?? tblName).toLowerCase();
    let colExpr: Extract<typeof stmt.where.left, { kind: 'column' }> | null = null;
    let litExpr: Extract<typeof stmt.where.left, { kind: 'literal' }> | null = null;
    if (stmt.where.left.kind === 'column' && stmt.where.right.kind === 'literal') {
      colExpr = stmt.where.left;
      litExpr = stmt.where.right;
    } else if (stmt.where.right.kind === 'column' && stmt.where.left.kind === 'literal') {
      colExpr = stmt.where.right;
      litExpr = stmt.where.left;
    }
    if (!colExpr || !litExpr) return null;
    if (colExpr.table && colExpr.table.toLowerCase() !== alias && colExpr.table.toLowerCase() !== tblKey) {
      return null;
    }
    const whereColIdx = cols.findIndex((c) => c.name.toLowerCase() === colExpr!.name.toLowerCase());
    if (whereColIdx !== pkIdx.colIdx) return null;

    const projColIndices: number[] = [];
    const projColNames: string[] = [];
    for (let i = 0; i < stmt.items.length; i++) {
      const it = stmt.items[i];
      if (it.expr.kind === 'star') {
        for (let c = 0; c < cols.length; c++) {
          projColIndices.push(c);
          projColNames.push(cols[c].name);
        }
      } else if (it.expr.kind === 'column') {
        if (it.expr.table && it.expr.table.toLowerCase() !== alias && it.expr.table.toLowerCase() !== tblKey) {
          return null;
        }
        const ci = cols.findIndex((c) => c.name.toLowerCase() === (it.expr as { name: string }).name.toLowerCase());
        if (ci === -1) return null;
        projColIndices.push(ci);
        projColNames.push(it.alias ?? cols[ci].name);
      } else {
        return null;
      }
    }

    const slotIdx = getSentinelSlotIndex(litExpr.value);
    return {
      kind: 'pkSelect',
      schemaVersion: ctx.schemaVersion,
      tblKey,
      data: cachedData,
      pkIdx,
      paramSlotIdx: slotIdx,
      staticKey: slotIdx >= 0 ? null : litExpr.value,
      projColIndices,
      projColNames,
      paramSlots: this.paramSlots,
    };
  }

  private lookupFastPkRow(plan: FastPkSelectPlan, params: unknown[]): CellValue[] | null {
    const keyVal =
      plan.paramSlotIdx >= 0
        ? resolveParamValue(plan.paramSlots, plan.paramSlotIdx, params)
        : plan.staticKey;
    if (keyVal === null || keyVal === undefined) return null;
    const normKey = keyVal === 0 ? 0 : keyVal;
    let ri = plan.pkIdx.map.get(normKey);
    if (ri === undefined && typeof normKey === 'string') {
      const trimmed = normKey.trim();
      if (trimmed !== '') {
        const num = Number(trimmed);
        if (!Number.isNaN(num)) ri = plan.pkIdx.map.get(num === 0 ? 0 : num);
      }
    }
    return ri !== undefined ? plan.data.rows[ri] : null;
  }

  get columnNames(): string[] {
    this.assertNotFinalized();
    const bound = bindSqlParams(this.sql, [{}]);
    const tokens = tokenize(bound);
    const stmt = new SqlParser(tokens, bound).parseSingle();
    if (!stmt || stmt.kind !== 'select') return [];
    const res = this.db.exec(bound);
    return res[0]?.columns ?? [];
  }

  all(...params: unknown[]): Record<string, CellValue>[] {
    this.assertNotFinalized();
    const plan = this.tryBuildFastPlan();
    if (plan && plan.kind === 'pkSelect') {
      const row = this.lookupFastPkRow(plan, params);
      if (!row) return [];
      const obj: Record<string, CellValue> = {};
      for (let c = 0; c < plan.projColIndices.length; c++) {
        obj[plan.projColNames[c]] = row[plan.projColIndices[c]];
      }
      return [obj];
    }
    const bound = params.length > 0 ? bindSqlParams(this.sql, params) : this.sql;
    const [res] = this.db.exec(bound);
    if (!res) return [];
    const cols = res.columns;
    const colLen = cols.length;
    const out = new Array<Record<string, CellValue>>(res.values.length);
    for (let r = 0; r < res.values.length; r++) {
      const row = res.values[r];
      const obj: Record<string, CellValue> = {};
      for (let c = 0; c < colLen; c++) {
        obj[cols[c]] = row[c];
      }
      out[r] = obj;
    }
    return out;
  }

  get(...params: unknown[]): Record<string, CellValue> | null {
    this.assertNotFinalized();
    const plan = this.tryBuildFastPlan();
    if (plan && plan.kind === 'pkSelect') {
      const row = this.lookupFastPkRow(plan, params);
      if (!row) return null;
      const obj: Record<string, CellValue> = {};
      for (let c = 0; c < plan.projColIndices.length; c++) {
        obj[plan.projColNames[c]] = row[plan.projColIndices[c]];
      }
      return obj;
    }
    const bound = params.length > 0 ? bindSqlParams(this.sql, params) : this.sql;
    const [res] = this.db.exec(bound);
    if (!res || res.values.length === 0) return null;
    const row = res.values[0];
    const obj: Record<string, CellValue> = {};
    for (let c = 0; c < res.columns.length; c++) {
      obj[res.columns[c]] = row[c];
    }
    return obj;
  }

  values(...params: unknown[]): CellValue[][] {
    this.assertNotFinalized();
    const plan = this.tryBuildFastPlan();
    if (plan && plan.kind === 'pkSelect') {
      const row = this.lookupFastPkRow(plan, params);
      if (!row) return [];
      const proj = new Array<CellValue>(plan.projColIndices.length);
      for (let c = 0; c < plan.projColIndices.length; c++) {
        proj[c] = row[plan.projColIndices[c]];
      }
      return [proj];
    }
    const bound = params.length > 0 ? bindSqlParams(this.sql, params) : this.sql;
    const [res] = this.db.exec(bound);
    return res ? res.values : [];
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    this.assertNotFinalized();
    const plan = this.tryBuildFastPlan();
    if (plan && plan.kind === 'insert' && isEngineContext(this.db)) {
      const ctx = this.db;
      const row = plan.defaultTemplate.slice();
      const bindings = plan.bindings;
      for (let i = 0; i < bindings.length; i++) {
        const b = bindings[i];
        row[b.colIdx] =
          b.paramSlotIdx >= 0
            ? coerceByAffinity(
                resolveParamValue(plan.paramSlots, b.paramSlotIdx, params),
                b.affinity
              )
            : b.staticVal;
      }

      if (plan.rowidIdx >= 0) {
        let rid = row[plan.rowidIdx];
        if (rid === null || rid === undefined) {
          let maxId = ctx.autoIncSeq.get(plan.tblKey) ?? 0;
          if (maxId === 0 && plan.data.rows.length > 0) {
            for (let ri = 0; ri < plan.data.rows.length; ri++) {
              const v = plan.data.rows[ri][plan.rowidIdx];
              if (typeof v === 'number' && v > maxId) maxId = v;
            }
          }
          rid = maxId + 1;
          row[plan.rowidIdx] = rid;
        }
        if (typeof rid === 'number') {
          const curSeq = ctx.autoIncSeq.get(plan.tblKey) ?? 0;
          if (rid > curSeq) ctx.autoIncSeq.set(plan.tblKey, rid);
        }
      }

      const nn = plan.notNullIndices;
      for (let i = 0; i < nn.length; i++) {
        const ci = nn[i];
        if (row[ci] === null || row[ci] === undefined) {
          throw new Error(`NOT NULL constraint failed: ${plan.tableName}.${plan.cols[ci].name}`);
        }
      }

      if (plan.pkIdx) {
        const pkVal = row[plan.pkIdx.colIdx];
        if (pkVal !== null && pkVal !== undefined) {
          const normPk = pkVal === 0 ? 0 : pkVal;
          if (plan.pkIdx.map.has(normPk)) {
            throw new Error(`PRIMARY KEY constraint failed: ${plan.tableName}.${plan.pkColName}`);
          }
          plan.pkIdx.map.set(normPk, plan.data.rows.length);
        }
      }

      plan.data.rows.push(row);
      ctx.lastInsertRowid =
        plan.rowidIdx >= 0 && typeof row[plan.rowidIdx] === 'number'
          ? (row[plan.rowidIdx] as number)
          : plan.data.rows.length;
      ctx.markTableDirty(plan.tblKey);
      return { changes: 1, lastInsertRowid: ctx.lastInsertRowid };
    }
    return this.db.run(this.sql, ...params);
  }

  finalize(): void {
    this.finalized = true;
    this.fastPlan = null;
  }
}
