/**
 * Splits a multi-statement SQL string into individual statements while respecting
 * quoted strings/identifiers, comments, and CREATE TRIGGER ... BEGIN ... END blocks.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  let triggerDepth = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      continue;
    }

    // Quoted literal or identifier ('...', "...", `...`)
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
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

    // Bracket identifier ([...])
    if (ch === '[') {
      i++;
      while (i < len && sql[i] !== ']') i++;
      if (i < len) i++;
      continue;
    }

    // Track BEGIN ... END inside triggers so internal semicolons don't split the trigger
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const wordStart = i;
      i++;
      while (
        i < len &&
        ((sql[i] >= 'A' && sql[i] <= 'Z') ||
          (sql[i] >= 'a' && sql[i] <= 'z') ||
          (sql[i] >= '0' && sql[i] <= '9') ||
          sql[i] === '_')
      ) {
        i++;
      }
      const word = sql.slice(wordStart, i).toUpperCase();
      if (word === 'BEGIN') {
        const prefix = sql.slice(start, wordStart).toUpperCase();
        if (/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/.test(prefix)) {
          triggerDepth++;
        }
      } else if (word === 'END' && triggerDepth > 0) {
        triggerDepth--;
      }
      continue;
    }

    if (ch === ';' && triggerDepth === 0) {
      const part = sql.slice(start, i).trim();
      if (part.length > 0) statements.push(part);
      start = i + 1;
    }

    i++;
  }

  const tail = sql.slice(start).trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}
