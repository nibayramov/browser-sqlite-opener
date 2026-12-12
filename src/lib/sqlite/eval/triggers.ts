import type { CellValue, ColumnInfo } from '../core/types';
import { sqlLiteralFromParam } from '../sql/params';

export function substituteTriggerRefs(
  sql: string,
  cols: ColumnInfo[],
  oldRow: CellValue[] | null,
  newRow: CellValue[] | null,
): string {
  const colMap = new Map<string, number>();
  cols.forEach((c, i) => {
    colMap.set(c.name.toLowerCase(), i);
  });
  let out = '';
  let i = 0;
  const len = sql.length;
  let inSingle = false;
  let inDouble = false;
  while (i < len) {
    const ch = sql[i];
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
    if (!inSingle && !inDouble && /[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < len && /[A-Za-z0-9_]/.test(sql[j])) j++;
      const word = sql.slice(i, j);
      const upper = word.toUpperCase();
      if ((upper === 'NEW' || upper === 'OLD') && sql[j] === '.') {
        let k = j + 1;
        let colName = '';
        if (sql[k] === '"') {
          k++;
          const start = k;
          while (k < len && sql[k] !== '"') k++;
          colName = sql.slice(start, k);
          k++;
        } else {
          const start = k;
          while (k < len && /[A-Za-z0-9_]/.test(sql[k])) k++;
          colName = sql.slice(start, k);
        }
        const ci = colMap.get(colName.toLowerCase());
        const srcRow = upper === 'NEW' ? newRow : oldRow;
        if (ci !== undefined && srcRow) {
          out += sqlLiteralFromParam(srcRow[ci]);
          i = k;
          continue;
        }
      }
      out += word;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
