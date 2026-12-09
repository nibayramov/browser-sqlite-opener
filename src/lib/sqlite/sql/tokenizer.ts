export type TokenType = 'word' | 'string' | 'blob' | 'number' | 'ident' | 'op' | 'punct' | 'eof';

export interface Token {
  type: TokenType;
  value: string;
  upper: string;
}

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment --
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Hex BLOB literal: X'...' or x'...'
    if ((ch === 'X' || ch === 'x') && sql[i + 1] === "'") {
      i += 2;
      let hex = '';
      while (i < n && sql[i] !== "'") {
        hex += sql[i++];
      }
      if (sql[i] !== "'") {
        throw new Error('Unterminated BLOB literal.');
      }
      i++;
      if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
        throw new Error(`Invalid hex BLOB literal: X'${hex}'.`);
      }
      tokens.push({ type: 'blob', value: hex, upper: hex.toUpperCase() });
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      i++;
      let str = '';
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          str += "'";
          i += 2;
        } else if (sql[i] === "'") {
          i++;
          break;
        } else {
          str += sql[i++];
        }
      }
      tokens.push({ type: 'string', value: str, upper: str.toUpperCase() });
      continue;
    }

    // Quoted identifier "...", `...`, [...]
    if (ch === '"' || ch === '`' || ch === '[') {
      const endCh = ch === '[' ? ']' : ch;
      i++;
      let ident = '';
      while (i < n) {
        if (ch === '"' && sql[i] === '"' && sql[i + 1] === '"') {
          ident += '"';
          i += 2;
        } else if (sql[i] === endCh) {
          i++;
          break;
        } else {
          ident += sql[i++];
        }
      }
      tokens.push({ type: 'ident', value: ident, upper: ident.toUpperCase() });
      continue;
    }

    // Number (including scientific notation like 1e3, 2.5e-2, 1E+5)
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      let num = '';
      while (i < n && /[0-9.]/.test(sql[i])) {
        num += sql[i++];
      }
      if (i < n && (sql[i] === 'e' || sql[i] === 'E')) {
        const nextCh = sql[i + 1] ?? '';
        const afterSign = sql[i + 2] ?? '';
        if (/[0-9]/.test(nextCh) || ((nextCh === '+' || nextCh === '-') && /[0-9]/.test(afterSign))) {
          num += sql[i++];
          if (sql[i] === '+' || sql[i] === '-') {
            num += sql[i++];
          }
          while (i < n && /[0-9]/.test(sql[i])) {
            num += sql[i++];
          }
        }
      }
      tokens.push({ type: 'number', value: num, upper: num });
      continue;
    }

    // Two-character operators
    const two = sql.slice(i, i + 2);
    if (['!=', '<>', '<=', '>=', '||', '<<', '>>'].includes(two)) {
      tokens.push({ type: 'op', value: two, upper: two });
      i += 2;
      continue;
    }

    // Single-character operators
    if ('=<>+-*/%&|~'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, upper: ch });
      i++;
      continue;
    }

    // Punctuation
    if ('(),.;'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch, upper: ch });
      i++;
      continue;
    }

    // Word / identifier
    if (/[A-Za-z_]/.test(ch)) {
      let word = '';
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) {
        word += sql[i++];
      }
      tokens.push({ type: 'word', value: word, upper: word.toUpperCase() });
      continue;
    }

    throw new Error(`Unexpected character "${ch}" in SQL.`);
  }

  tokens.push({ type: 'eof', value: '', upper: '' });
  return tokens;
}

/**
 * Splits a multi-statement SQL string by top-level semicolons (respecting quotes and comments).
 */
export function splitSqlStatements(sql: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      current += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === '*' && next === '/') {
        current += next;
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      inLineComment = true;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      inBlockComment = true;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === ';' && !inSingle && !inDouble) {
      // Do not split on semicolons inside CREATE TRIGGER ... BEGIN ... END
      const trimmedCur = current.trim();
      if (/^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(trimmedCur)) {
        const cleanedNoStrings = trimmedCur.replace(/'(?:''|[^'])*'/g, "''").replace(/"(?:""|[^"])*"/g, '""');
        const hasBegin = /\bBEGIN\b/i.test(cleanedNoStrings);
        const endsWithEnd = /\bEND\s*$/i.test(cleanedNoStrings);
        if (hasBegin && !endsWithEnd) {
          current += ch;
          continue;
        }
      }
      if (trimmedCur) parts.push(trimmedCur);
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim()) parts.push(current.trim());
  return parts;
}
