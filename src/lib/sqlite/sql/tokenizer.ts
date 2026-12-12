export type TokenType =
  | 'word'
  | 'string'
  | 'blob'
  | 'number'
  | 'ident'
  | 'op'
  | 'punct'
  | 'eof';

export interface Token {
  type: TokenType;
  value: string;
  upper: string;
}

const TOK_COMMA: Token = { type: 'punct', value: ',', upper: ',' };
const TOK_LPAREN: Token = { type: 'punct', value: '(', upper: '(' };
const TOK_RPAREN: Token = { type: 'punct', value: ')', upper: ')' };
const TOK_SEMI: Token = { type: 'punct', value: ';', upper: ';' };
const TOK_DOT: Token = { type: 'punct', value: '.', upper: '.' };
const TOK_EOF: Token = { type: 'eof', value: '', upper: '' };

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const c = sql.charCodeAt(i);

    // Whitespace: space (32), tab (9), LF (10), CR (13), FF (12), VT (11)
    if (
      c <= 32 &&
      (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11)
    ) {
      i++;
      continue;
    }

    // Punctuation: ( 40, ) 41, , 44, ; 59
    if (c === 44) {
      tokens.push(TOK_COMMA);
      i++;
      continue;
    }
    if (c === 40) {
      tokens.push(TOK_LPAREN);
      i++;
      continue;
    }
    if (c === 41) {
      tokens.push(TOK_RPAREN);
      i++;
      continue;
    }
    if (c === 59) {
      tokens.push(TOK_SEMI);
      i++;
      continue;
    }

    // Single-quoted string literal (') = 39
    if (c === 39) {
      i++;
      const start = i;
      let hasEsc = false;
      while (i < n) {
        if (sql.charCodeAt(i) === 39) {
          if (i + 1 < n && sql.charCodeAt(i + 1) === 39) {
            hasEsc = true;
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      const raw = sql.slice(start, i);
      const str = hasEsc ? raw.replace(/''/g, "'") : raw;
      if (i < n) i++; // consume closing quote
      tokens.push({ type: 'string', value: str, upper: str });
      continue;
    }

    // Number: 0-9 (48-57) or . (46) followed by 0-9
    if (
      (c >= 48 && c <= 57) ||
      (c === 46 &&
        i + 1 < n &&
        sql.charCodeAt(i + 1) >= 48 &&
        sql.charCodeAt(i + 1) <= 57)
    ) {
      const start = i;
      while (i < n) {
        const dc = sql.charCodeAt(i);
        if ((dc >= 48 && dc <= 57) || dc === 46) i++;
        else break;
      }
      if (i < n) {
        const ec = sql.charCodeAt(i);
        if (ec === 101 || ec === 69) {
          // e or E
          const nc = i + 1 < n ? sql.charCodeAt(i + 1) : 0;
          const ac = i + 2 < n ? sql.charCodeAt(i + 2) : 0;
          if (
            (nc >= 48 && nc <= 57) ||
            ((nc === 43 || nc === 45) && ac >= 48 && ac <= 57)
          ) {
            i++;
            if (nc === 43 || nc === 45) i++;
            while (i < n) {
              const dc = sql.charCodeAt(i);
              if (dc >= 48 && dc <= 57) i++;
              else break;
            }
          }
        }
      }
      const num = sql.slice(start, i);
      tokens.push({ type: 'number', value: num, upper: num });
      continue;
    }

    if (c === 46) {
      tokens.push(TOK_DOT);
      i++;
      continue;
    }

    // Line comment --
    if (c === 45 && i + 1 < n && sql.charCodeAt(i + 1) === 45) {
      i += 2;
      while (i < n && sql.charCodeAt(i) !== 10) i++;
      continue;
    }

    // Block comment /* ... */
    if (c === 47 && i + 1 < n && sql.charCodeAt(i + 1) === 42) {
      i += 2;
      while (
        i < n &&
        !(sql.charCodeAt(i) === 42 && i + 1 < n && sql.charCodeAt(i + 1) === 47)
      )
        i++;
      i += 2;
      continue;
    }

    // Hex BLOB literal: X'...' or x'...'
    if ((c === 88 || c === 120) && i + 1 < n && sql.charCodeAt(i + 1) === 39) {
      i += 2;
      const start = i;
      while (i < n && sql.charCodeAt(i) !== 39) i++;
      if (i >= n || sql.charCodeAt(i) !== 39) {
        throw new Error('Unterminated BLOB literal.');
      }
      const hex = sql.slice(start, i);
      i++;
      if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
        throw new Error(`Invalid hex BLOB literal: X'${hex}'.`);
      }
      tokens.push({ type: 'blob', value: hex, upper: hex.toUpperCase() });
      continue;
    }

    // Word / identifier: A-Z (65-90), a-z (97-122), _ (95)
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      const start = i;
      i++;
      while (i < n) {
        const wc = sql.charCodeAt(i);
        if (
          (wc >= 65 && wc <= 90) ||
          (wc >= 97 && wc <= 122) ||
          (wc >= 48 && wc <= 57) ||
          wc === 95 ||
          wc === 36
        ) {
          i++;
        } else {
          break;
        }
      }
      const word = sql.slice(start, i);
      tokens.push({ type: 'word', value: word, upper: word.toUpperCase() });
      continue;
    }

    // Quoted identifier "...", `...`, [...]
    if (c === 34 || c === 96 || c === 91) {
      const endCode = c === 91 ? 93 : c;
      i++;
      const start = i;
      let hasEsc = false;
      while (i < n) {
        const ic = sql.charCodeAt(i);
        if (
          c === 34 &&
          ic === 34 &&
          i + 1 < n &&
          sql.charCodeAt(i + 1) === 34
        ) {
          hasEsc = true;
          i += 2;
          continue;
        }
        if (ic === endCode) break;
        i++;
      }
      const raw = sql.slice(start, i);
      const ident = hasEsc ? raw.replace(/""/g, '"') : raw;
      if (i < n) i++;
      tokens.push({ type: 'ident', value: ident, upper: ident.toUpperCase() });
      continue;
    }

    // Operators (three-char, two-char, and single-char)
    const c2 = i + 1 < n ? sql.charCodeAt(i + 1) : 0;
    const c3 = i + 2 < n ? sql.charCodeAt(i + 2) : 0;
    if (c === 45 && c2 === 62 && c3 === 62) {
      // ->>
      tokens.push({ type: 'op', value: '->>', upper: '->>' });
      i += 3;
      continue;
    }
    if (
      (c === 45 && c2 === 62) || // ->
      (c === 33 && c2 === 61) || // !=
      (c === 60 && (c2 === 62 || c2 === 61 || c2 === 60)) || // <>, <=, <<
      (c === 62 && (c2 === 61 || c2 === 62)) || // >=, >>
      (c === 124 && c2 === 124) // ||
    ) {
      const two = sql.slice(i, i + 2);
      tokens.push({ type: 'op', value: two, upper: two });
      i += 2;
      continue;
    }

    if (
      c === 61 || // =
      c === 60 || // <
      c === 62 || // >
      c === 43 || // +
      c === 45 || // -
      c === 42 || // *
      c === 47 || // /
      c === 37 || // %
      c === 38 || // &
      c === 124 || // |
      c === 126 // ~
    ) {
      const ch = sql[i];
      tokens.push({ type: 'op', value: ch, upper: ch });
      i++;
      continue;
    }

    // Unicode whitespace fallback
    if (/\s/.test(sql[i])) {
      i++;
      continue;
    }

    throw new Error(`Unexpected character "${sql[i]}" in SQL.`);
  }

  tokens.push(TOK_EOF);
  return tokens;
}

/**
 * Splits a multi-statement SQL string by top-level semicolons (respecting quotes and comments).
 */
export function splitSqlStatements(sql: string): string[] {
  // Fast path: 0 semicolons, or a single trailing semicolon at the very end
  const firstSemi = sql.indexOf(';');
  if (firstSemi === -1) {
    const trimmed = sql.trim();
    return trimmed ? [trimmed] : [];
  }
  if (firstSemi === sql.length - 1 || sql.slice(firstSemi + 1).trim() === '') {
    const trimmed = sql.slice(0, firstSemi).trim();
    return trimmed ? [trimmed] : [];
  }

  const parts: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  const n = sql.length;

  for (let i = 0; i < n; i++) {
    const c = sql.charCodeAt(i);

    if (inLineComment) {
      if (c === 10) inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (c === 42 && i + 1 < n && sql.charCodeAt(i + 1) === 47) {
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (c === 45 && i + 1 < n && sql.charCodeAt(i + 1) === 45) {
        inLineComment = true;
        i++;
        continue;
      }
      if (c === 47 && i + 1 < n && sql.charCodeAt(i + 1) === 42) {
        inBlockComment = true;
        i++;
        continue;
      }
    }
    if (c === 39 && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (c === 34 && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (c === 59 && !inSingle && !inDouble) {
      const trimmedCur = sql.slice(start, i).trim();
      if (/^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(trimmedCur)) {
        const cleanedNoStrings = trimmedCur
          .replace(/'(?:''|[^'])*'/g, "''")
          .replace(/"(?:""|[^"])*"/g, '""');
        const hasBegin = /\bBEGIN\b/i.test(cleanedNoStrings);
        const endsWithEnd = /\bEND\s*$/i.test(cleanedNoStrings);
        if (hasBegin && !endsWithEnd) {
          continue;
        }
      }
      if (trimmedCur) parts.push(trimmedCur);
      start = i + 1;
    }
  }

  if (start < n) {
    const tail = sql.slice(start).trim();
    if (tail) parts.push(tail);
  }
  return parts;
}
