import type { MasterRow } from '../binary/types';
import type { ColumnInfo } from '../core/types';
import {
  findMatchingParen,
  splitTopLevelCommas,
  unquoteIdent,
} from './sqlFormat';

/**
 * Parses column definitions from a CREATE TABLE statement.
 */
export function parseCreateTableColumns(
  createSql: string | null,
): ColumnInfo[] {
  if (!createSql) return [];

  const cleaned = createSql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');

  const openIdx = cleaned.indexOf('(');
  const closeIdx = cleaned.lastIndexOf(')');
  if (openIdx === -1 || closeIdx === -1 || closeIdx <= openIdx) return [];

  const body = cleaned.slice(openIdx + 1, closeIdx);
  const parts = splitTopLevelCommas(body);

  const columns: ColumnInfo[] = [];
  const tableLevelPkCols = new Set<string>();

  for (const part of parts) {
    const upper = part.trim().toUpperCase();
    if (
      upper.startsWith('PRIMARY KEY') ||
      upper.startsWith('CONSTRAINT') ||
      upper.startsWith('FOREIGN KEY') ||
      upper.startsWith('UNIQUE') ||
      upper.startsWith('CHECK')
    ) {
      const pkMatch = part.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
      if (pkMatch) {
        for (const colToken of pkMatch[1].split(',')) {
          const colName = unquoteIdent(colToken.trim().split(/\s+/)[0]);
          tableLevelPkCols.add(colName.toLowerCase());
        }
      }
      continue;
    }

    const nameMatch = part.match(
      /^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*([\s\S]*)$/,
    );
    if (!nameMatch) continue;

    const colName = unquoteIdent(nameMatch[1]);
    const rest = (nameMatch[2] ?? '').trim();

    const typeMatch = rest.match(
      /^([A-Za-z0-9_]+(?:\s+[A-Za-z0-9_]+)?(?:\s*\([^)]*\))?)?/i,
    );
    let colType = '';
    const constraintKeywords = new Set([
      'PRIMARY',
      'NOT',
      'NULL',
      'UNIQUE',
      'CHECK',
      'DEFAULT',
      'COLLATE',
      'REFERENCES',
      'GENERATED',
      'AS',
      'CONSTRAINT',
    ]);

    if (typeMatch?.[1]) {
      const tokens = typeMatch[1].trim().split(/\s+/);
      const validTokens: string[] = [];
      for (const tok of tokens) {
        if (constraintKeywords.has(tok.toUpperCase())) break;
        validTokens.push(tok);
      }
      colType = validTokens.join(' ');
    }

    const notnull = /\bNOT\s+NULL\b/i.test(rest);
    const pk = /\bPRIMARY\s+KEY\b/i.test(rest);
    const autoincrement = /\bAUTOINCREMENT\b/i.test(rest);

    let dflt: string | null = null;
    const defaultKwMatch = /\bDEFAULT\s+/i.exec(rest);
    if (defaultKwMatch) {
      const afterDef = rest.slice(
        defaultKwMatch.index + defaultKwMatch[0].length,
      );
      if (afterDef.startsWith('(')) {
        const endParen = findMatchingParen(afterDef, 0);
        dflt =
          endParen !== -1
            ? afterDef.slice(0, endParen + 1)
            : afterDef.split(/\s+/)[0];
      } else {
        const m = afterDef.match(/^('(?:''|[^'])*'|[^\s,]+)/);
        if (m) dflt = m[1];
      }
    }

    let generatedExpr: string | undefined;
    let generatedStored: boolean | undefined;
    const genMatch = /\b(?:GENERATED\s+ALWAYS\s+)?AS\s*\(/i.exec(rest);
    if (genMatch) {
      const parenStart = genMatch.index + genMatch[0].length - 1;
      const parenEnd = findMatchingParen(rest, parenStart);
      if (parenEnd !== -1) {
        generatedExpr = rest.slice(parenStart + 1, parenEnd).trim();
        const tail = rest
          .slice(parenEnd + 1)
          .trim()
          .toUpperCase();
        generatedStored = tail.startsWith('STORED');
      }
    }

    const restNoStrings = rest.replace(/'(?:''|[^'])*'/g, "''");
    const collateMatch = restNoStrings.match(
      /\bCOLLATE\s+(BINARY|NOCASE|RTRIM)\b/i,
    );
    const colInfo: ColumnInfo = {
      cid: columns.length,
      name: colName,
      type: colType.toUpperCase() || 'ANY',
      notnull,
      dflt_value: dflt,
      pk,
    };
    if (collateMatch) {
      colInfo.collation =
        collateMatch[1].toUpperCase() as ColumnInfo['collation'];
    }
    if (autoincrement) colInfo.autoincrement = true;
    if (generatedExpr !== undefined) {
      colInfo.generatedExpr = generatedExpr;
      colInfo.generatedStored = generatedStored;
    }

    columns.push(colInfo);
  }

  for (const col of columns) {
    if (tableLevelPkCols.has(col.name.toLowerCase())) {
      col.pk = true;
    }
  }

  return columns;
}

/**
 * Extracts the leading ascending column name from a CREATE INDEX statement,
 * or from a table's PRIMARY KEY definition for `sqlite_autoindex_<table>_1`.
 * Returns null for partial, DESC, expression, or unsupported indexes.
 */
export function parseIndexLeadingColumn(
  indexRow: MasterRow,
  tableSql: string | null,
): string | null {
  if (indexRow.sql) {
    const cleaned = indexRow.sql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ');
    const openIdx = cleaned.indexOf('(');
    const closeIdx = cleaned.lastIndexOf(')');
    if (openIdx === -1 || closeIdx <= openIdx) return null;
    if (/\bWHERE\b/i.test(cleaned.slice(closeIdx + 1))) return null;
    const parts = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx));
    if (parts.length === 0) return null;
    const first = parts[0].trim();
    if (/\bDESC\b/i.test(first) || /\bCOLLATE\b/i.test(first)) return null;
    const m = first.match(
      /^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\s+ASC)?$/i,
    );
    if (!m) return null;
    return unquoteIdent(m[1]);
  }

  if (indexRow.name.endsWith('_1') && tableSql) {
    if (/\bWITHOUT\s+ROWID\b/i.test(tableSql)) return null;
    const cleaned = tableSql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ');
    const openIdx = cleaned.indexOf('(');
    const closeIdx = cleaned.lastIndexOf(')');
    if (openIdx === -1 || closeIdx <= openIdx) return null;
    const parts = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx));

    for (const part of parts) {
      const pkMatch = part.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
      if (pkMatch) {
        const firstCol = pkMatch[1].split(',')[0].trim();
        if (/\bDESC\b/i.test(firstCol) || /\bCOLLATE\b/i.test(firstCol))
          return null;
        const m = firstCol.match(
          /^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\s+ASC)?$/i,
        );
        return m ? unquoteIdent(m[1]) : null;
      }
    }

    for (const part of parts) {
      if (/\bPRIMARY\s+KEY\b/i.test(part)) {
        if (/\bDESC\b/i.test(part) || /\bCOLLATE\b/i.test(part)) return null;
        const m = part.match(/^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)/);
        return m ? unquoteIdent(m[1]) : null;
      }
    }
  }

  return null;
}

export function parseIndexSql(sql: string): {
  unique: boolean;
  name: string;
  table: string;
  columns: string[];
} {
  const unique = /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(sql);
  const m = sql.match(
    /\bINDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s+ON\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*\(([^)]+)\)/i,
  );
  if (!m) return { unique, name: '', table: '', columns: [] };
  const cols = m[3]
    .split(',')
    .map((part) => unquoteIdent(part.trim().split(/\s+/)[0]))
    .filter(Boolean);
  return {
    unique,
    name: unquoteIdent(m[1]),
    table: unquoteIdent(m[2]),
    columns: cols,
  };
}

function stripSqlCommentsOutsideQuotes(sql: string): string {
  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Single-quoted string literal
    if (ch === "'") {
      out += ch;
      i++;
      while (i < len) {
        out += sql[i];
        if (sql[i] === "'") {
          if (i + 1 < len && sql[i + 1] === "'") {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      out += ch;
      i++;
      while (i < len) {
        out += sql[i];
        if (sql[i] === '"') {
          if (i + 1 < len && sql[i + 1] === '"') {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Backtick-quoted identifier
    if (ch === '`') {
      out += ch;
      i++;
      while (i < len) {
        out += sql[i];
        if (sql[i] === '`') {
          if (i + 1 < len && sql[i + 1] === '`') {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Bracket-quoted identifier
    if (ch === '[') {
      out += ch;
      i++;
      while (i < len) {
        out += sql[i];
        if (sql[i] === ']') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Line comment --
    if (ch === '-' && next === '-') {
      out += ' ';
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      while (i < len && !(sql[i] === '*' && i + 1 < len && sql[i + 1] === '/'))
        i++;
      if (i < len) i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

export function parseIndexDetails(sql: string | null): {
  unique: boolean;
  columns: {
    name: string;
    order?: 'ASC' | 'DESC';
    collation?: string;
    isExpression?: boolean;
  }[];
  partialWhere?: string;
} {
  if (!sql) return { unique: false, columns: [] };

  const cleaned = stripSqlCommentsOutsideQuotes(sql).trim().replace(/;+$/, '');

  const unique = /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(cleaned);

  const headerMatch =
    /\bINDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[^\s(.]+)\.)?(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[^\s(]+)\s+ON\s+(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[^\s(]+)\s*\(/i.exec(
      cleaned,
    );
  if (!headerMatch) return { unique, columns: [] };

  const openIdx = headerMatch.index + headerMatch[0].length - 1;
  const closeIdx = findMatchingParen(cleaned, openIdx);
  if (closeIdx === -1 || closeIdx <= openIdx) return { unique, columns: [] };

  const colListStr = cleaned.slice(openIdx + 1, closeIdx);
  const afterCols = cleaned.slice(closeIdx + 1).trim();
  const whereMatch = /^WHERE\s+([\s\S]+)$/i.exec(afterCols);
  const partialWhere = whereMatch ? whereMatch[1].trim() : undefined;

  const rawParts = splitTopLevelCommas(colListStr);
  const columns = rawParts
    .map((raw) => {
      let part = raw.trim();
      if (!part) return null;

      let order: 'ASC' | 'DESC' | undefined;
      const orderMatch = /\s+(ASC|DESC)\s*$/i.exec(part);
      if (orderMatch) {
        order = orderMatch[1].toUpperCase() as 'ASC' | 'DESC';
        part = part.slice(0, orderMatch.index).trim();
      }

      let collation: string | undefined;
      const collateMatch =
        /\s+COLLATE\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z0-9_]+)\s*$/i.exec(
          part,
        );
      if (collateMatch) {
        collation = unquoteIdent(collateMatch[1]).toUpperCase();
        part = part.slice(0, collateMatch.index).trim();
      }

      const isSimpleIdent =
        /^(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*)$/.test(
          part,
        );
      const name = isSimpleIdent ? unquoteIdent(part) : part;

      return {
        name,
        order,
        collation,
        isExpression: !isSimpleIdent,
      };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null);

  return { unique, columns, partialWhere };
}
