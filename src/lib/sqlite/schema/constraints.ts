import type { ColumnInfo } from '../core/types';
import {
  findMatchingParen,
  splitTopLevelCommas,
  unquoteIdent,
} from './sqlFormat';

export type ForeignKeyAction =
  | 'NO ACTION'
  | 'RESTRICT'
  | 'SET NULL'
  | 'SET DEFAULT'
  | 'CASCADE';

export interface ForeignKeyConstraint {
  columns: string[];
  refTable: string;
  refColumns?: string[];
  onDelete: ForeignKeyAction;
  onUpdate: ForeignKeyAction;
}

export interface TableConstraints {
  primaryKey: string[];
  uniqueGroups: string[][];
  checks: string[];
  foreignKeys: ForeignKeyConstraint[];
}

function parseFkActions(clause: string): {
  onDelete: ForeignKeyAction;
  onUpdate: ForeignKeyAction;
} {
  const parseAct = (raw: string | undefined): ForeignKeyAction => {
    if (!raw) return 'NO ACTION';
    const u = raw.replace(/\s+/g, ' ').trim().toUpperCase();
    if (
      u === 'CASCADE' ||
      u === 'RESTRICT' ||
      u === 'SET NULL' ||
      u === 'SET DEFAULT' ||
      u === 'NO ACTION'
    ) {
      return u;
    }
    return 'NO ACTION';
  };
  const delMatch = clause.match(
    /\bON\s+DELETE\s+(SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION|RESTRICT|CASCADE)\b/i,
  );
  const updMatch = clause.match(
    /\bON\s+UPDATE\s+(SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION|RESTRICT|CASCADE)\b/i,
  );
  return {
    onDelete: parseAct(delMatch?.[1]),
    onUpdate: parseAct(updMatch?.[1]),
  };
}

export function parseTableConstraints(
  createSql: string | null,
): TableConstraints {
  const result: TableConstraints = {
    primaryKey: [],
    uniqueGroups: [],
    checks: [],
    foreignKeys: [],
  };
  if (!createSql) return result;

  const cleaned = createSql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const openIdx = cleaned.indexOf('(');
  const closeIdx = cleaned.lastIndexOf(')');
  if (openIdx === -1 || closeIdx === -1 || closeIdx <= openIdx) return result;

  const body = cleaned.slice(openIdx + 1, closeIdx);
  const parts = splitTopLevelCommas(body);

  const parseColList = (raw: string): string[] =>
    raw
      .split(',')
      .map((t) => unquoteIdent(t.trim().split(/\s+/)[0]))
      .filter(Boolean);

  for (const rawPart of parts) {
    let part = rawPart.trim();
    const upper = part.toUpperCase();
    const isTableConstraint =
      upper.startsWith('PRIMARY KEY') ||
      upper.startsWith('CONSTRAINT') ||
      upper.startsWith('FOREIGN KEY') ||
      upper.startsWith('UNIQUE') ||
      upper.startsWith('CHECK');

    if (isTableConstraint) {
      part = part
        .replace(
          /^CONSTRAINT\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s+/i,
          '',
        )
        .trim();
      const u = part.toUpperCase();
      if (u.startsWith('PRIMARY KEY')) {
        const m = part.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
        if (m) result.primaryKey = parseColList(m[1]);
      } else if (u.startsWith('UNIQUE')) {
        const m = part.match(/UNIQUE\s*\(([^)]+)\)/i);
        if (m) result.uniqueGroups.push(parseColList(m[1]));
      } else if (u.startsWith('CHECK')) {
        const pStart = part.indexOf('(');
        if (pStart !== -1) {
          const pEnd = findMatchingParen(part, pStart);
          if (pEnd !== -1)
            result.checks.push(part.slice(pStart + 1, pEnd).trim());
        }
      } else if (u.startsWith('FOREIGN KEY')) {
        const m = part.match(
          /FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)(?:\s*\(([^)]+)\))?([\s\S]*)/i,
        );
        if (m) {
          const { onDelete, onUpdate } = parseFkActions(m[4] ?? '');
          result.foreignKeys.push({
            columns: parseColList(m[1]),
            refTable: unquoteIdent(m[2]),
            refColumns: m[3] ? parseColList(m[3]) : undefined,
            onDelete,
            onUpdate,
          });
        }
      }
      continue;
    }

    // Column-level constraints
    const nameMatch = part.match(
      /^("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*([\s\S]*)$/,
    );
    if (!nameMatch) continue;
    const colName = unquoteIdent(nameMatch[1]);
    const rest = (nameMatch[2] ?? '').trim();

    if (/\bPRIMARY\s+KEY\b/i.test(rest) && result.primaryKey.length === 0) {
      result.primaryKey = [colName];
    }
    if (/\bUNIQUE\b/i.test(rest)) {
      result.uniqueGroups.push([colName]);
    }
    const checkRegex = /\bCHECK\s*\(/gi;
    let cm = checkRegex.exec(rest);
    while (cm !== null) {
      const pStart = cm.index + cm[0].length - 1;
      const pEnd = findMatchingParen(rest, pStart);
      if (pEnd !== -1) {
        result.checks.push(rest.slice(pStart + 1, pEnd).trim());
      }
      cm = checkRegex.exec(rest);
    }
    const refMatch = rest.match(
      /\bREFERENCES\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)(?:\s*\(([^)]+)\))?([\s\S]*)/i,
    );
    if (refMatch) {
      const { onDelete, onUpdate } = parseFkActions(refMatch[3] ?? '');
      result.foreignKeys.push({
        columns: [colName],
        refTable: unquoteIdent(refMatch[1]),
        refColumns: refMatch[2] ? parseColList(refMatch[2]) : undefined,
        onDelete,
        onUpdate,
      });
    }
  }

  return result;
}

/**
 * Checks if a column is a SQLite ROWID alias (single INTEGER PRIMARY KEY).
 */
export function getRowidAliasIndex(columns: ColumnInfo[]): number {
  const pkCols = columns.filter((c) => c.pk);
  if (pkCols.length !== 1) return -1;
  const pk = pkCols[0];
  if (pk.type.toUpperCase() === 'INTEGER') {
    return pk.cid;
  }
  return -1;
}
