import { SQLiteError, wrapSQLiteError } from '../core/error';
import type {
  CellValue,
  Changes,
  ColumnInfo,
  ColumnTypeName,
  QueryResult,
  SQLQueryBindings,
  TableData,
} from '../core/types';
import {
  coerceByAffinity,
  getColumnAffinity,
  type SqliteAffinity,
  UTF8_ENCODER,
} from '../core/values';
import { defaultColumnLabel, parseDefaultLiteral } from '../eval/expressions';
import { getRowidAliasIndex } from '../schema/constraints';
import type {
  Statement as AstStatement,
  InsertStatement,
  SelectStatement,
} from '../sql/ast';
import {
  bindSqlParams,
  type ParsedSqlParams,
  scanSqlParams,
} from '../sql/params';
import { SqlParser } from '../sql/parser';
import { splitSqlStatements, tokenize } from '../sql/tokenizer';
import { getOrBuildPkIndex, getTableConstraints } from './constraintsEnforcer';
import { getOrBuildSingleColIndex, lookupSliceRange } from './secondaryIndex';
import type { EngineContext, PkIndexEntry, SecondaryIndexEntry } from './types';

export interface StatementHost {
  readonly isClosed: boolean;
  readonly isReadonly: boolean;
  readonly isStrict: boolean;
  readonly defaultSafeIntegers: boolean;
  readonly hasRowHooks: boolean;
  readonly engineContext: EngineContext;
  assertUsable(): void;
  execSingleInternal(sql: string, isWrite: boolean): QueryResult;
  execAstInternal(ast: AstStatement, isWrite: boolean): QueryResult;
  afterDirectWrite(): void;
  getLastInsertRowid(): number | bigint;
  getTableColumns(tableName: string): { name: string; type: string }[];
  getSourceColumnNames(name: string): string[];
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
  bindings: {
    colIdx: number;
    affinity: SqliteAffinity;
    paramSlotIdx: number;
    staticVal: CellValue;
  }[];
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

interface FastRangeSelectPlan {
  kind: 'rangeSelect';
  schemaVersion: number;
  tblKey: string;
  data: TableData;
  secIdx: SecondaryIndexEntry;
  minSlotIdx: number;
  minStatic: CellValue;
  minInc: boolean;
  hasMin: boolean;
  maxSlotIdx: number;
  maxStatic: CellValue;
  maxInc: boolean;
  hasMax: boolean;
  orderDesc: boolean;
  limit: number;
  offset: number;
  projColIndices: number[];
  projColNames: string[];
  paramSlots: ParamSlot[];
}

type PreparedFastPlan = FastInsertPlan | FastPkSelectPlan | FastRangeSelectPlan;

const PARAM_SENTINEL_PREFIX = '__SQLITE_P_';
const PARAM_SENTINEL_SUFFIX = '__';

function extractParamTemplate(sql: string): {
  templateSql: string;
  slots: ParamSlot[];
} {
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
      if (
        (ch === '$' || ch === ':' || ch === '@') &&
        i + 1 < len &&
        /[A-Za-z_]/.test(sql[i + 1])
      ) {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_$]/.test(sql[j])) j++;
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
    const num = Number(
      val.slice(PARAM_SENTINEL_PREFIX.length, -PARAM_SENTINEL_SUFFIX.length),
    );
    if (Number.isInteger(num) && num >= 0) return num;
  }
  return -1;
}

function normalizeFastParamCell(val: unknown): {
  ok: boolean;
  value: CellValue;
} {
  if (val === null || val === undefined) return { ok: true, value: null };
  if (typeof val === 'boolean') return { ok: true, value: val ? 1 : 0 };
  if (typeof val === 'number')
    return { ok: true, value: Number.isFinite(val) ? val : null };
  if (typeof val === 'string') return { ok: true, value: val };
  if (val instanceof Uint8Array) return { ok: true, value: val };
  return { ok: false, value: null };
}

function resolveFastParamValue(
  slots: ParamSlot[],
  slotIdx: number,
  params: unknown[],
): { ok: boolean; value: CellValue } {
  const slot = slots[slotIdx];
  if (!slot) return { ok: true, value: null };
  if (slot.kind === 'pos') {
    const positional =
      params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
    return normalizeFastParamCell(positional[slot.idx]);
  }
  const namedObj =
    params.length === 1 &&
    params[0] !== null &&
    typeof params[0] === 'object' &&
    !(params[0] instanceof Uint8Array) &&
    !ArrayBuffer.isView(params[0]) &&
    !(params[0] instanceof ArrayBuffer) &&
    !Array.isArray(params[0])
      ? (params[0] as Record<string, unknown>)
      : null;
  if (!namedObj) return { ok: false, value: null };
  if (Object.hasOwn(namedObj, slot.fullKey)) {
    return normalizeFastParamCell(namedObj[slot.fullKey]);
  }
  if (Object.hasOwn(namedObj, slot.bareKey)) {
    return normalizeFastParamCell(namedObj[slot.bareKey]);
  }
  return { ok: true, value: null };
}

function isWriteAst(ast: AstStatement | null): boolean {
  if (!ast) return false;
  switch (ast.kind) {
    case 'select':
    case 'begin':
    case 'commit':
    case 'rollback':
    case 'savepoint':
    case 'release':
      return false;
    case 'pragma':
      return ast.value !== undefined;
    default:
      return true;
  }
}

function isReaderAst(ast: AstStatement | null): boolean {
  if (!ast) return false;
  switch (ast.kind) {
    case 'select':
      return true;
    case 'insert':
    case 'update':
    case 'delete':
      return Boolean(ast.returning && ast.returning.length > 0);
    case 'pragma':
      return ast.value === undefined;
    default:
      return false;
  }
}

function convertCellValue(
  val: CellValue,
  safeIntegers: boolean,
): string | bigint | number | Uint8Array | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array) return val;
  if (typeof val === 'bigint') {
    return safeIntegers ? val : Number(val);
  }
  if (typeof val === 'number') {
    if (safeIntegers && Number.isInteger(val) && !Object.is(val, -0)) {
      return BigInt(val);
    }
    return val;
  }
  return val;
}

function cellToRawBytes(val: CellValue): Uint8Array | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array) return val.slice();
  if (typeof val === 'string') return UTF8_ENCODER.encode(val);
  if (typeof val === 'bigint') {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setBigInt64(0, BigInt.asIntN(64, val), true);
    return new Uint8Array(buf);
  }
  if (typeof val === 'number') {
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    if (
      Number.isInteger(val) &&
      !Object.is(val, -0) &&
      val >= -9007199254740991 &&
      val <= 9007199254740991
    ) {
      view.setBigInt64(0, BigInt(val), true);
    } else {
      view.setFloat64(0, val, true);
    }
    return new Uint8Array(buf);
  }
  return UTF8_ENCODER.encode(String(val));
}

function inferRuntimeColumnType(val: CellValue): ColumnTypeName {
  if (val === null || val === undefined) return 'NULL';
  if (val instanceof Uint8Array) return 'BLOB';
  if (typeof val === 'bigint') return 'INTEGER';
  if (typeof val === 'number') {
    return Number.isInteger(val) && !Object.is(val, -0) ? 'INTEGER' : 'FLOAT';
  }
  if (typeof val === 'string') return 'TEXT';
  return null;
}

export class Statement<
  ReturnType = unknown,
  ParamsType extends SQLQueryBindings[] = SQLQueryBindings[],
> implements Disposable
{
  private readonly host: StatementHost;
  private readonly sql: string;
  private readonly parsedParams: ParsedSqlParams;
  private readonly parsedAst: AstStatement | null;
  private readonly _reader: boolean;
  private readonly _readonly: boolean;
  private _finalized = false;
  private _closedByDb = false;
  private _safeIntegers: boolean;
  private _rowClass: (new (...args: never[]) => unknown) | null = null;
  private _lastParams: unknown[] = [];
  private _cursorGeneration = 0;

  private parsedTemplateStmt: AstStatement | null | undefined = undefined;
  private paramSlots: ParamSlot[] = [];
  private fastPlan: PreparedFastPlan | null = null;
  private fastPlanCheckedVersion = -1;

  readonly native: this;

  constructor(
    hostOrNative: StatementHost | unknown,
    sql?: string,
    initialParams?: unknown[],
  ) {
    if (
      !hostOrNative ||
      typeof hostOrNative !== 'object' ||
      !('execSingleInternal' in hostOrNative) ||
      typeof (hostOrNative as StatementHost).execSingleInternal !== 'function'
    ) {
      throw new TypeError(
        'Statement constructor is internal; use Database.prepare() or Database.query()',
      );
    }
    this.host = hostOrNative as StatementHost;
    const rawSql = sql ?? '';
    // bun:sqlite compiles only the first statement and ignores the rest
    const parts = splitSqlStatements(rawSql);
    this.sql = parts.length > 0 ? parts[0] : rawSql.trim();
    this.parsedParams = scanSqlParams(this.sql);
    this._safeIntegers = this.host.defaultSafeIntegers;

    let ast: AstStatement | null = null;
    if (this.sql.length > 0) {
      try {
        const probeSql = bindSqlParams(this.sql, this.parsedParams, [], {
          strict: false,
          safeIntegers: false,
        });
        const tokens = tokenize(probeSql);
        ast = new SqlParser(tokens, probeSql).parseSingle();
      } catch (err) {
        wrapSQLiteError(err);
      }
    }
    this.parsedAst = ast;
    this._reader = isReaderAst(ast);
    this._readonly = !isWriteAst(ast);

    if (initialParams && initialParams.length > 0) {
      this._lastParams = initialParams;
    }

    this.native = this;
  }

  /** @internal */
  _markFinalizedByClose(): void {
    this._finalized = true;
    this._closedByDb = true;
    this._cursorGeneration++;
    this.fastPlan = null;
  }

  private assertActive(): void {
    if (this._closedByDb) {
      throw new SQLiteError('Database has closed', 21, 'SQLITE_MISUSE');
    }
    if (this._finalized) {
      throw new SQLiteError('Statement has finalized', 21, 'SQLITE_MISUSE');
    }
    this.host.assertUsable();
  }

  private resolveParams(params: unknown[]): unknown[] {
    if (params.length > 0) {
      this._lastParams = params;
      return params;
    }
    return this._lastParams;
  }

  private ensureParsedTemplate(): AstStatement | null {
    if (this.parsedTemplateStmt !== undefined) return this.parsedTemplateStmt;
    try {
      const { templateSql, slots } = extractParamTemplate(this.sql);
      this.paramSlots = slots;
      const tokens = tokenize(templateSql);
      this.parsedTemplateStmt = new SqlParser(
        tokens,
        templateSql,
      ).parseSingle();
    } catch {
      this.parsedTemplateStmt = null;
    }
    return this.parsedTemplateStmt;
  }

  private tryBuildFastPlan(): PreparedFastPlan | null {
    const ctx = this.host.engineContext;
    if (this.fastPlanCheckedVersion === ctx.schemaVersion) {
      if (this.fastPlan && ctx.tableCache.has(this.fastPlan.tblKey)) {
        if (this.fastPlan.kind === 'pkSelect') {
          if (
            ctx.pkIndexCache.get(this.fastPlan.tblKey) === this.fastPlan.pkIdx
          ) {
            return this.fastPlan;
          }
        } else if (this.fastPlan.kind === 'rangeSelect') {
          if (
            ctx.secondaryIndexCache
              .get(this.fastPlan.tblKey)
              ?.get(this.fastPlan.secIdx.name) === this.fastPlan.secIdx &&
            this.fastPlan.secIdx.rowCount === this.fastPlan.data.rows.length
          ) {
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
      this.fastPlan =
        this.tryBuildFastPkSelectPlan(ctx, stmt) ??
        this.tryBuildFastRangeSelectPlan(ctx, stmt);
      return this.fastPlan;
    }
    return null;
  }

  private tryBuildFastInsertPlan(
    ctx: EngineContext,
    stmt: InsertStatement,
  ): FastInsertPlan | null {
    const hasOneLiteralRow =
      stmt.literalRows !== undefined && stmt.literalRows.length === 1;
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
    for (let i = 0; i < ctx.masterRows.length; i++) {
      const m = ctx.masterRows[i];
      if (m.type === 'trigger' && m.tbl_name.toLowerCase() === tblKey && m.sql)
        return null;
      if (
        m.type === 'index' &&
        m.tbl_name.toLowerCase() === tblKey &&
        m.sql &&
        /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(m.sql)
      ) {
        return null;
      }
    }
    const constraints = getTableConstraints(ctx, stmt.table);
    if (constraints.uniqueGroups.length > 0 || constraints.checks.length > 0)
      return null;
    if (ctx.foreignKeysEnabled && constraints.foreignKeys.length > 0)
      return null;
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
          /CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP|\(/i.test(c.dflt_value),
      )
    ) {
      return null;
    }

    const pkIdx = getOrBuildPkIndex(ctx, stmt.table, cols, data);
    if (constraints.primaryKey.length === 1 && !pkIdx) return null;

    const valRow: CellValue[] = [];
    if (stmt.literalRows !== undefined && stmt.literalRows.length === 1) {
      const litRow = stmt.literalRows[0];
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
    const stmtCols = stmt.columns;
    if (stmtCols) {
      if (stmtCols.length !== valRow.length) return null;
      for (let i = 0; i < stmtCols.length; i++) {
        const targetColLower = stmtCols[i].toLowerCase();
        const colIdx = cols.findIndex(
          (c) => c.name.toLowerCase() === targetColLower,
        );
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

  private tryBuildFastPkSelectPlan(
    ctx: EngineContext,
    stmt: SelectStatement,
  ): FastPkSelectPlan | null {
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
    let colExpr: Extract<typeof stmt.where.left, { kind: 'column' }> | null =
      null;
    let litExpr: Extract<typeof stmt.where.left, { kind: 'literal' }> | null =
      null;
    if (
      stmt.where.left.kind === 'column' &&
      stmt.where.right.kind === 'literal'
    ) {
      colExpr = stmt.where.left;
      litExpr = stmt.where.right;
    } else if (
      stmt.where.right.kind === 'column' &&
      stmt.where.left.kind === 'literal'
    ) {
      colExpr = stmt.where.right;
      litExpr = stmt.where.left;
    }
    if (!colExpr || !litExpr) return null;
    if (
      colExpr.table &&
      colExpr.table.toLowerCase() !== alias &&
      colExpr.table.toLowerCase() !== tblKey
    ) {
      return null;
    }
    const colNameLower = colExpr.name.toLowerCase();
    const whereColIdx = cols.findIndex(
      (c) => c.name.toLowerCase() === colNameLower,
    );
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
        if (
          it.expr.table &&
          it.expr.table.toLowerCase() !== alias &&
          it.expr.table.toLowerCase() !== tblKey
        ) {
          return null;
        }
        const ci = cols.findIndex(
          (c) =>
            c.name.toLowerCase() ===
            (it.expr as { name: string }).name.toLowerCase(),
        );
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

  private lookupFastPkRow(
    plan: FastPkSelectPlan,
    params: unknown[],
  ): { ok: boolean; row: CellValue[] | null } {
    let keyVal: CellValue;
    if (plan.paramSlotIdx >= 0) {
      const resolved = resolveFastParamValue(
        plan.paramSlots,
        plan.paramSlotIdx,
        params,
      );
      if (!resolved.ok) return { ok: false, row: null };
      keyVal = resolved.value;
    } else {
      keyVal = plan.staticKey;
    }
    if (keyVal === null || keyVal === undefined) return { ok: true, row: null };
    const normKey = keyVal === 0 ? 0 : keyVal;
    let ri = plan.pkIdx.map.get(normKey);
    if (ri === undefined && typeof normKey === 'string') {
      const trimmed = normKey.trim();
      if (trimmed !== '') {
        const num = Number(trimmed);
        if (!Number.isNaN(num)) ri = plan.pkIdx.map.get(num === 0 ? 0 : num);
      }
    }
    return { ok: true, row: ri !== undefined ? plan.data.rows[ri] : null };
  }

  private tryBuildFastRangeSelectPlan(
    ctx: EngineContext,
    stmt: SelectStatement,
  ): FastRangeSelectPlan | null {
    if (
      !stmt.from ||
      stmt.from.subquery ||
      stmt.joins.length > 0 ||
      stmt.distinct ||
      stmt.groupBy.length > 0 ||
      stmt.having ||
      stmt.orderBy.length > 1 ||
      stmt.unions?.length ||
      stmt.compounds?.length ||
      stmt.ctes ||
      stmt.valuesRows ||
      !stmt.where
    ) {
      return null;
    }

    const tblName = stmt.from.name;
    const tblKey = tblName.toLowerCase();
    const cachedData = ctx.tableCache.get(tblKey);
    if (!cachedData) return null;

    const cols = ctx.getTableColumns(tblName);
    const alias = (stmt.from.alias ?? tblName).toLowerCase();

    const resolveSimpleCol = (expr: {
      kind: string;
      table?: string;
      name?: string;
    }): number => {
      if (expr.kind !== 'column' || !expr.name) return -1;
      if (
        expr.table &&
        expr.table.toLowerCase() !== alias &&
        expr.table.toLowerCase() !== tblKey
      ) {
        return -1;
      }
      const exprNameLower = expr.name.toLowerCase();
      return cols.findIndex((c) => c.name.toLowerCase() === exprNameLower);
    };

    let targetColIdx = -1;
    let hasMin = false;
    let minSlotIdx = -1;
    let minStatic: CellValue = null;
    let minInc = true;
    let hasMax = false;
    let maxSlotIdx = -1;
    let maxStatic: CellValue = null;
    let maxInc = true;

    const w = stmt.where;
    if (
      w.kind === 'between' &&
      !w.negated &&
      w.low.kind === 'literal' &&
      w.high.kind === 'literal'
    ) {
      targetColIdx = resolveSimpleCol(w.expr);
      if (targetColIdx < 0) return null;
      hasMin = true;
      minSlotIdx = getSentinelSlotIndex(w.low.value);
      minStatic = minSlotIdx >= 0 ? null : w.low.value;
      minInc = true;
      hasMax = true;
      maxSlotIdx = getSentinelSlotIndex(w.high.value);
      maxStatic = maxSlotIdx >= 0 ? null : w.high.value;
      maxInc = true;
    } else if (
      w.kind === 'binary' &&
      (w.op === '>' || w.op === '>=' || w.op === '<' || w.op === '<=')
    ) {
      if (w.left.kind === 'column' && w.right.kind === 'literal') {
        targetColIdx = resolveSimpleCol(w.left);
        if (targetColIdx < 0) return null;
        const slot = getSentinelSlotIndex(w.right.value);
        const isMin = w.op === '>' || w.op === '>=';
        const inc = w.op === '>=' || w.op === '<=';
        if (isMin) {
          hasMin = true;
          minSlotIdx = slot;
          minStatic = slot >= 0 ? null : w.right.value;
          minInc = inc;
        } else {
          hasMax = true;
          maxSlotIdx = slot;
          maxStatic = slot >= 0 ? null : w.right.value;
          maxInc = inc;
        }
      } else {
        return null;
      }
    } else {
      return null;
    }

    let orderDesc = false;
    if (stmt.orderBy.length === 1) {
      const ord = stmt.orderBy[0];
      if (ord.nocase || ord.collation || ord.expr.kind !== 'column')
        return null;
      const ordColIdx = resolveSimpleCol(ord.expr);
      if (ordColIdx !== targetColIdx) return null;
      orderDesc = ord.direction === 'DESC';
    }

    const secIdx = getOrBuildSingleColIndex(
      ctx,
      tblName,
      targetColIdx,
      cachedData,
      cols,
    );
    if (!secIdx?.col0Slice) return null;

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
        const ci = resolveSimpleCol(it.expr);
        if (ci === -1) return null;
        projColIndices.push(ci);
        projColNames.push(it.alias ?? cols[ci].name);
      } else {
        return null;
      }
    }

    return {
      kind: 'rangeSelect',
      schemaVersion: ctx.schemaVersion,
      tblKey,
      data: cachedData,
      secIdx,
      minSlotIdx,
      minStatic,
      minInc,
      hasMin,
      maxSlotIdx,
      maxStatic,
      maxInc,
      hasMax,
      orderDesc,
      limit: stmt.limit !== undefined ? stmt.limit : -1,
      offset: stmt.offset ?? 0,
      projColIndices,
      projColNames,
      paramSlots: this.paramSlots,
    };
  }

  private lookupFastRangeSlice(
    plan: FastRangeSelectPlan,
    params: unknown[],
  ): { ok: boolean; lo: number; hi: number; rowIndices: Int32Array } {
    const slice = plan.secIdx.col0Slice;
    if (!slice) {
      return { ok: false, lo: 0, hi: 0, rowIndices: new Int32Array(0) };
    }
    let minVal: CellValue | null = null;
    let maxVal: CellValue | null = null;
    if (plan.hasMin) {
      if (plan.minSlotIdx >= 0) {
        const resolved = resolveFastParamValue(
          plan.paramSlots,
          plan.minSlotIdx,
          params,
        );
        if (!resolved.ok)
          return {
            ok: false,
            lo: 0,
            hi: 0,
            rowIndices: slice.rowIndices,
          };
        minVal = resolved.value;
      } else {
        minVal = plan.minStatic;
      }
      if (minVal === null || minVal === undefined) {
        return {
          ok: true,
          lo: 0,
          hi: 0,
          rowIndices: slice.rowIndices,
        };
      }
    }
    if (plan.hasMax) {
      if (plan.maxSlotIdx >= 0) {
        const resolved = resolveFastParamValue(
          plan.paramSlots,
          plan.maxSlotIdx,
          params,
        );
        if (!resolved.ok)
          return {
            ok: false,
            lo: 0,
            hi: 0,
            rowIndices: slice.rowIndices,
          };
        maxVal = resolved.value;
      } else {
        maxVal = plan.maxStatic;
      }
      if (maxVal === null || maxVal === undefined) {
        return {
          ok: true,
          lo: 0,
          hi: 0,
          rowIndices: slice.rowIndices,
        };
      }
    }
    const bounds = lookupSliceRange(
      slice,
      minVal,
      plan.minInc,
      maxVal,
      plan.maxInc,
    );
    if (!bounds)
      return { ok: false, lo: 0, hi: 0, rowIndices: slice.rowIndices };
    return {
      ok: true,
      lo: bounds[0],
      hi: bounds[1],
      rowIndices: slice.rowIndices,
    };
  }

  private executeInternal(params: unknown[]): QueryResult {
    this.assertActive();
    this._cursorGeneration++;
    const effectiveParams = this.resolveParams(params);
    if (!this._readonly && this.host.isReadonly) {
      throw new SQLiteError(
        'attempt to write a readonly database',
        8,
        'SQLITE_READONLY',
      );
    }
    if (
      this.parsedParams.tokens.length === 0 &&
      this.parsedAst !== null &&
      (!this.host.isStrict || effectiveParams.length === 0)
    ) {
      return this.host.execAstInternal(this.parsedAst, !this._readonly);
    }
    const boundSql = bindSqlParams(
      this.sql,
      this.parsedParams,
      effectiveParams,
      {
        strict: this.host.isStrict,
        safeIntegers: this._safeIntegers,
      },
    );
    return this.host.execSingleInternal(boundSql, !this._readonly);
  }

  private buildRowObject(columns: string[], row: CellValue[]): ReturnType {
    const obj: Record<string, unknown> = this._rowClass
      ? Object.create(this._rowClass.prototype)
      : {};
    for (let c = 0; c < columns.length; c++) {
      obj[columns[c]] = convertCellValue(row[c], this._safeIntegers);
    }
    return obj as ReturnType;
  }

  all(...params: ParamsType): ReturnType[] {
    this.assertActive();
    if (!this.host.isStrict) {
      const plan = this.tryBuildFastPlan();
      if (plan && plan.kind === 'pkSelect') {
        const effectiveParams = this.resolveParams(params);
        const lookup = this.lookupFastPkRow(plan, effectiveParams);
        if (lookup.ok) {
          this._cursorGeneration++;
          if (!lookup.row) return [];
          const projRow = new Array<CellValue>(plan.projColIndices.length);
          for (let c = 0; c < plan.projColIndices.length; c++) {
            projRow[c] = lookup.row[plan.projColIndices[c]];
          }
          return [this.buildRowObject(plan.projColNames, projRow)];
        }
      } else if (plan && plan.kind === 'rangeSelect') {
        const effectiveParams = this.resolveParams(params);
        const lookup = this.lookupFastRangeSlice(plan, effectiveParams);
        if (lookup.ok) {
          this._cursorGeneration++;
          const total = Math.max(0, lookup.hi - lookup.lo);
          const avail = Math.max(0, total - plan.offset);
          const count = plan.limit >= 0 ? Math.min(plan.limit, avail) : avail;
          const out = new Array<ReturnType>(count);
          const srcRows = plan.data.rows;
          const rIdx = lookup.rowIndices;
          const pCols = plan.projColIndices;
          const pNames = plan.projColNames;
          const pLen = pCols.length;
          for (let i = 0; i < count; i++) {
            const pos = plan.orderDesc
              ? lookup.hi - 1 - plan.offset - i
              : lookup.lo + plan.offset + i;
            const row = srcRows[rIdx[pos]];
            const projRow = new Array<CellValue>(pLen);
            for (let c = 0; c < pLen; c++) projRow[c] = row[pCols[c]];
            out[i] = this.buildRowObject(pNames, projRow);
          }
          return out;
        }
      }
    }
    const res = this.executeInternal(params);
    const cols = res.columns;
    const rows = res.values;
    const out = new Array<ReturnType>(rows.length);
    for (let r = 0; r < rows.length; r++) {
      out[r] = this.buildRowObject(cols, rows[r]);
    }
    return out;
  }

  get(...params: ParamsType): ReturnType | null {
    this.assertActive();
    if (!this.host.isStrict) {
      const plan = this.tryBuildFastPlan();
      if (plan && plan.kind === 'pkSelect') {
        const effectiveParams = this.resolveParams(params);
        const lookup = this.lookupFastPkRow(plan, effectiveParams);
        if (lookup.ok) {
          this._cursorGeneration++;
          if (!lookup.row) return null;
          const projRow = new Array<CellValue>(plan.projColIndices.length);
          for (let c = 0; c < plan.projColIndices.length; c++) {
            projRow[c] = lookup.row[plan.projColIndices[c]];
          }
          return this.buildRowObject(plan.projColNames, projRow);
        }
      } else if (plan && plan.kind === 'rangeSelect') {
        const effectiveParams = this.resolveParams(params);
        const lookup = this.lookupFastRangeSlice(plan, effectiveParams);
        if (lookup.ok) {
          this._cursorGeneration++;
          const total = Math.max(0, lookup.hi - lookup.lo);
          if (total <= plan.offset || plan.limit === 0) return null;
          const pos = plan.orderDesc
            ? lookup.hi - 1 - plan.offset
            : lookup.lo + plan.offset;
          const row = plan.data.rows[lookup.rowIndices[pos]];
          const projRow = new Array<CellValue>(plan.projColIndices.length);
          for (let c = 0; c < plan.projColIndices.length; c++)
            projRow[c] = row[plan.projColIndices[c]];
          return this.buildRowObject(plan.projColNames, projRow);
        }
      }
    }
    const res = this.executeInternal(params);
    if (res.values.length === 0) return null;
    return this.buildRowObject(res.columns, res.values[0]);
  }

  values(
    ...params: ParamsType
  ): Array<Array<string | bigint | number | Uint8Array | null>> {
    this.assertActive();
    if (!this.host.isStrict) {
      const plan = this.tryBuildFastPlan();
      if (plan && plan.kind === 'pkSelect') {
        const effectiveParams = this.resolveParams(params);
        const lookup = this.lookupFastPkRow(plan, effectiveParams);
        if (lookup.ok) {
          this._cursorGeneration++;
          if (!lookup.row) return [];
          const proj = new Array<string | bigint | number | Uint8Array | null>(
            plan.projColIndices.length,
          );
          for (let c = 0; c < plan.projColIndices.length; c++) {
            proj[c] = convertCellValue(
              lookup.row[plan.projColIndices[c]],
              this._safeIntegers,
            );
          }
          return [proj];
        }
      } else if (plan && plan.kind === 'rangeSelect') {
        const effectiveParams = this.resolveParams(params);
        const lookup = this.lookupFastRangeSlice(plan, effectiveParams);
        if (lookup.ok) {
          this._cursorGeneration++;
          const total = Math.max(0, lookup.hi - lookup.lo);
          const avail = Math.max(0, total - plan.offset);
          const count = plan.limit >= 0 ? Math.min(plan.limit, avail) : avail;
          const out = new Array<
            Array<string | bigint | number | Uint8Array | null>
          >(count);
          const srcRows = plan.data.rows;
          const rIdx = lookup.rowIndices;
          const pCols = plan.projColIndices;
          const pLen = pCols.length;
          const safeInt = this._safeIntegers;
          if (!safeInt && pLen === 2) {
            const c0 = pCols[0];
            const c1 = pCols[1];
            for (let i = 0; i < count; i++) {
              const pos = plan.orderDesc
                ? lookup.hi - 1 - plan.offset - i
                : lookup.lo + plan.offset + i;
              const row = srcRows[rIdx[pos]];
              out[i] = [row[c0] ?? null, row[c1] ?? null];
            }
          } else {
            for (let i = 0; i < count; i++) {
              const pos = plan.orderDesc
                ? lookup.hi - 1 - plan.offset - i
                : lookup.lo + plan.offset + i;
              const row = srcRows[rIdx[pos]];
              const proj = new Array<
                string | bigint | number | Uint8Array | null
              >(pLen);
              for (let c = 0; c < pLen; c++) {
                proj[c] = convertCellValue(row[pCols[c]], safeInt);
              }
              out[i] = proj;
            }
          }
          return out;
        }
      }
    }
    const res = this.executeInternal(params);
    const rows = res.values;
    if (!this._safeIntegers && res.freshRows) {
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        for (let c = 0; c < row.length; c++) {
          const v = row[c];
          if (v === undefined) row[c] = null;
          else if (typeof v === 'bigint') row[c] = Number(v);
        }
      }
      return rows as Array<Array<string | bigint | number | Uint8Array | null>>;
    }
    const out = new Array<Array<string | bigint | number | Uint8Array | null>>(
      rows.length,
    );
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const converted = new Array<string | bigint | number | Uint8Array | null>(
        row.length,
      );
      for (let c = 0; c < row.length; c++) {
        converted[c] = convertCellValue(row[c], this._safeIntegers);
      }
      out[r] = converted;
    }
    return out;
  }

  raw(...params: ParamsType): Array<Array<Uint8Array | null>> {
    const res = this.executeInternal(params);
    const rows = res.values;
    const out = new Array<Array<Uint8Array | null>>(rows.length);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const rawRow = new Array<Uint8Array | null>(row.length);
      for (let c = 0; c < row.length; c++) {
        rawRow[c] = cellToRawBytes(row[c]);
      }
      out[r] = rawRow;
    }
    return out;
  }

  run(...params: ParamsType): Changes {
    this.assertActive();
    if (
      !this.host.isReadonly &&
      !this.host.isStrict &&
      !this.host.hasRowHooks &&
      !this._safeIntegers
    ) {
      const plan = this.tryBuildFastPlan();
      if (plan && plan.kind === 'insert') {
        const effectiveParams = this.resolveParams(params);
        const row = plan.defaultTemplate.slice();
        const bindings = plan.bindings;
        let allResolved = true;
        for (let i = 0; i < bindings.length; i++) {
          const b = bindings[i];
          if (b.paramSlotIdx >= 0) {
            const resolved = resolveFastParamValue(
              plan.paramSlots,
              b.paramSlotIdx,
              effectiveParams,
            );
            if (!resolved.ok) {
              allResolved = false;
              break;
            }
            row[b.colIdx] = coerceByAffinity(resolved.value, b.affinity);
          } else {
            row[b.colIdx] = b.staticVal;
          }
        }

        if (allResolved) {
          this._cursorGeneration++;
          const ctx = this.host.engineContext;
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
              throw new SQLiteError(
                `NOT NULL constraint failed: ${plan.tableName}.${plan.cols[ci].name}`,
                1299,
                'SQLITE_CONSTRAINT_NOTNULL',
              );
            }
          }

          if (plan.pkIdx) {
            const pkVal = row[plan.pkIdx.colIdx];
            if (pkVal !== null && pkVal !== undefined) {
              const normPk = pkVal === 0 ? 0 : pkVal;
              if (plan.pkIdx.map.has(normPk)) {
                throw new SQLiteError(
                  `PRIMARY KEY constraint failed: ${plan.tableName}.${plan.pkColName}`,
                  1555,
                  'SQLITE_CONSTRAINT_PRIMARYKEY',
                );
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
          this.host.afterDirectWrite();
          return { changes: 1, lastInsertRowid: ctx.lastInsertRowid };
        }
      }
    }

    const res = this.executeInternal(params);
    const rawRowid = this.host.getLastInsertRowid();
    const lastInsertRowid = this._safeIntegers
      ? typeof rawRowid === 'bigint'
        ? rawRowid
        : BigInt(Math.trunc(rawRowid))
      : typeof rawRowid === 'bigint'
        ? Number(rawRowid)
        : rawRowid;
    return {
      changes: res.rowsAffected ?? 0,
      lastInsertRowid,
    };
  }

  iterate(...params: ParamsType): IterableIterator<ReturnType> {
    const res = this.executeInternal(params);
    const myGen = this._cursorGeneration;
    const cols = res.columns;
    const rows = res.values;
    let idx = 0;
    const self = this;

    const iterator: IterableIterator<ReturnType> = {
      [Symbol.iterator]() {
        return iterator;
      },
      next(): IteratorResult<ReturnType> {
        if (self._finalized) {
          throw new SQLiteError(
            self._closedByDb
              ? 'Database has closed'
              : 'Statement has finalized',
            21,
            'SQLITE_MISUSE',
          );
        }
        if (self._cursorGeneration !== myGen) {
          throw new SQLiteError(
            'Statement iterator was invalidated by another query on the same Statement',
            21,
            'SQLITE_MISUSE',
          );
        }
        if (idx >= rows.length) {
          return { done: true, value: undefined };
        }
        return { done: false, value: self.buildRowObject(cols, rows[idx++]) };
      },
      return(): IteratorResult<ReturnType> {
        idx = rows.length;
        return { done: true, value: undefined };
      },
    };
    return iterator;
  }

  [Symbol.iterator](): IterableIterator<ReturnType> {
    return this.iterate(...([] as unknown as ParamsType));
  }

  private resolveSelectMetadata(): {
    names: string[];
    declared: Array<string | null>;
  } | null {
    const ast = this.parsedAst;
    if (!ast) return { names: [], declared: [] };

    if (ast.kind === 'select') {
      return this.resolveSelectAstMetadata(ast);
    }

    if (
      (ast.kind === 'insert' ||
        ast.kind === 'update' ||
        ast.kind === 'delete') &&
      ast.returning &&
      ast.returning.length > 0
    ) {
      const tableCols = this.host.getTableColumns(ast.table);
      const colTypeMap = new Map<string, string>();
      for (const c of tableCols)
        colTypeMap.set(c.name.toLowerCase(), c.type || '');
      const names: string[] = [];
      const declared: Array<string | null> = [];
      for (let i = 0; i < ast.returning.length; i++) {
        const it = ast.returning[i];
        if (it.expr.kind === 'star') {
          for (const c of tableCols) {
            names.push(c.name);
            declared.push(c.type || null);
          }
        } else {
          names.push(it.alias ?? defaultColumnLabel(it.expr, i));
          if (it.expr.kind === 'column') {
            const dt = colTypeMap.get(it.expr.name.toLowerCase());
            declared.push(dt && dt.length > 0 ? dt : null);
          } else {
            declared.push(null);
          }
        }
      }
      return { names, declared };
    }

    return null;
  }

  private resolveSelectAstMetadata(ast: SelectStatement): {
    names: string[];
    declared: Array<string | null>;
  } {
    const sourceTables: {
      alias: string;
      tableName: string;
      cols: { name: string; type: string }[];
    }[] = [];
    const addSource = (ref: SelectStatement['from']) => {
      if (!ref) return;
      const alias = (ref.alias ?? ref.name).toLowerCase();
      if (ref.subquery) {
        const sub = this.resolveSelectAstMetadata(ref.subquery);
        sourceTables.push({
          alias,
          tableName: ref.name.toLowerCase(),
          cols: sub.names.map((n, i) => ({
            name: n,
            type: sub.declared[i] ?? '',
          })),
        });
      } else {
        const tableCols = this.host.getTableColumns(ref.name);
        if (tableCols.length > 0) {
          sourceTables.push({
            alias,
            tableName: ref.name.toLowerCase(),
            cols: tableCols,
          });
        } else {
          try {
            const colNames = this.host.getSourceColumnNames(ref.name);
            sourceTables.push({
              alias,
              tableName: ref.name.toLowerCase(),
              cols: colNames.map((n) => ({ name: n, type: '' })),
            });
          } catch {
            // CTE or unresolved source
          }
        }
      }
    };

    addSource(ast.from);
    for (const j of ast.joins) addSource(j.table);

    const names: string[] = [];
    const declared: Array<string | null> = [];

    for (let i = 0; i < ast.items.length; i++) {
      const it = ast.items[i];
      if (it.expr.kind === 'star') {
        const tblFilter = it.expr.table?.toLowerCase();
        const seenNaturalCols = new Set<string>();
        for (let sIdx = 0; sIdx < sourceTables.length; sIdx++) {
          const src = sourceTables[sIdx];
          if (
            tblFilter &&
            src.alias !== tblFilter &&
            src.tableName !== tblFilter
          )
            continue;
          const joinClause = sIdx > 0 ? ast.joins[sIdx - 1] : undefined;
          const skipCols = new Set<string>();
          if (!tblFilter && joinClause) {
            if (joinClause.using && joinClause.using.length > 0) {
              for (const u of joinClause.using) skipCols.add(u.toLowerCase());
            } else if (joinClause.natural) {
              for (const prevCol of seenNaturalCols) skipCols.add(prevCol);
            }
          }
          for (const c of src.cols) {
            const cLower = c.name.toLowerCase();
            if (skipCols.has(cLower)) continue;
            seenNaturalCols.add(cLower);
            names.push(c.name);
            declared.push(c.type && c.type.length > 0 ? c.type : null);
          }
        }
      } else {
        names.push(it.alias ?? defaultColumnLabel(it.expr, i));
        if (it.expr.kind === 'column') {
          const colLower = it.expr.name.toLowerCase();
          const tblFilter = it.expr.table?.toLowerCase();
          let foundType: string | null = null;
          for (const src of sourceTables) {
            if (
              tblFilter &&
              src.alias !== tblFilter &&
              src.tableName !== tblFilter
            )
              continue;
            const hit = src.cols.find((c) => c.name.toLowerCase() === colLower);
            if (hit) {
              foundType = hit.type && hit.type.length > 0 ? hit.type : null;
              break;
            }
          }
          declared.push(foundType);
        } else {
          declared.push(null);
        }
      }
    }

    return { names, declared };
  }

  get columnNames(): string[] {
    this.assertActive();
    if (!this._reader) return [];
    const meta = this.resolveSelectMetadata();
    if (meta && meta.names.length > 0) return meta.names;
    const boundSql = bindSqlParams(
      this.sql,
      this.parsedParams,
      this._lastParams,
      {
        strict: false,
        safeIntegers: this._safeIntegers,
      },
    );
    const res = this.host.execSingleInternal(boundSql, false);
    return res.columns.slice();
  }

  get paramsCount(): number {
    this.assertActive();
    return this.parsedParams.paramsCount;
  }

  get reader(): boolean {
    this.assertActive();
    return this._reader;
  }

  get readonly(): boolean {
    this.assertActive();
    return this._readonly;
  }

  get isFinalized(): boolean {
    return this._finalized;
  }

  get columnTypes(): Array<ColumnTypeName> {
    this.assertActive();
    if (!this._readonly) {
      throw new SQLiteError(
        'columnTypes is only available for read-only statements',
        21,
        'SQLITE_MISUSE',
      );
    }
    if (!this._reader) return [];
    const boundSql = bindSqlParams(
      this.sql,
      this.parsedParams,
      this._lastParams,
      {
        strict: false,
        safeIntegers: this._safeIntegers,
      },
    );
    const res = this.host.execSingleInternal(boundSql, false);
    if (res.values.length === 0) {
      return res.columns.map(() => 'NULL');
    }
    const firstRow = res.values[0];
    return firstRow.map(inferRuntimeColumnType);
  }

  get declaredTypes(): Array<string | null> {
    this.assertActive();
    if (!this._reader) return [];
    const meta = this.resolveSelectMetadata();
    if (meta) return meta.declared;
    return this.columnNames.map(() => null);
  }

  safeIntegers(enabled: boolean): this;
  safeIntegers(): boolean;
  safeIntegers(enabled?: boolean): this | boolean {
    this.assertActive();
    if (enabled === undefined) {
      return this._safeIntegers;
    }
    this._safeIntegers = Boolean(enabled);
    return this;
  }

  as<T = unknown>(
    Class: new (...args: never[]) => T,
  ): Statement<T, ParamsType> {
    this.assertActive();
    if (typeof Class !== 'function') {
      throw new TypeError('Statement.as() expects a class constructor');
    }
    this._rowClass = Class;
    return this as unknown as Statement<T, ParamsType>;
  }

  finalize(): void {
    this._finalized = true;
    this._cursorGeneration++;
    this.fastPlan = null;
  }

  [Symbol.dispose](): void {
    this.finalize();
  }

  toString(): string {
    if (this._finalized) return '';
    try {
      return bindSqlParams(this.sql, this.parsedParams, this._lastParams, {
        strict: false,
        safeIntegers: this._safeIntegers,
      });
    } catch {
      return this.sql;
    }
  }

  toJSON(): {
    sql: string;
    isFinalized: boolean;
    paramsCount: number;
    columnNames: string[];
  } {
    if (this._finalized) {
      return {
        sql: '',
        isFinalized: true,
        paramsCount: this.parsedParams.paramsCount,
        columnNames: [],
      };
    }
    return {
      sql: this.toString(),
      isFinalized: this._finalized,
      paramsCount: this.parsedParams.paramsCount,
      columnNames: this.columnNames,
    };
  }
}
