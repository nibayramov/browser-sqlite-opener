import { bytesToHex } from '../core/values';

export function sqlLiteralFromParam(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Uint8Array) return `X'${bytesToHex(val)}'`;
  return `'${String(val).replace(/'/g, "''")}'`;
}

export function bindSqlParams(sql: string, params: unknown[]): string {
  if (params.length === 0) return sql;
  const namedObj: Record<string, unknown> | null =
    params.length === 1 &&
    params[0] !== null &&
    typeof params[0] === 'object' &&
    !(params[0] instanceof Uint8Array) &&
    !Array.isArray(params[0])
      ? (params[0] as Record<string, unknown>)
      : null;
  const positional: unknown[] =
    params.length === 1 && Array.isArray(params[0]) ? params[0] : params;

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
        if (j > i + 1) {
          const idx = Number(sql.slice(i + 1, j)) - 1;
          out += sqlLiteralFromParam(positional[idx]);
          i = j;
        } else {
          out += sqlLiteralFromParam(positional[posIdx++]);
          i++;
        }
        continue;
      }
      if ((ch === '$' || ch === ':' || ch === '@') && i + 1 < len && /[A-Za-z_]/.test(sql[i + 1])) {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_]/.test(sql[j])) j++;
        const fullKey = sql.slice(i, j);
        const bareKey = sql.slice(i + 1, j);
        let val: unknown = null;
        if (namedObj) {
          if (fullKey in namedObj) val = namedObj[fullKey];
          else if (bareKey in namedObj) val = namedObj[bareKey];
        }
        out += sqlLiteralFromParam(val);
        i = j;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}
