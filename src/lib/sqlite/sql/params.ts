import { SQLiteError } from '../core/error';
import { bytesToHex } from '../core/values';

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

export interface ParamToken {
  start: number;
  end: number;
  kind: 'pos' | 'named';
  /** 1-based SQLite parameter index */
  index: number;
  /** Full name including prefix ($foo, :foo, @foo) for named params */
  fullKey?: string;
  /** Name without prefix (foo) for named params */
  bareKey?: string;
}

export interface ParsedSqlParams {
  tokens: ParamToken[];
  paramsCount: number;
}

/**
 * Format a value as an inline SQLite literal (used by trigger expansion and internal helpers).
 */
export function sqlLiteralFromParam(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number')
    return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Uint8Array) return `X'${bytesToHex(val)}'`;
  return `'${String(val).replace(/'/g, "''")}'`;
}

/**
 * Scan a SQL string for SQLite parameter placeholders (`?`, `?NNN`, `$name`, `:name`, `@name`)
 * following SQLite's exact indexing rules.
 */
export function scanSqlParams(sql: string): ParsedSqlParams {
  const tokens: ParamToken[] = [];
  const namedIndices = new Map<string, number>();
  let nextIndex = 1;
  let maxIndex = 0;

  let i = 0;
  const len = sql.length;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inBracket = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (!inSingle && !inDouble && !inBacktick && !inBracket) {
      if (ch === '-' && next === '-') {
        inLineComment = true;
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 2;
        continue;
      }
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (inBacktick) {
      if (ch === '`' && next === '`') {
        i += 2;
        continue;
      }
      if (ch === '`') inBacktick = false;
      i++;
      continue;
    }
    if (inBracket) {
      if (ch === ']') inBracket = false;
      i++;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      i++;
      continue;
    }
    if (ch === '[') {
      inBracket = true;
      i++;
      continue;
    }

    if (ch === '?') {
      let j = i + 1;
      while (j < len && sql[j] >= '0' && sql[j] <= '9') j++;
      let idx: number;
      if (j > i + 1) {
        idx = Number(sql.slice(i + 1, j));
        if (idx >= nextIndex) nextIndex = idx + 1;
      } else {
        idx = nextIndex++;
      }
      if (idx > maxIndex) maxIndex = idx;
      tokens.push({ start: i, end: j, kind: 'pos', index: idx });
      i = j;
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
      let idx = namedIndices.get(fullKey);
      if (idx === undefined) {
        idx = nextIndex++;
        namedIndices.set(fullKey, idx);
      }
      if (idx > maxIndex) maxIndex = idx;
      tokens.push({
        start: i,
        end: j,
        kind: 'named',
        index: idx,
        fullKey,
        bareKey,
      });
      i = j;
      continue;
    }

    i++;
  }

  return { tokens, paramsCount: maxIndex };
}

function isPlainBindingsObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== 'object') return false;
  if (Array.isArray(val)) return false;
  if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) return false;
  if (
    typeof SharedArrayBuffer !== 'undefined' &&
    val instanceof SharedArrayBuffer
  )
    return false;
  return true;
}

export function formatSqlParamLiteral(
  val: unknown,
  safeIntegers: boolean,
): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return 'NULL';
    if (Object.is(val, -0)) return '-0.0';
    if (Number.isSafeInteger(val)) return String(val);
    const s = String(val);
    return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
  }
  if (typeof val === 'bigint') {
    if (safeIntegers && (val < INT64_MIN || val > INT64_MAX)) {
      throw new RangeError(
        `BigInt value ${val} is out of signed 64-bit integer range`,
      );
    }
    return BigInt.asIntN(64, val).toString();
  }
  if (typeof val === 'string') {
    return `'${val.replace(/'/g, "''")}'`;
  }
  if (val instanceof Uint8Array) {
    return `X'${bytesToHex(val)}'`;
  }
  if (
    val instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' &&
      val instanceof SharedArrayBuffer)
  ) {
    return `X'${bytesToHex(new Uint8Array(val))}'`;
  }
  if (ArrayBuffer.isView(val)) {
    return `X'${bytesToHex(new Uint8Array(val.buffer, val.byteOffset, val.byteLength))}'`;
  }
  throw new TypeError(
    `Binding parameter has unsupported type: ${typeof val === 'object' ? (val?.constructor?.name ?? 'Object') : typeof val}`,
  );
}

/**
 * Bind parameters to a SQL string with full `bun:sqlite` semantics:
 * - Positional (`?`, `?NNN`) and named (`$foo`, `:foo`, `@foo`)
 * - `strict: true` throws on missing named/positional params and prefers bare keys over prefixed keys
 * - `strict: false` binds missing params as NULL and prefers prefixed keys over bare keys
 * - `safeIntegers: true` validates 64-bit signed `bigint` bounds (throwing `RangeError`)
 */
export function bindSqlParams(
  sql: string,
  parsed: ParsedSqlParams,
  params: unknown[],
  options: { strict: boolean; safeIntegers: boolean },
): string {
  if (parsed.tokens.length === 0) return sql;

  const hasParams = params.length > 0;
  let namedObj: Record<string, unknown> | null = null;
  let positional: unknown[] | null = null;

  if (hasParams) {
    if (params.length === 1 && Array.isArray(params[0])) {
      positional = params[0];
    } else if (params.length === 1 && isPlainBindingsObject(params[0])) {
      namedObj = params[0];
    } else {
      positional = params;
    }
  }

  let out = '';
  let cursor = 0;

  for (let i = 0; i < parsed.tokens.length; i++) {
    const tok = parsed.tokens[i];
    out += sql.slice(cursor, tok.start);

    let val: unknown;
    let found = false;

    if (tok.kind === 'named') {
      if (namedObj) {
        const fullKey = tok.fullKey ?? '';
        const bareKey = tok.bareKey ?? '';
        if (options.strict) {
          if (Object.hasOwn(namedObj, bareKey)) {
            val = namedObj[bareKey];
            found = true;
          } else if (Object.hasOwn(namedObj, fullKey)) {
            val = namedObj[fullKey];
            found = true;
          }
        } else {
          if (Object.hasOwn(namedObj, fullKey)) {
            val = namedObj[fullKey];
            found = true;
          } else if (Object.hasOwn(namedObj, bareKey)) {
            val = namedObj[bareKey];
            found = true;
          }
        }
      } else if (positional && tok.index - 1 < positional.length) {
        val = positional[tok.index - 1];
        found = true;
      }

      if (!found && options.strict) {
        throw new SQLiteError(
          `Missing parameter "${tok.fullKey}"`,
          25,
          'SQLITE_RANGE',
        );
      }
    } else {
      const idx = tok.index - 1;
      if (positional && idx >= 0 && idx < positional.length) {
        val = positional[idx];
        found = true;
      } else if (options.strict && hasParams) {
        throw new SQLiteError(
          `Missing positional parameter at index ${tok.index}`,
          25,
          'SQLITE_RANGE',
        );
      }
    }

    out += formatSqlParamLiteral(found ? val : null, options.safeIntegers);
    cursor = tok.end;
  }

  out += sql.slice(cursor);
  return out;
}
