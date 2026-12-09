import type { CellValue, CollationName, ColumnInfo, NewColumnDraft, QueryResult, SchemaItem } from '../../types/sqlite';
import {
  countTableBTreeRows,
  findIndexKeyExtreme,
  findRowByRowid,
  findRowidsByIndexKey,
  findRowidsByIndexRange,
  findRowsByRowidRange,
  findTableRowidExtreme,
  getRowidAliasIndex,
  parseCreateTableColumns,
  parseIndexLeadingColumn,
  parseSqliteHeader,
  parseTableConstraints,
  readIndexBTreeSlice,
  readSqliteMaster,
  readTableBTreeSlice,
  readTableBTreeSliceReverse,
  readTableRowsDirect,
  readTableRowsFiltered,
  scanTableRowsDirect,
  scanTableRowsPaginatedJoin,
  searchTableRowsPageDirect,
  sortTableRowsPageDirect,
  type MasterRow,
  type SqliteHeader,
  type TableConstraints,
} from './sqliteParser';
import { serializeSqliteDatabase, type SerializableTable } from './sqliteWriter';

export interface TableData {
  columns: string[];
  rows: CellValue[][];
}

// ============================================================================
// Tokenizer
// ============================================================================

type TokenType = 'word' | 'string' | 'blob' | 'number' | 'ident' | 'op' | 'punct' | 'eof';

interface Token {
  type: TokenType;
  value: string;
  upper: string;
}

function tokenize(sql: string): Token[] {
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
function splitSqlStatements(sql: string): string[] {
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

// ============================================================================
// AST Definitions
// ============================================================================

type Expr =
  | { kind: 'literal'; value: CellValue }
  | { kind: 'column'; table?: string; name: string }
  | { kind: 'star'; table?: string }
  | { kind: 'unary'; op: string; expr: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr; escape?: Expr }
  | { kind: 'between'; expr: Expr; low: Expr; high: Expr; negated: boolean }
  | { kind: 'isNull'; expr: Expr; negated: boolean }
  | { kind: 'inList'; expr: Expr; list: Expr[]; negated: boolean }
  | { kind: 'inSubquery'; expr: Expr; query: SelectStatement; negated: boolean }
  | { kind: 'subquery'; query: SelectStatement }
  | { kind: 'exists'; query: SelectStatement }
  | { kind: 'func'; name: string; args: Expr[]; distinct?: boolean; filter?: Expr; over?: WindowSpec }
  | { kind: 'cast'; expr: Expr; targetType: string }
  | { kind: 'case'; baseExpr?: Expr; whens: { cond: Expr; then: Expr }[]; elseExpr?: Expr }
  | { kind: 'rowValue'; items: Expr[] }
  | { kind: 'collate'; expr: Expr; collation: CollationName };

type WindowFrameBound =
  | { type: 'UNBOUNDED_PRECEDING' }
  | { type: 'UNBOUNDED_FOLLOWING' }
  | { type: 'CURRENT_ROW' }
  | { type: 'PRECEDING'; offset: number }
  | { type: 'FOLLOWING'; offset: number };

interface WindowSpec {
  refName?: string;
  partitionBy: Expr[];
  orderBy: OrderByItem[];
  frame?: {
    mode: 'ROWS' | 'RANGE';
    start: WindowFrameBound;
    end: WindowFrameBound;
  };
}

interface CteDef {
  name: string;
  columns?: string[];
  query: SelectStatement;
}

type CompoundOp = 'UNION' | 'UNION ALL' | 'INTERSECT' | 'EXCEPT';

interface SelectItem {
  expr: Expr;
  alias?: string;
}

interface TableRef {
  name: string;
  alias?: string;
  subquery?: SelectStatement;
  columnAliases?: string[];
}

interface JoinClause {
  type: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS';
  table: TableRef;
  on?: Expr;
  using?: string[];
  natural?: boolean;
}

interface OrderByItem {
  expr: Expr;
  direction: 'ASC' | 'DESC';
  nocase?: boolean;
  collation?: CollationName;
}

interface SelectStatement {
  kind: 'select';
  distinct: boolean;
  items: SelectItem[];
  from?: TableRef;
  joins: JoinClause[];
  where?: Expr;
  groupBy: Expr[];
  having?: Expr;
  windows?: Map<string, WindowSpec>;
  unions?: { all: boolean; query: SelectStatement }[];
  compounds?: { op: CompoundOp; query: SelectStatement }[];
  ctes?: { recursive: boolean; defs: CteDef[] };
  valuesRows?: Expr[][];
  orderBy: OrderByItem[];
  limit?: number;
  offset?: number;
}

type ConflictAction = 'ABORT' | 'IGNORE' | 'REPLACE' | 'FAIL' | 'ROLLBACK';

interface PragmaStatement {
  kind: 'pragma';
  name: string;
  arg?: string;
  value?: string;
}

interface InsertStatement {
  kind: 'insert';
  table: string;
  columns?: string[];
  rows: Expr[][];
  select?: SelectStatement;
  defaultValues?: boolean;
  orAction?: ConflictAction;
  onConflict?: {
    targetCols?: string[];
    action: 'NOTHING' | 'UPDATE';
    assignments?: { column: string; value: Expr }[];
    where?: Expr;
  };
  returning?: SelectItem[];
}

interface UpdateStatement {
  kind: 'update';
  table: string;
  alias?: string;
  orAction?: ConflictAction;
  assignments: { column: string; value: Expr }[];
  from?: TableRef;
  joins?: JoinClause[];
  where?: Expr;
  orderBy?: OrderByItem[];
  limit?: number;
  offset?: number;
  returning?: SelectItem[];
}

interface DeleteStatement {
  kind: 'delete';
  table: string;
  alias?: string;
  where?: Expr;
  orderBy?: OrderByItem[];
  limit?: number;
  offset?: number;
  returning?: SelectItem[];
}

type TransactionStatement =
  | { kind: 'begin' }
  | { kind: 'commit' }
  | { kind: 'rollback'; savepoint?: string }
  | { kind: 'savepoint'; name: string }
  | { kind: 'release'; name: string };

interface CreateTableStatement {
  kind: 'createTable';
  ifNotExists: boolean;
  table: string;
  rawSql: string;
}

interface DropTableStatement {
  kind: 'dropTable';
  ifExists: boolean;
  table: string;
}

interface CreateViewStatement {
  kind: 'createView';
  ifNotExists: boolean;
  view: string;
  selectSql: string;
  rawSql: string;
}

interface DropViewStatement {
  kind: 'dropView';
  ifExists: boolean;
  view: string;
}

interface AlterAddColumnStatement {
  kind: 'alterAddColumn';
  table: string;
  columnDefSql: string;
}

interface AlterRenameTableStatement {
  kind: 'alterRenameTable';
  table: string;
  newName: string;
}

interface AlterRenameColumnStatement {
  kind: 'alterRenameColumn';
  table: string;
  oldCol: string;
  newCol: string;
}

interface AlterDropColumnStatement {
  kind: 'alterDropColumn';
  table: string;
  column: string;
}

interface CreateIndexStatement {
  kind: 'createIndex';
  unique: boolean;
  ifNotExists: boolean;
  name: string;
  table: string;
  columns: string[];
  rawSql: string;
}

interface DropIndexStatement {
  kind: 'dropIndex';
  ifExists: boolean;
  name: string;
}

interface CreateTriggerStatement {
  kind: 'createTrigger';
  ifNotExists: boolean;
  name: string;
  table: string;
  rawSql: string;
}

interface DropTriggerStatement {
  kind: 'dropTrigger';
  ifExists: boolean;
  name: string;
}

interface VacuumStatement {
  kind: 'vacuum';
}

interface ReindexStatement {
  kind: 'reindex';
}

interface AnalyzeStatement {
  kind: 'analyze';
}

type Statement =
  | SelectStatement
  | PragmaStatement
  | InsertStatement
  | UpdateStatement
  | DeleteStatement
  | TransactionStatement
  | CreateTableStatement
  | DropTableStatement
  | CreateViewStatement
  | DropViewStatement
  | AlterAddColumnStatement
  | AlterRenameTableStatement
  | AlterRenameColumnStatement
  | AlterDropColumnStatement
  | CreateIndexStatement
  | DropIndexStatement
  | CreateTriggerStatement
  | DropTriggerStatement
  | VacuumStatement
  | ReindexStatement
  | AnalyzeStatement;

// ============================================================================
// Recursive-Descent SQL Parser
// ============================================================================

class SqlParser {
  private pos = 0;
  private tokens: Token[];
  private rawSql: string;

  constructor(tokens: Token[], rawSql: string) {
    this.tokens = tokens;
    this.rawSql = rawSql;
  }

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1];
  }

  private next(): Token {
    return this.tokens[this.pos++] ?? this.tokens[this.tokens.length - 1];
  }

  private matchWord(word: string): boolean {
    const t = this.peek();
    if (t.type === 'word' && t.upper === word) {
      this.pos++;
      return true;
    }
    return false;
  }

  private matchPunct(p: string): boolean {
    const t = this.peek();
    if (t.type === 'punct' && t.value === p) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expectPunct(p: string): void {
    if (!this.matchPunct(p)) {
      throw new Error(`Expected "${p}" near "${this.peek().value || 'EOF'}".`);
    }
  }

  private expectWord(w: string): void {
    if (!this.matchWord(w)) {
      throw new Error(`Expected "${w}" near "${this.peek().value || 'EOF'}".`);
    }
  }

  private expectIdent(): string {
    const t = this.next();
    if (t.type === 'ident' || t.type === 'word' || t.type === 'string') {
      return t.value;
    }
    throw new Error(`Expected identifier near "${t.value || 'EOF'}".`);
  }

  parseSingle(): Statement | null {
    if (this.peek().type === 'eof') return null;

    const t = this.peek();
    if (t.type === 'word') {
      switch (t.upper) {
        case 'SELECT':
        case 'VALUES':
          return this.parseSelect();
        case 'WITH':
          return this.parseWithSelect();
        case 'PRAGMA':
          return this.parsePragma();
        case 'INSERT':
          return this.parseInsert(false);
        case 'REPLACE':
          return this.parseInsert(true);
        case 'UPDATE':
          return this.parseUpdate();
        case 'DELETE':
          return this.parseDelete();
        case 'CREATE':
          return this.parseCreate();
        case 'DROP':
          return this.parseDrop();
        case 'ALTER':
          return this.parseAlter();
        case 'BEGIN':
          return this.parseBegin();
        case 'COMMIT':
        case 'END':
          return this.parseCommit();
        case 'ROLLBACK':
          return this.parseRollback();
        case 'SAVEPOINT':
          return this.parseSavepoint();
        case 'RELEASE':
          return this.parseRelease();
        case 'VACUUM':
          this.next();
          return { kind: 'vacuum' };
        case 'REINDEX':
          this.next();
          return { kind: 'reindex' };
        case 'ANALYZE':
          this.next();
          return { kind: 'analyze' };
      }
    }
    throw new Error(`Unsupported SQL statement starting with "${t.value}".`);
  }

  private parseBegin(): TransactionStatement {
    this.next(); // BEGIN
    if (this.matchWord('DEFERRED') || this.matchWord('IMMEDIATE') || this.matchWord('EXCLUSIVE')) {
      // optional mode
    }
    this.matchWord('TRANSACTION');
    return { kind: 'begin' };
  }

  private parseCommit(): TransactionStatement {
    this.next(); // COMMIT / END
    this.matchWord('TRANSACTION');
    return { kind: 'commit' };
  }

  private parseRollback(): TransactionStatement {
    this.next(); // ROLLBACK
    this.matchWord('TRANSACTION');
    if (this.matchWord('TO')) {
      this.matchWord('SAVEPOINT');
      const savepoint = this.expectIdent();
      return { kind: 'rollback', savepoint };
    }
    return { kind: 'rollback' };
  }

  private parseSavepoint(): TransactionStatement {
    this.next(); // SAVEPOINT
    const name = this.expectIdent();
    return { kind: 'savepoint', name };
  }

  private parseRelease(): TransactionStatement {
    this.next(); // RELEASE
    this.matchWord('SAVEPOINT');
    const name = this.expectIdent();
    return { kind: 'release', name };
  }

  private parseReturning(): SelectItem[] | undefined {
    if (!this.matchWord('RETURNING')) return undefined;
    const items: SelectItem[] = [];
    do {
      const expr = this.parseExpr();
      let alias: string | undefined;
      if (this.matchWord('AS')) {
        alias = this.expectIdent();
      } else if (
        (this.peek().type === 'word' || this.peek().type === 'ident') &&
        !this.isClauseKeyword(this.peek())
      ) {
        alias = this.expectIdent();
      }
      items.push({ expr, alias });
    } while (this.matchPunct(','));
    return items;
  }

  private parseOptionalOrAction(): ConflictAction | undefined {
    if (!this.matchWord('OR')) return undefined;
    const tok = this.next();
    const u = tok.upper;
    if (u === 'ABORT' || u === 'IGNORE' || u === 'REPLACE' || u === 'FAIL' || u === 'ROLLBACK') {
      return u;
    }
    throw new Error(`Expected conflict action after OR, got "${tok.value}".`);
  }

  private parsePragma(): PragmaStatement {
    this.next();
    const name = this.expectIdent().toLowerCase();
    let arg: string | undefined;
    let value: string | undefined;
    if (this.matchPunct('(')) {
      if (this.peek().value !== ')') {
        const tok = this.next();
        arg = tok.value;
      }
      this.expectPunct(')');
    } else if (this.peek().type === 'op' && this.peek().value === '=') {
      this.next();
      const tok = this.next();
      value = tok.value;
    }
    return { kind: 'pragma', name, arg, value };
  }

  private parseInsert(isReplace: boolean): InsertStatement {
    this.next(); // INSERT or REPLACE
    let orAction: ConflictAction | undefined = isReplace ? 'REPLACE' : undefined;
    if (!isReplace) {
      orAction = this.parseOptionalOrAction();
    }
    this.expectWord('INTO');
    const table = this.expectIdent();

    let columns: string[] | undefined;
    if (this.matchPunct('(')) {
      columns = [];
      do {
        columns.push(this.expectIdent());
      } while (this.matchPunct(','));
      this.expectPunct(')');
    }

    const rows: Expr[][] = [];
    let select: SelectStatement | undefined;
    let defaultValues = false;

    if (this.matchWord('DEFAULT')) {
      this.expectWord('VALUES');
      defaultValues = true;
    } else if (
      this.peek().type === 'word' &&
      (this.peek().upper === 'SELECT' || this.peek().upper === 'WITH')
    ) {
      select = this.parseWithOrSelect();
    } else {
      this.expectWord('VALUES');
      do {
        this.expectPunct('(');
        const rowExprs: Expr[] = [];
        if (this.peek().value !== ')') {
          do {
            rowExprs.push(this.parseExpr());
          } while (this.matchPunct(','));
        }
        this.expectPunct(')');
        rows.push(rowExprs);
      } while (this.matchPunct(','));
    }

    let onConflict: InsertStatement['onConflict'];
    if (this.matchWord('ON')) {
      this.expectWord('CONFLICT');
      let targetCols: string[] | undefined;
      if (this.matchPunct('(')) {
        targetCols = [];
        do {
          targetCols.push(this.expectIdent());
          // optional COLLATE / ASC / DESC
          if (this.matchWord('COLLATE')) this.expectIdent();
          this.matchWord('ASC') || this.matchWord('DESC');
        } while (this.matchPunct(','));
        this.expectPunct(')');
      }
      this.expectWord('DO');
      if (this.matchWord('NOTHING')) {
        onConflict = { targetCols, action: 'NOTHING' };
      } else {
        this.expectWord('UPDATE');
        this.expectWord('SET');
        const assignments: { column: string; value: Expr }[] = [];
        do {
          const column = this.expectIdent();
          const eq = this.next();
          if (eq.type !== 'op' || eq.value !== '=') {
            throw new Error(`Expected "=" after "${column}" in ON CONFLICT DO UPDATE.`);
          }
          const value = this.parseExpr();
          assignments.push({ column, value });
        } while (this.matchPunct(','));
        let where: Expr | undefined;
        if (this.matchWord('WHERE')) {
          where = this.parseExpr();
        }
        onConflict = { targetCols, action: 'UPDATE', assignments, where };
      }
    }

    const returning = this.parseReturning();

    return { kind: 'insert', table, columns, rows, select, defaultValues, orAction, onConflict, returning };
  }

  private parseUpdate(): UpdateStatement {
    this.next(); // UPDATE
    const orAction = this.parseOptionalOrAction();
    const table = this.expectIdent();
    let alias: string | undefined;
    if (this.matchWord('AS')) {
      alias = this.expectIdent();
    } else if (
      (this.peek().type === 'word' || this.peek().type === 'ident') &&
      !this.isClauseKeyword(this.peek())
    ) {
      alias = this.expectIdent();
    }
    this.expectWord('SET');

    const assignments: { column: string; value: Expr }[] = [];
    do {
      const column = this.expectIdent();
      const eq = this.next();
      if (eq.type !== 'op' || eq.value !== '=') {
        throw new Error(`Expected "=" after "${column}" in UPDATE.`);
      }
      const value = this.parseExpr();
      assignments.push({ column, value });
    } while (this.matchPunct(','));

    let from: TableRef | undefined;
    const joins: JoinClause[] = [];
    if (this.matchWord('FROM')) {
      from = this.parseTableRef();
      while (true) {
        if (this.matchPunct(',')) {
          joins.push({ type: 'CROSS', table: this.parseTableRef() });
          continue;
        }
        let joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS' | null = null;
        if (this.matchWord('LEFT')) {
          this.matchWord('OUTER');
          this.expectWord('JOIN');
          joinType = 'LEFT';
        } else if (this.matchWord('RIGHT')) {
          this.matchWord('OUTER');
          this.expectWord('JOIN');
          joinType = 'RIGHT';
        } else if (this.matchWord('FULL')) {
          this.matchWord('OUTER');
          this.expectWord('JOIN');
          joinType = 'FULL';
        } else if (this.matchWord('CROSS')) {
          this.expectWord('JOIN');
          joinType = 'CROSS';
        } else if (this.matchWord('INNER')) {
          this.expectWord('JOIN');
          joinType = 'INNER';
        } else if (this.matchWord('JOIN')) {
          joinType = 'INNER';
        }
        if (!joinType) break;
        const jTable = this.parseTableRef();
        let on: Expr | undefined;
        if (this.matchWord('ON')) on = this.parseExpr();
        joins.push({ type: joinType, table: jTable, on });
      }
    }

    let where: Expr | undefined;
    if (this.matchWord('WHERE')) {
      where = this.parseExpr();
    }

    let orderBy: OrderByItem[] | undefined;
    if (this.matchWord('ORDER')) {
      this.expectWord('BY');
      orderBy = this.parseOrderByList();
    }

    let limit: number | undefined;
    let offset: number | undefined;
    if (this.matchWord('LIMIT')) {
      limit = Number(this.next().value);
      if (this.matchWord('OFFSET')) {
        offset = Number(this.next().value);
      } else if (this.matchPunct(',')) {
        offset = limit;
        limit = Number(this.next().value);
      }
    }

    const returning = this.parseReturning();

    return {
      kind: 'update',
      table,
      alias,
      orAction,
      assignments,
      from,
      joins: joins.length > 0 ? joins : undefined,
      where,
      orderBy,
      limit,
      offset,
      returning,
    };
  }

  private parseDelete(): DeleteStatement {
    this.next(); // DELETE
    this.expectWord('FROM');
    const table = this.expectIdent();
    let alias: string | undefined;
    if (this.matchWord('AS')) {
      alias = this.expectIdent();
    } else if (
      (this.peek().type === 'word' || this.peek().type === 'ident') &&
      !this.isClauseKeyword(this.peek())
    ) {
      alias = this.expectIdent();
    }
    let where: Expr | undefined;
    if (this.matchWord('WHERE')) {
      where = this.parseExpr();
    }
    let orderBy: OrderByItem[] | undefined;
    if (this.matchWord('ORDER')) {
      this.expectWord('BY');
      orderBy = this.parseOrderByList();
    }
    let limit: number | undefined;
    let offset: number | undefined;
    if (this.matchWord('LIMIT')) {
      limit = Number(this.next().value);
      if (this.matchWord('OFFSET')) {
        offset = Number(this.next().value);
      } else if (this.matchPunct(',')) {
        offset = limit;
        limit = Number(this.next().value);
      }
    }
    const returning = this.parseReturning();
    return { kind: 'delete', table, alias, where, orderBy, limit, offset, returning };
  }

  private parseCreate():
    | CreateTableStatement
    | CreateViewStatement
    | CreateIndexStatement
    | CreateTriggerStatement {
    this.next(); // CREATE
    this.matchWord('TEMP') || this.matchWord('TEMPORARY');

    if (this.matchWord('UNIQUE')) {
      this.expectWord('INDEX');
      return this.parseCreateIndex(true);
    }
    if (this.matchWord('INDEX')) {
      return this.parseCreateIndex(false);
    }

    if (this.matchWord('TRIGGER')) {
      let ifNotExists = false;
      if (this.matchWord('IF')) {
        this.expectWord('NOT');
        this.expectWord('EXISTS');
        ifNotExists = true;
      }
      const name = this.expectIdent();
      // Scan ahead to ON <table>
      while (this.peek().type !== 'eof' && !(this.peek().type === 'word' && this.peek().upper === 'ON')) {
        this.next();
      }
      this.expectWord('ON');
      const table = this.expectIdent();
      return {
        kind: 'createTrigger',
        ifNotExists,
        name,
        table,
        rawSql: this.rawSql.replace(/;+\s*$/, ''),
      };
    }

    if (this.matchWord('VIEW')) {
      let ifNotExists = false;
      if (this.matchWord('IF')) {
        this.expectWord('NOT');
        this.expectWord('EXISTS');
        ifNotExists = true;
      }
      const view = this.expectIdent();
      this.expectWord('AS');
      // Validate that the view body is a valid SELECT statement
      if (this.peek().type !== 'word' || (this.peek().upper !== 'SELECT' && this.peek().upper !== 'WITH')) {
        throw new Error('CREATE VIEW requires a SELECT statement after AS.');
      }
      this.parseWithOrSelect();
      const cleaned = this.rawSql.replace(/;+\s*$/, '');
      const asMatch = cleaned.match(/\bAS\s+([\s\S]+)$/i);
      if (!asMatch) {
        throw new Error('Could not extract SELECT query from CREATE VIEW.');
      }
      return {
        kind: 'createView',
        ifNotExists,
        view,
        selectSql: asMatch[1].trim(),
        rawSql: cleaned,
      };
    }

    this.expectWord('TABLE');
    let ifNotExists = false;
    if (this.matchWord('IF')) {
      this.expectWord('NOT');
      this.expectWord('EXISTS');
      ifNotExists = true;
    }
    const table = this.expectIdent();
    return { kind: 'createTable', ifNotExists, table, rawSql: this.rawSql.replace(/;+\s*$/, '') };
  }

  private parseCreateIndex(unique: boolean): CreateIndexStatement {
    let ifNotExists = false;
    if (this.matchWord('IF')) {
      this.expectWord('NOT');
      this.expectWord('EXISTS');
      ifNotExists = true;
    }
    const name = this.expectIdent();
    this.expectWord('ON');
    const table = this.expectIdent();
    this.expectPunct('(');
    const columns: string[] = [];
    do {
      columns.push(this.expectIdent());
      if (this.matchWord('COLLATE')) this.expectIdent();
      this.matchWord('ASC') || this.matchWord('DESC');
    } while (this.matchPunct(','));
    this.expectPunct(')');
    return {
      kind: 'createIndex',
      unique,
      ifNotExists,
      name,
      table,
      columns,
      rawSql: this.rawSql.replace(/;+\s*$/, ''),
    };
  }

  private parseDrop(): DropTableStatement | DropViewStatement | DropIndexStatement | DropTriggerStatement {
    this.next(); // DROP
    if (this.matchWord('INDEX')) {
      let ifExists = false;
      if (this.matchWord('IF')) {
        this.expectWord('EXISTS');
        ifExists = true;
      }
      const name = this.expectIdent();
      return { kind: 'dropIndex', ifExists, name };
    }
    if (this.matchWord('TRIGGER')) {
      let ifExists = false;
      if (this.matchWord('IF')) {
        this.expectWord('EXISTS');
        ifExists = true;
      }
      const name = this.expectIdent();
      return { kind: 'dropTrigger', ifExists, name };
    }
    if (this.matchWord('VIEW')) {
      let ifExists = false;
      if (this.matchWord('IF')) {
        this.expectWord('EXISTS');
        ifExists = true;
      }
      const view = this.expectIdent();
      return { kind: 'dropView', ifExists, view };
    }

    this.expectWord('TABLE');
    let ifExists = false;
    if (this.matchWord('IF')) {
      this.expectWord('EXISTS');
      ifExists = true;
    }
    const table = this.expectIdent();
    return { kind: 'dropTable', ifExists, table };
  }

  private parseAlter():
    | AlterAddColumnStatement
    | AlterRenameTableStatement
    | AlterRenameColumnStatement
    | AlterDropColumnStatement {
    this.next(); // ALTER
    this.expectWord('TABLE');
    const table = this.expectIdent();

    if (this.matchWord('RENAME')) {
      if (this.matchWord('TO')) {
        const newName = this.expectIdent();
        return { kind: 'alterRenameTable', table, newName };
      }
      this.matchWord('COLUMN');
      const oldCol = this.expectIdent();
      this.expectWord('TO');
      const newCol = this.expectIdent();
      return { kind: 'alterRenameColumn', table, oldCol, newCol };
    }

    if (this.matchWord('DROP')) {
      this.matchWord('COLUMN');
      const column = this.expectIdent();
      return { kind: 'alterDropColumn', table, column };
    }

    this.expectWord('ADD');
    this.matchWord('COLUMN');

    const match = this.rawSql.match(/\bADD\s+(?:COLUMN\s+)?([\s\S]+?);?\s*$/i);
    if (!match) {
      throw new Error('Could not parse column definition in ALTER TABLE.');
    }
    return { kind: 'alterAddColumn', table, columnDefSql: match[1].trim() };
  }

  private parseWithSelect(): SelectStatement {
    this.expectWord('WITH');
    const recursive = this.matchWord('RECURSIVE');
    const defs: CteDef[] = [];
    do {
      const name = this.expectIdent();
      let columns: string[] | undefined;
      if (this.matchPunct('(')) {
        columns = [];
        do {
          columns.push(this.expectIdent());
        } while (this.matchPunct(','));
        this.expectPunct(')');
      }
      this.expectWord('AS');
      if (this.matchWord('NOT')) {
        this.expectWord('MATERIALIZED');
      } else {
        this.matchWord('MATERIALIZED');
      }
      this.expectPunct('(');
      const query = this.parseWithOrSelect();
      this.expectPunct(')');
      defs.push({ name, columns, query });
    } while (this.matchPunct(','));

    const stmt = this.parseSelect();
    stmt.ctes = { recursive, defs };
    return stmt;
  }

  private parseWithOrSelect(): SelectStatement {
    if (this.peek().type === 'word' && this.peek().upper === 'WITH') {
      return this.parseWithSelect();
    }
    return this.parseSelect();
  }

  private parseOrderByList(): OrderByItem[] {
    const orderBy: OrderByItem[] = [];
    do {
      let expr = this.parseExpr();
      let collation: CollationName | undefined;
      if (expr.kind === 'collate') {
        collation = expr.collation;
        expr = expr.expr;
      }
      if (this.matchWord('COLLATE')) {
        const c = this.expectIdent().toUpperCase();
        if (c !== 'BINARY' && c !== 'NOCASE' && c !== 'RTRIM') {
          throw new Error(`No such collation sequence: ${c}`);
        }
        collation = c;
      }
      const nocase = collation === 'NOCASE';
      let direction: 'ASC' | 'DESC' = 'ASC';
      if (this.matchWord('DESC')) direction = 'DESC';
      else this.matchWord('ASC');
      orderBy.push({ expr, direction, nocase, collation });
    } while (this.matchPunct(','));
    return orderBy;
  }

  private parseWindowFrameBound(): WindowFrameBound {
    if (this.matchWord('UNBOUNDED')) {
      if (this.matchWord('PRECEDING')) return { type: 'UNBOUNDED_PRECEDING' };
      if (this.matchWord('FOLLOWING')) return { type: 'UNBOUNDED_FOLLOWING' };
      throw new Error('Expected PRECEDING or FOLLOWING after UNBOUNDED.');
    }
    if (this.matchWord('CURRENT')) {
      this.expectWord('ROW');
      return { type: 'CURRENT_ROW' };
    }
    const numTok = this.next();
    if (numTok.type !== 'number') {
      throw new Error(`Expected frame offset number, got "${numTok.value}".`);
    }
    const offset = Number(numTok.value);
    if (this.matchWord('PRECEDING')) return { type: 'PRECEDING', offset };
    if (this.matchWord('FOLLOWING')) return { type: 'FOLLOWING', offset };
    throw new Error('Expected PRECEDING or FOLLOWING after frame offset.');
  }

  private parseWindowSpec(): WindowSpec {
    let refName: string | undefined;
    const partitionBy: Expr[] = [];
    let orderBy: OrderByItem[] = [];
    let frame: WindowSpec['frame'] | undefined;

    const p = this.peek();
    if (
      (p.type === 'word' || p.type === 'ident') &&
      p.upper !== 'PARTITION' &&
      p.upper !== 'ORDER' &&
      p.upper !== 'ROWS' &&
      p.upper !== 'RANGE' &&
      p.upper !== 'GROUPS'
    ) {
      refName = this.expectIdent();
    }

    if (this.matchWord('PARTITION')) {
      this.expectWord('BY');
      do {
        partitionBy.push(this.parseExpr());
      } while (this.matchPunct(','));
    }

    if (this.matchWord('ORDER')) {
      this.expectWord('BY');
      orderBy = this.parseOrderByList();
    }

    if (this.matchWord('ROWS') || this.matchWord('RANGE')) {
      const mode = this.tokens[this.pos - 1].upper as 'ROWS' | 'RANGE';
      if (this.matchWord('BETWEEN')) {
        const start = this.parseWindowFrameBound();
        this.expectWord('AND');
        const end = this.parseWindowFrameBound();
        frame = { mode, start, end };
      } else {
        const start = this.parseWindowFrameBound();
        frame = { mode, start, end: { type: 'CURRENT_ROW' } };
      }
    }

    return { refName, partitionBy, orderBy, frame };
  }

  private parseSelectCore(): SelectStatement {
    if (this.matchWord('VALUES')) {
      const valuesRows: Expr[][] = [];
      do {
        this.expectPunct('(');
        const row: Expr[] = [];
        do {
          row.push(this.parseExpr());
        } while (this.matchPunct(','));
        this.expectPunct(')');
        valuesRows.push(row);
      } while (this.matchPunct(','));
      return {
        kind: 'select',
        distinct: false,
        items: [],
        joins: [],
        groupBy: [],
        valuesRows,
        orderBy: [],
      };
    }

    this.expectWord('SELECT');
    const distinct = this.matchWord('DISTINCT');

    const items: SelectItem[] = [];
    do {
      const expr = this.parseExpr();
      let alias: string | undefined;
      if (this.matchWord('AS')) {
        alias = this.expectIdent();
      } else if (
        (this.peek().type === 'word' || this.peek().type === 'ident') &&
        !this.isClauseKeyword(this.peek())
      ) {
        alias = this.expectIdent();
      }
      items.push({ expr, alias });
    } while (this.matchPunct(','));

    let from: TableRef | undefined;
    const joins: JoinClause[] = [];

    if (this.matchWord('FROM')) {
      from = this.parseTableRef();

      while (true) {
        if (this.matchPunct(',')) {
          const table = this.parseTableRef();
          joins.push({ type: 'CROSS', table });
          continue;
        }

        let natural = false;
        if (this.matchWord('NATURAL')) {
          natural = true;
        }

        let joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS' | null = null;
        if (this.matchWord('LEFT')) {
          this.matchWord('OUTER');
          if (!this.matchWord('JOIN')) throw new Error('Expected JOIN after LEFT.');
          joinType = 'LEFT';
        } else if (this.matchWord('RIGHT')) {
          this.matchWord('OUTER');
          if (!this.matchWord('JOIN')) throw new Error('Expected JOIN after RIGHT.');
          joinType = 'RIGHT';
        } else if (this.matchWord('FULL')) {
          this.matchWord('OUTER');
          if (!this.matchWord('JOIN')) throw new Error('Expected JOIN after FULL.');
          joinType = 'FULL';
        } else if (this.matchWord('CROSS')) {
          if (!this.matchWord('JOIN')) throw new Error('Expected JOIN after CROSS.');
          joinType = 'CROSS';
        } else if (this.matchWord('INNER')) {
          if (!this.matchWord('JOIN')) throw new Error('Expected JOIN after INNER.');
          joinType = 'INNER';
        } else if (this.matchWord('JOIN')) {
          joinType = 'INNER';
        }

        if (!joinType) {
          if (natural) throw new Error('Expected JOIN after NATURAL.');
          break;
        }

        const table = this.parseTableRef();
        let on: Expr | undefined;
        let using: string[] | undefined;
        if (this.matchWord('ON')) {
          on = this.parseExpr();
        } else if (this.matchWord('USING')) {
          this.expectPunct('(');
          using = [];
          do {
            using.push(this.expectIdent());
          } while (this.matchPunct(','));
          this.expectPunct(')');
        }
        joins.push({ type: joinType, table, on, using, natural });
      }
    }

    let where: Expr | undefined;
    if (this.matchWord('WHERE')) {
      where = this.parseExpr();
    }

    const groupBy: Expr[] = [];
    if (this.matchWord('GROUP')) {
      if (!this.matchWord('BY')) throw new Error('Expected BY after GROUP.');
      do {
        groupBy.push(this.parseExpr());
      } while (this.matchPunct(','));
    }

    let having: Expr | undefined;
    if (this.matchWord('HAVING')) {
      having = this.parseExpr();
    }

    let windows: Map<string, WindowSpec> | undefined;
    if (this.matchWord('WINDOW')) {
      windows = new Map();
      do {
        const winName = this.expectIdent().toLowerCase();
        this.expectWord('AS');
        this.expectPunct('(');
        const spec = this.parseWindowSpec();
        this.expectPunct(')');
        windows.set(winName, spec);
      } while (this.matchPunct(','));
    }

    return {
      kind: 'select',
      distinct,
      items,
      from,
      joins,
      where,
      groupBy,
      having,
      windows,
      orderBy: [],
    };
  }

  private parseSelect(): SelectStatement {
    const stmt = this.parseSelectCore();

    const compounds: { op: CompoundOp; query: SelectStatement }[] = [];
    const unions: { all: boolean; query: SelectStatement }[] = [];
    let allUnionOnly = true;
    while (true) {
      let op: CompoundOp | null = null;
      if (this.matchWord('UNION')) {
        const all = this.matchWord('ALL');
        op = all ? 'UNION ALL' : 'UNION';
        const q = this.parseSelectCore();
        compounds.push({ op, query: q });
        unions.push({ all, query: q });
      } else if (this.matchWord('INTERSECT')) {
        allUnionOnly = false;
        compounds.push({ op: 'INTERSECT', query: this.parseSelectCore() });
      } else if (this.matchWord('EXCEPT')) {
        allUnionOnly = false;
        compounds.push({ op: 'EXCEPT', query: this.parseSelectCore() });
      } else {
        break;
      }
    }
    if (compounds.length > 0) {
      stmt.compounds = compounds;
      if (allUnionOnly) stmt.unions = unions;
    }

    if (this.matchWord('ORDER')) {
      if (!this.matchWord('BY')) throw new Error('Expected BY after ORDER.');
      stmt.orderBy = this.parseOrderByList();
    }

    if (this.matchWord('LIMIT')) {
      const limTok = this.next();
      let limit = Number(limTok.value);
      let offset: number | undefined;
      if (this.matchWord('OFFSET')) {
        const offTok = this.next();
        offset = Number(offTok.value);
      } else if (this.matchPunct(',')) {
        offset = limit;
        limit = Number(this.next().value);
      }
      stmt.limit = limit;
      stmt.offset = offset;
    }

    return stmt;
  }

  private parseTableRef(): TableRef {
    if (this.matchPunct('(')) {
      const subquery = this.parseWithOrSelect();
      this.expectPunct(')');
      let alias: string | undefined;
      let columnAliases: string[] | undefined;
      if (this.matchWord('AS')) {
        alias = this.expectIdent();
      } else if (
        (this.peek().type === 'word' || this.peek().type === 'ident') &&
        !this.isClauseKeyword(this.peek())
      ) {
        alias = this.expectIdent();
      }
      if (this.matchPunct('(')) {
        columnAliases = [];
        do {
          columnAliases.push(this.expectIdent());
        } while (this.matchPunct(','));
        this.expectPunct(')');
      }
      const name = alias ?? `__subq_${Math.random().toString(36).slice(2, 7)}`;
      return { name, alias, subquery, columnAliases };
    }

    const name = this.expectIdent();
    let alias: string | undefined;
    if (this.matchWord('AS')) {
      alias = this.expectIdent();
    } else if (
      (this.peek().type === 'word' || this.peek().type === 'ident') &&
      !this.isClauseKeyword(this.peek())
    ) {
      alias = this.expectIdent();
    }
    return { name, alias };
  }

  private isClauseKeyword(t: Token): boolean {
    if (t.type !== 'word') return false;
    return [
      'FROM',
      'WHERE',
      'JOIN',
      'INNER',
      'LEFT',
      'RIGHT',
      'FULL',
      'CROSS',
      'NATURAL',
      'OUTER',
      'ON',
      'USING',
      'GROUP',
      'HAVING',
      'WINDOW',
      'ORDER',
      'LIMIT',
      'OFFSET',
      'UNION',
      'INTERSECT',
      'EXCEPT',
      'VALUES',
      'END',
      'ELSE',
      'WHEN',
      'THEN',
      'COLLATE',
      'RETURNING',
      'SET',
      'CONFLICT',
      'DO',
    ].includes(t.upper);
  }

  private parseExpr(): Expr {
    return this.parseOr();
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.matchWord('OR')) {
      const right = this.parseAnd();
      left = { kind: 'binary', op: 'OR', left, right };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.matchWord('AND')) {
      const right = this.parseNot();
      left = { kind: 'binary', op: 'AND', left, right };
    }
    return left;
  }

  private parseNot(): Expr {
    if (this.matchWord('NOT')) {
      return { kind: 'unary', op: 'NOT', expr: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): Expr {
    let left = this.parseBitwise();

    while (true) {
      if (this.matchWord('IS')) {
        const negated = this.matchWord('NOT');
        if (this.matchWord('DISTINCT')) {
          this.expectWord('FROM');
          const right = this.parseBitwise();
          left = { kind: 'binary', op: negated ? 'IS' : 'IS NOT', left, right };
          continue;
        }
        if (this.matchWord('NULL')) {
          left = { kind: 'isNull', expr: left, negated };
          continue;
        }
        const right = this.parseBitwise();
        left = { kind: 'binary', op: negated ? 'IS NOT' : 'IS', left, right };
        continue;
      }

      const notPrefix = this.matchWord('NOT');
      if (this.matchWord('BETWEEN')) {
        const low = this.parseBitwise();
        this.expectWord('AND');
        const high = this.parseBitwise();
        left = { kind: 'between', expr: left, low, high, negated: notPrefix };
        continue;
      }
      if (this.matchWord('LIKE')) {
        const right = this.parseBitwise();
        const escape = this.matchWord('ESCAPE') ? this.parseBitwise() : undefined;
        left = { kind: 'binary', op: notPrefix ? 'NOT LIKE' : 'LIKE', left, right, escape };
        continue;
      }
      if (this.matchWord('GLOB')) {
        const right = this.parseBitwise();
        left = { kind: 'binary', op: notPrefix ? 'NOT GLOB' : 'GLOB', left, right };
        continue;
      }
      if (this.matchWord('REGEXP')) {
        const right = this.parseBitwise();
        left = { kind: 'binary', op: notPrefix ? 'NOT REGEXP' : 'REGEXP', left, right };
        continue;
      }
      if (this.matchWord('IN')) {
        this.expectPunct('(');
        if (this.peek().type === 'word' && this.peek().upper === 'SELECT') {
          const query = this.parseSelect();
          this.expectPunct(')');
          left = { kind: 'inSubquery', expr: left, query, negated: notPrefix };
          continue;
        }
        const list: Expr[] = [];
        if (this.peek().value !== ')') {
          do {
            list.push(this.parseExpr());
          } while (this.matchPunct(','));
        }
        this.expectPunct(')');
        left = { kind: 'inList', expr: left, list, negated: notPrefix };
        continue;
      }
      if (notPrefix) {
        throw new Error(`Unexpected NOT near "${this.peek().value}".`);
      }

      const t = this.peek();
      if (t.type === 'op' && ['=', '!=', '<>', '<', '<=', '>', '>='].includes(t.value)) {
        this.next();
        const right = this.parseBitwise();
        left = { kind: 'binary', op: t.value, left, right };
        continue;
      }

      break;
    }

    return left;
  }

  private parseBitwise(): Expr {
    let left = this.parseAdd();
    while (this.peek().type === 'op' && ['&', '|', '<<', '>>'].includes(this.peek().value)) {
      const op = this.next().value;
      const right = this.parseAdd();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseAdd(): Expr {
    let left = this.parseMul();
    while (this.peek().type === 'op' && ['+', '-', '||'].includes(this.peek().value)) {
      const op = this.next().value;
      const right = this.parseMul();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMul(): Expr {
    let left = this.parseUnary();
    while (this.peek().type === 'op' && ['*', '/', '%'].includes(this.peek().value)) {
      const op = this.next().value;
      const right = this.parseUnary();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.peek().type === 'op' && (this.peek().value === '-' || this.peek().value === '+' || this.peek().value === '~')) {
      const op = this.next().value;
      return { kind: 'unary', op, expr: this.parseUnary() };
    }
    return this.parseCollate();
  }

  private parseCollate(): Expr {
    let expr = this.parsePrimary();
    while (this.matchWord('COLLATE')) {
      const c = this.expectIdent().toUpperCase();
      if (c !== 'BINARY' && c !== 'NOCASE' && c !== 'RTRIM') {
        throw new Error(`No such collation sequence: ${c}`);
      }
      expr = { kind: 'collate', expr, collation: c };
    }
    return expr;
  }

  private parsePrimary(): Expr {
    const t = this.peek();

    if (this.matchPunct('(')) {
      if (
        this.peek().type === 'word' &&
        (this.peek().upper === 'SELECT' || this.peek().upper === 'WITH' || this.peek().upper === 'VALUES')
      ) {
        const query = this.parseWithOrSelect();
        this.expectPunct(')');
        return { kind: 'subquery', query };
      }
      const first = this.parseExpr();
      if (this.matchPunct(',')) {
        const items: Expr[] = [first];
        do {
          items.push(this.parseExpr());
        } while (this.matchPunct(','));
        this.expectPunct(')');
        return { kind: 'rowValue', items };
      }
      this.expectPunct(')');
      return first;
    }

    if (t.type === 'word' && t.upper === 'EXISTS' && this.peek(1).value === '(') {
      this.next();
      this.expectPunct('(');
      const query = this.parseSelect();
      this.expectPunct(')');
      return { kind: 'exists', query };
    }

    if (t.type === 'op' && t.value === '*') {
      this.next();
      return { kind: 'star' };
    }

    if (t.type === 'number') {
      this.next();
      return { kind: 'literal', value: Number(t.value) };
    }
    if (t.type === 'string') {
      this.next();
      return { kind: 'literal', value: t.value };
    }
    if (t.type === 'blob') {
      this.next();
      return { kind: 'literal', value: hexToBytes(t.value) };
    }
    if (t.type === 'word' && t.upper === 'NULL') {
      this.next();
      return { kind: 'literal', value: null };
    }
    if (t.type === 'word' && t.upper === 'TRUE') {
      this.next();
      return { kind: 'literal', value: 1 };
    }
    if (t.type === 'word' && t.upper === 'FALSE') {
      this.next();
      return { kind: 'literal', value: 0 };
    }
    if (
      t.type === 'word' &&
      (t.upper === 'CURRENT_DATE' || t.upper === 'CURRENT_TIME' || t.upper === 'CURRENT_TIMESTAMP') &&
      this.peek(1).value !== '.' &&
      this.peek(1).value !== '('
    ) {
      this.next();
      return { kind: 'func', name: t.upper, args: [] };
    }

    if (t.type === 'word' && t.upper === 'CASE') {
      this.next();
      let baseExpr: Expr | undefined;
      if (!(this.peek().type === 'word' && this.peek().upper === 'WHEN')) {
        baseExpr = this.parseExpr();
      }
      const whens: { cond: Expr; then: Expr }[] = [];
      while (this.matchWord('WHEN')) {
        const cond = this.parseExpr();
        if (!this.matchWord('THEN')) throw new Error('Expected THEN in CASE expression.');
        const thenExpr = this.parseExpr();
        whens.push({ cond, then: thenExpr });
      }
      let elseExpr: Expr | undefined;
      if (this.matchWord('ELSE')) {
        elseExpr = this.parseExpr();
      }
      if (!this.matchWord('END')) throw new Error('Expected END in CASE expression.');
      return { kind: 'case', baseExpr, whens, elseExpr };
    }

    if (t.type === 'word' && t.upper === 'CAST' && this.peek(1).value === '(') {
      this.next();
      this.expectPunct('(');
      const expr = this.parseExpr();
      if (!this.matchWord('AS')) throw new Error('Expected AS in CAST expression.');
      const targetType = this.expectIdent().toUpperCase();
      this.expectPunct(')');
      return { kind: 'cast', expr, targetType };
    }

    if (t.type === 'word' || t.type === 'ident') {
      this.next();

      if (t.type === 'word' && this.matchPunct('(')) {
        const args: Expr[] = [];
        let distinct = false;
        if (this.peek().value !== ')') {
          distinct = this.matchWord('DISTINCT');
          do {
            args.push(this.parseExpr());
          } while (this.matchPunct(','));
        }
        this.expectPunct(')');
        let filter: Expr | undefined;
        if (this.matchWord('FILTER')) {
          this.expectPunct('(');
          this.expectWord('WHERE');
          filter = this.parseExpr();
          this.expectPunct(')');
        }
        let over: WindowSpec | undefined;
        if (this.matchWord('OVER')) {
          if (this.matchPunct('(')) {
            over = this.parseWindowSpec();
            this.expectPunct(')');
          } else {
            over = { refName: this.expectIdent(), partitionBy: [], orderBy: [] };
          }
        }
        return { kind: 'func', name: t.upper, args, distinct, filter, over };
      }

      if (this.matchPunct('.')) {
        if (this.peek().type === 'op' && this.peek().value === '*') {
          this.next();
          return { kind: 'star', table: t.value };
        }
        const colName = this.expectIdent();
        return { kind: 'column', table: t.value, name: colName };
      }

      return { kind: 'column', name: t.value };
    }

    throw new Error(`Unexpected token "${t.value || 'EOF'}" in expression.`);
  }
}

// ============================================================================
// Expression Evaluator
// ============================================================================

type RowScope = Record<string, CellValue>;

const AGG_FUNCS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'TOTAL', 'GROUP_CONCAT']);

function isAggregateFunc(expr: { name: string; args: Expr[]; over?: WindowSpec }): boolean {
  if (expr.over) return false;
  if (expr.name === 'MIN' || expr.name === 'MAX') return expr.args.length === 1;
  return AGG_FUNCS.has(expr.name);
}

type SubqueryExecutor = (query: SelectStatement, outerScope?: RowScope) => QueryResult;

function hasAggregate(expr: Expr): boolean {
  switch (expr.kind) {
    case 'func':
      if (isAggregateFunc(expr)) return true;
      return (
        expr.args.some(hasAggregate) ||
        (expr.filter ? hasAggregate(expr.filter) : false) ||
        (expr.over ? expr.over.partitionBy.some(hasAggregate) || expr.over.orderBy.some((o) => hasAggregate(o.expr)) : false)
      );
    case 'binary':
      return hasAggregate(expr.left) || hasAggregate(expr.right) || (expr.escape ? hasAggregate(expr.escape) : false);
    case 'between':
      return hasAggregate(expr.expr) || hasAggregate(expr.low) || hasAggregate(expr.high);
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'collate':
    case 'inSubquery':
      return hasAggregate(expr.expr);
    case 'inList':
      return hasAggregate(expr.expr) || expr.list.some(hasAggregate);
    case 'rowValue':
      return expr.items.some(hasAggregate);
    case 'case':
      return (
        (expr.baseExpr ? hasAggregate(expr.baseExpr) : false) ||
        expr.whens.some((w) => hasAggregate(w.cond) || hasAggregate(w.then)) ||
        (expr.elseExpr ? hasAggregate(expr.elseExpr) : false)
      );
    default:
      return false;
  }
}

function evalSqliteDateBase(val: CellValue, modifiers: CellValue[] = []): Date | null {
  if (val === null || val === undefined) return null;
  const modStrs = modifiers
    .filter((m) => m !== null && m !== undefined)
    .map((m) => String(m).trim().toLowerCase());
  const hasUnixEpochMod = modStrs.includes('unixepoch');

  let d: Date;
  if (hasUnixEpochMod && (typeof val === 'number' || /^-?\d+(\.\d+)?$/.test(String(val).trim()))) {
    d = new Date(Number(val) * 1000);
  } else if (typeof val === 'number') {
    d = new Date((val - 2440587.5) * 86400000);
  } else {
    const s = String(val).trim();
    if (s.toLowerCase() === 'now') {
      d = new Date();
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      d = new Date(`${s}T00:00:00.000Z`);
    } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
      d = new Date(s.replace(' ', 'T') + 'Z');
    } else if (/^\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
      d = new Date(`2000-01-01T${s}Z`);
    } else {
      d = new Date(s);
    }
  }
  if (Number.isNaN(d.getTime())) return null;

  for (const mod of modStrs) {
    if (mod === 'unixepoch') continue;
    if (mod === 'start of month') {
      d.setUTCDate(1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (mod === 'start of year') {
      d.setUTCMonth(0, 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (mod === 'start of day') {
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (mod === 'localtime') {
      d = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
      continue;
    }
    if (mod === 'utc') {
      d = new Date(d.getTime() + d.getTimezoneOffset() * 60000);
      continue;
    }
    const wkMatch = mod.match(/^weekday\s+(\d)$/);
    if (wkMatch) {
      const target = Number(wkMatch[1]) % 7;
      const cur = d.getUTCDay();
      const diff = (target - cur + 7) % 7;
      d.setUTCDate(d.getUTCDate() + diff);
      continue;
    }
    const deltaMatch = mod.match(/^([+-]?\d+(?:\.\d+)?)\s+(year|years|month|months|day|days|hour|hours|minute|minutes|second|seconds)$/);
    if (deltaMatch) {
      const amt = Number(deltaMatch[1]);
      const unit = deltaMatch[2].replace(/s$/, '');
      if (unit === 'year') d.setUTCFullYear(d.getUTCFullYear() + Math.trunc(amt));
      else if (unit === 'month') d.setUTCMonth(d.getUTCMonth() + Math.trunc(amt));
      else if (unit === 'day') d = new Date(d.getTime() + amt * 86400000);
      else if (unit === 'hour') d = new Date(d.getTime() + amt * 3600000);
      else if (unit === 'minute') d = new Date(d.getTime() + amt * 60000);
      else if (unit === 'second') d = new Date(d.getTime() + amt * 1000);
    }
  }
  return d;
}

function formatUtcDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function formatUtcTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function evalSqliteDateTime(val: CellValue, modifiers: CellValue[] = []): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? `${formatUtcDate(d)} ${formatUtcTime(d)}` : null;
}

function evalSqliteDate(val: CellValue, modifiers: CellValue[] = []): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? formatUtcDate(d) : null;
}

function evalSqliteTime(val: CellValue, modifiers: CellValue[] = []): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? formatUtcTime(d) : null;
}

function evalSqliteUnixEpoch(val: CellValue, modifiers: CellValue[] = []): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? Math.trunc(d.getTime() / 1000) : null;
}

function evalSqliteJulianDay(val: CellValue, modifiers: CellValue[] = []): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? d.getTime() / 86400000 + 2440587.5 : null;
}

function evalSqliteStrftime(fmt: CellValue, val: CellValue, modifiers: CellValue[] = []): CellValue {
  if (fmt === null || val === null) return null;
  const dt = evalSqliteDateBase(val, modifiers);
  if (!dt) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const Y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = pad(dt.getUTCMonth() + 1);
  const d = pad(dt.getUTCDate());
  const H = pad(dt.getUTCHours());
  const M = pad(dt.getUTCMinutes());
  const S = pad(dt.getUTCSeconds());
  const w = String(dt.getUTCDay());
  const s = String(Math.trunc(dt.getTime() / 1000));
  return String(fmt)
    .replace(/%%/g, '\0')
    .replace(/%Y/g, Y)
    .replace(/%m/g, m)
    .replace(/%d/g, d)
    .replace(/%H/g, H)
    .replace(/%M/g, M)
    .replace(/%S/g, S)
    .replace(/%w/g, w)
    .replace(/%s/g, s)
    .replace(/\0/g, '%');
}

function isTruthy(val: CellValue): boolean {
  if (val === null || val === 0 || val === '') return false;
  return true;
}

function likeMatch(value: CellValue, pattern: CellValue, escapeVal?: CellValue): boolean {
  if (value === null || pattern === null) return false;
  const str = String(value);
  const pat = String(pattern);
  if (escapeVal !== undefined && escapeVal !== null) {
    const escStr = String(escapeVal);
    if (escStr.length > 0) {
      const esc = escStr[0];
      let regexStr = '^';
      for (let i = 0; i < pat.length; i++) {
        const ch = pat[i];
        if (ch === esc && i + 1 < pat.length) {
          regexStr += pat[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        } else if (ch === '%') {
          regexStr += '[\\s\\S]*';
        } else if (ch === '_') {
          regexStr += '.';
        } else {
          regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
      }
      regexStr += '$';
      return new RegExp(regexStr, 'i').test(str);
    }
  }
  const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regexStr = '^' + escaped.replace(/%/g, '[\\s\\S]*').replace(/_/g, '.') + '$';
  return new RegExp(regexStr, 'i').test(str);
}

function globMatch(value: CellValue, pattern: CellValue): boolean {
  if (value === null || pattern === null) return false;
  const str = String(value);
  const pat = String(pattern);
  let regexStr = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      regexStr += '[\\s\\S]*';
    } else if (ch === '?') {
      regexStr += '.';
    } else if (ch === '[') {
      const close = pat.indexOf(']', i + 1);
      if (close !== -1) {
        let cls = pat.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        regexStr += `[${cls}]`;
        i = close;
      } else {
        regexStr += '\\[';
      }
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexStr += '$';
  return new RegExp(regexStr).test(str);
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_ENGINE = new TextDecoder('utf-8');

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string for BLOB.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

function castSqliteValue(v: CellValue, targetType: string): CellValue {
  if (v === null) return null;
  const target = targetType.toUpperCase();
  if (target.includes('BLOB') || target === 'NONE') {
    if (v instanceof Uint8Array) return v;
    return UTF8_ENCODER.encode(String(v));
  }
  if (target.includes('TEXT') || target.includes('CHAR') || target.includes('CLOB')) {
    return v instanceof Uint8Array ? UTF8_DECODER_ENGINE.decode(v) : String(v);
  }
  if (target.includes('INT')) {
    if (typeof v === 'number') return Math.trunc(v);
    const s = v instanceof Uint8Array ? UTF8_DECODER_ENGINE.decode(v) : String(v);
    const parsed = parseInt(s, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (target.includes('REAL') || target.includes('FLOA') || target.includes('DOUB')) {
    if (typeof v === 'number') return v;
    const s = v instanceof Uint8Array ? UTF8_DECODER_ENGINE.decode(v) : String(v);
    const parsed = parseFloat(s);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (target.includes('NUM') || target.includes('DEC') || target.includes('BOOL')) {
    if (typeof v === 'number') return v;
    const s = (v instanceof Uint8Array ? UTF8_DECODER_ENGINE.decode(v) : String(v)).trim();
    if (s !== '' && !Number.isNaN(Number(s))) return Number(s);
    return 0;
  }
  return v;
}

type SqliteAffinity = 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC';

function getColumnAffinity(declaredType: string): SqliteAffinity {
  const upper = declaredType.toUpperCase();
  if (!upper || upper === 'ANY' || upper.includes('BLOB')) return 'BLOB';
  if (upper.includes('INT')) return 'INTEGER';
  if (upper.includes('CHAR') || upper.includes('CLOB') || upper.includes('TEXT')) return 'TEXT';
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

function coerceValueByAffinity(val: CellValue, declaredType: string): CellValue {
  if (val === null || val instanceof Uint8Array) return val;
  const affinity = getColumnAffinity(declaredType);
  if (affinity === 'BLOB') return val;
  if (affinity === 'TEXT') {
    return typeof val === 'string' ? val : String(val);
  }
  if (affinity === 'INTEGER' || affinity === 'NUMERIC') {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) return num;
      }
    }
    return val;
  }
  if (affinity === 'REAL') {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) return num;
      }
    }
    return val;
  }
  return val;
}

function toInt64(v: CellValue): bigint {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 0n;
    return BigInt.asIntN(64, BigInt(Math.trunc(v)));
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return 0n;
  return BigInt.asIntN(64, BigInt(Math.trunc(n)));
}

function fromInt64(b: bigint): number {
  return Number(BigInt.asIntN(64, b));
}

function sqliteBitShiftLeft(a: CellValue, b: CellValue): number {
  const lhs = toInt64(a);
  const shift = toInt64(b);
  if (shift >= 64n || shift <= -64n) return 0;
  if (shift < 0n) return fromInt64(lhs >> (-shift));
  return fromInt64(lhs << shift);
}

function sqliteBitShiftRight(a: CellValue, b: CellValue): number {
  const lhs = toInt64(a);
  const shift = toInt64(b);
  if (shift >= 64n) return lhs < 0n ? -1 : 0;
  if (shift <= -64n) return 0;
  if (shift < 0n) return fromInt64(lhs << (-shift));
  return fromInt64(lhs >> shift);
}

function normalizeCollationKey(val: CellValue, collation?: CollationName): CellValue {
  if (typeof val !== 'string' || !collation || collation === 'BINARY') return val;
  if (collation === 'NOCASE') return val.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (collation === 'RTRIM') return val.replace(/ +$/, '');
  return val;
}

function compareValues(a: CellValue, b: CellValue, collation: boolean | CollationName = false): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const aIsBlob = a instanceof Uint8Array;
  const bIsBlob = b instanceof Uint8Array;
  if (aIsBlob && bIsBlob) {
    const minLen = a.length < b.length ? a.length : b.length;
    for (let i = 0; i < minLen; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  }
  if (aIsBlob) return 1;
  if (bIsBlob) return -1;
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const sa = String(a);
  const sb = String(b);
  const colMode: CollationName =
    collation === true ? 'NOCASE' : collation === false ? 'BINARY' : collation;
  if (colMode === 'NOCASE') {
    const la = sa.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const lb = sb.replace(/[A-Z]/g, (c) => c.toLowerCase());
    return la < lb ? -1 : la > lb ? 1 : 0;
  }
  if (colMode === 'RTRIM') {
    const ra = sa.replace(/ +$/, '');
    const rb = sb.replace(/ +$/, '');
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function evalRowValueCompare(
  op: string,
  left: CellValue[],
  right: CellValue[],
  collations?: CollationName[]
): CellValue {
  if (left.length !== right.length) {
    throw new Error(`row value misused: ${left.length} vs ${right.length} columns`);
  }
  if (op === 'IS' || op === 'IS NOT') {
    let allEq = true;
    for (let i = 0; i < left.length; i++) {
      const l = left[i];
      const r = right[i];
      const col = collations?.[i] ?? 'BINARY';
      const eq = (l === null && r === null) || (l !== null && r !== null && compareValues(l, r, col) === 0);
      if (!eq) {
        allEq = false;
        break;
      }
    }
    return (op === 'IS' ? allEq : !allEq) ? 1 : 0;
  }
  if (op === '=' || op === '!=' || op === '<>') {
    let hasNull = false;
    for (let i = 0; i < left.length; i++) {
      const l = left[i];
      const r = right[i];
      if (l === null || r === null) {
        hasNull = true;
        continue;
      }
      const col = collations?.[i] ?? 'BINARY';
      if (compareValues(l, r, col) !== 0) {
        return op === '=' ? 0 : 1;
      }
    }
    if (hasNull) return null;
    return op === '=' ? 1 : 0;
  }
  for (let i = 0; i < left.length; i++) {
    const l = left[i];
    const r = right[i];
    if (l === null || r === null) return null;
    const col = collations?.[i] ?? 'BINARY';
    const cmp = compareValues(l, r, col);
    if (cmp !== 0) {
      if (op === '<') return cmp < 0 ? 1 : 0;
      if (op === '<=') return cmp <= 0 ? 1 : 0;
      if (op === '>') return cmp > 0 ? 1 : 0;
      if (op === '>=') return cmp >= 0 ? 1 : 0;
    }
  }
  return op === '<=' || op === '>=' ? 1 : 0;
}

function getExprCollation(expr: Expr, sources?: CompiledSource[]): CollationName | undefined {
  if (expr.kind === 'collate') return expr.collation;
  if (expr.kind === 'column' && sources) {
    const ref = resolveColumnRef(expr.table, expr.name, sources);
    if (ref && ref.kind === 'source') {
      return sources[ref.srcIdx].collations?.[ref.colIdx];
    }
  }
  return undefined;
}

function resolveComparisonCollation(left: Expr, right: Expr, sources?: CompiledSource[]): CollationName {
  if (left.kind === 'collate') return left.collation;
  if (right.kind === 'collate') return right.collation;
  return getExprCollation(left, sources) ?? getExprCollation(right, sources) ?? 'BINARY';
}

function resolveOrderCollation(
  ord: OrderByItem,
  sources: CompiledSource[],
  expandedItems: { expr: Expr; label: string }[],
  outputAliases: Map<string, number>
): CollationName {
  if (ord.collation) return ord.collation;
  if (ord.nocase) return 'NOCASE';
  let target = ord.expr;
  if (target.kind === 'column' && !target.table) {
    const outIdx = outputAliases.get(target.name.toLowerCase());
    if (outIdx !== undefined) target = expandedItems[outIdx].expr;
  }
  return getExprCollation(target, sources) ?? 'BINARY';
}

function lookupColumn(scope: RowScope, table: string | undefined, name: string): CellValue {
  if (table) {
    const key = `${table.toLowerCase()}.${name.toLowerCase()}`;
    if (key in scope) return scope[key];
  }
  const bareKey = name.toLowerCase();
  if (bareKey in scope) return scope[bareKey];

  const suffix = `.${bareKey}`;
  for (const k of Object.keys(scope)) {
    if (k.endsWith(suffix)) return scope[k];
  }
  return null;
}

function evalExpr(
  expr: Expr,
  row: RowScope,
  groupRows?: RowScope[],
  execSubquery?: SubqueryExecutor
): CellValue {
  switch (expr.kind) {
    case 'literal':
      return expr.value;

    case 'column':
      return lookupColumn(row, expr.table, expr.name);

    case 'star':
      return 1;

    case 'subquery': {
      if (!execSubquery) return null;
      const res = execSubquery(expr.query, row);
      return res.values[0]?.[0] ?? null;
    }

    case 'exists': {
      if (!execSubquery) return 0;
      const res = execSubquery(expr.query, row);
      return res.values.length > 0 ? 1 : 0;
    }

    case 'inSubquery': {
      if (!execSubquery) return expr.negated ? 1 : 0;
      const res = execSubquery(expr.query, row);
      if (res.values.length === 0) return expr.negated ? 1 : 0;
      if (expr.expr.kind === 'rowValue') {
        const lhs = expr.expr.items.map((it) => evalExpr(it, row, groupRows, execSubquery));
        const lhsCollations = expr.expr.items.map((it) => getExprCollation(it) ?? 'BINARY');
        let hasNull = false;
        for (let i = 0; i < res.values.length; i++) {
          const cmp = evalRowValueCompare('=', lhs, res.values[i], lhsCollations);
          if (cmp === 1) return expr.negated ? 0 : 1;
          if (cmp === null) hasNull = true;
        }
        if (hasNull) return null;
        return expr.negated ? 1 : 0;
      }
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      if (v === null) return null;
      const col = getExprCollation(expr.expr) ?? 'BINARY';
      let hasNull = false;
      for (let i = 0; i < res.values.length; i++) {
        const cv = res.values[i][0];
        if (cv === null || cv === undefined) {
          hasNull = true;
        } else if (compareValues(v, cv, col) === 0) {
          return expr.negated ? 0 : 1;
        }
      }
      if (hasNull) return null;
      return expr.negated ? 1 : 0;
    }

    case 'unary': {
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      if (expr.op === 'NOT') return v === null ? null : isTruthy(v) ? 0 : 1;
      if (v === null) return null;
      if (expr.op === '~') return fromInt64(~toInt64(v));
      const num = Number(v);
      return expr.op === '-' ? -num : num;
    }

    case 'isNull': {
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      const isNull = v === null;
      return (expr.negated ? !isNull : isNull) ? 1 : 0;
    }

    case 'between': {
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      const lo = evalExpr(expr.low, row, groupRows, execSubquery);
      const hi = evalExpr(expr.high, row, groupRows, execSubquery);
      if (v === null || lo === null || hi === null) return null;
      const loCol = resolveComparisonCollation(expr.expr, expr.low);
      const hiCol = resolveComparisonCollation(expr.expr, expr.high);
      const inRange = compareValues(v, lo, loCol) >= 0 && compareValues(v, hi, hiCol) <= 0;
      return (expr.negated ? !inRange : inRange) ? 1 : 0;
    }

    case 'inList': {
      if (expr.list.length === 0) return expr.negated ? 1 : 0;
      if (expr.expr.kind === 'rowValue') {
        const lhs = expr.expr.items.map((it) => evalExpr(it, row, groupRows, execSubquery));
        const lhsCollations = expr.expr.items.map((it) => getExprCollation(it) ?? 'BINARY');
        let hasNull = false;
        for (let i = 0; i < expr.list.length; i++) {
          const cand = expr.list[i];
          const rhs =
            cand.kind === 'rowValue'
              ? cand.items.map((it) => evalExpr(it, row, groupRows, execSubquery))
              : [evalExpr(cand, row, groupRows, execSubquery)];
          const cmp = evalRowValueCompare('=', lhs, rhs, lhsCollations);
          if (cmp === 1) return expr.negated ? 0 : 1;
          if (cmp === null) hasNull = true;
        }
        if (hasNull) return null;
        return expr.negated ? 1 : 0;
      }
      const v = evalExpr(expr.expr, row, groupRows, execSubquery);
      if (v === null) return null;
      let hasNull = false;
      for (let i = 0; i < expr.list.length; i++) {
        const iv = evalExpr(expr.list[i], row, groupRows, execSubquery);
        if (iv === null) {
          hasNull = true;
        } else if (compareValues(v, iv, resolveComparisonCollation(expr.expr, expr.list[i])) === 0) {
          return expr.negated ? 0 : 1;
        }
      }
      if (hasNull) return null;
      return expr.negated ? 1 : 0;
    }

    case 'binary': {
      if (expr.left.kind === 'rowValue' || expr.right.kind === 'rowValue') {
        const evalSide = (side: Expr): CellValue[] => {
          if (side.kind === 'rowValue') return side.items.map((it) => evalExpr(it, row, groupRows, execSubquery));
          if (side.kind === 'subquery' && execSubquery) {
            const width = expr.left.kind === 'rowValue' ? expr.left.items.length : (expr.right.kind === 'rowValue' ? expr.right.items.length : 1);
            const res = execSubquery(side.query, row);
            return res.values[0] ?? new Array(width).fill(null);
          }
          return [evalExpr(side, row, groupRows, execSubquery)];
        };
        const leftItems = expr.left.kind === 'rowValue' ? expr.left.items : [expr.left];
        const rightItems = expr.right.kind === 'rowValue' ? expr.right.items : [expr.right];
        const collations = leftItems.map((li, idx) => resolveComparisonCollation(li, rightItems[idx] ?? li));
        return evalRowValueCompare(expr.op, evalSide(expr.left), evalSide(expr.right), collations);
      }
      if (expr.op === 'AND') {
        const l = evalExpr(expr.left, row, groupRows, execSubquery);
        if (l !== null && !isTruthy(l)) return 0;
        const r = evalExpr(expr.right, row, groupRows, execSubquery);
        if (r !== null && !isTruthy(r)) return 0;
        if (l === null || r === null) return null;
        return 1;
      }
      if (expr.op === 'OR') {
        const l = evalExpr(expr.left, row, groupRows, execSubquery);
        if (isTruthy(l)) return 1;
        const r = evalExpr(expr.right, row, groupRows, execSubquery);
        if (isTruthy(r)) return 1;
        if (l === null || r === null) return null;
        return 0;
      }

      const l = evalExpr(expr.left, row, groupRows, execSubquery);
      const r = evalExpr(expr.right, row, groupRows, execSubquery);

      if (expr.op === 'IS' || expr.op === 'IS NOT') {
        const col = resolveComparisonCollation(expr.left, expr.right);
        const eq = (l === null && r === null) || (l !== null && r !== null && compareValues(l, r, col) === 0);
        return (expr.op === 'IS' ? eq : !eq) ? 1 : 0;
      }
      if (expr.op === 'LIKE' || expr.op === 'NOT LIKE') {
        if (l === null || r === null) return null;
        const esc = expr.escape ? evalExpr(expr.escape, row, groupRows, execSubquery) : undefined;
        if (expr.escape && esc === null) return null;
        const matched = likeMatch(l, r, esc);
        return (expr.op === 'NOT LIKE' ? !matched : matched) ? 1 : 0;
      }
      if (expr.op === 'GLOB' || expr.op === 'NOT GLOB') {
        if (l === null || r === null) return null;
        const matched = globMatch(l, r);
        return (expr.op === 'NOT GLOB' ? !matched : matched) ? 1 : 0;
      }
      if (expr.op === 'REGEXP' || expr.op === 'NOT REGEXP') {
        if (l === null || r === null) return null;
        const matched = new RegExp(String(r)).test(String(l));
        return (expr.op === 'NOT REGEXP' ? !matched : matched) ? 1 : 0;
      }
      if (expr.op === '||') {
        if (l === null || r === null) return null;
        return `${l}${r}`;
      }

      if (l === null || r === null) return null;

      const cmpCol = resolveComparisonCollation(expr.left, expr.right);
      switch (expr.op) {
        case '=':
          return compareValues(l, r, cmpCol) === 0 ? 1 : 0;
        case '!=':
        case '<>':
          return compareValues(l, r, cmpCol) !== 0 ? 1 : 0;
        case '<':
          return compareValues(l, r, cmpCol) < 0 ? 1 : 0;
        case '<=':
          return compareValues(l, r, cmpCol) <= 0 ? 1 : 0;
        case '>':
          return compareValues(l, r, cmpCol) > 0 ? 1 : 0;
        case '>=':
          return compareValues(l, r, cmpCol) >= 0 ? 1 : 0;
        case '&':
          return fromInt64(toInt64(l) & toInt64(r));
        case '|':
          return fromInt64(toInt64(l) | toInt64(r));
        case '<<':
          return sqliteBitShiftLeft(l, r);
        case '>>':
          return sqliteBitShiftRight(l, r);
        case '+':
          return Number(l) + Number(r);
        case '-':
          return Number(l) - Number(r);
        case '*':
          return Number(l) * Number(r);
        case '/':
          return Number(r) === 0 ? null : Number(l) / Number(r);
        case '%':
          return Number(r) === 0 ? null : Number(l) % Number(r);
        default:
          return null;
      }
    }

    case 'collate': {
      return evalExpr(expr.expr, row, groupRows, execSubquery);
    }

    case 'rowValue': {
      return expr.items.length > 0 ? evalExpr(expr.items[0], row, groupRows, execSubquery) : null;
    }

    case 'cast': {
      return castSqliteValue(evalExpr(expr.expr, row, groupRows, execSubquery), expr.targetType);
    }

    case 'case': {
      if (expr.baseExpr) {
        const baseVal = evalExpr(expr.baseExpr, row, groupRows, execSubquery);
        const baseCol = getExprCollation(expr.baseExpr);
        if (baseVal !== null) {
          for (const w of expr.whens) {
            const wVal = evalExpr(w.cond, row, groupRows, execSubquery);
            const col = baseCol ?? getExprCollation(w.cond) ?? 'BINARY';
            if (wVal !== null && compareValues(baseVal, wVal, col) === 0) {
              return evalExpr(w.then, row, groupRows, execSubquery);
            }
          }
        }
        return expr.elseExpr ? evalExpr(expr.elseExpr, row, groupRows, execSubquery) : null;
      }
      for (const w of expr.whens) {
        if (isTruthy(evalExpr(w.cond, row, groupRows, execSubquery))) {
          return evalExpr(w.then, row, groupRows, execSubquery);
        }
      }
      return expr.elseExpr ? evalExpr(expr.elseExpr, row, groupRows, execSubquery) : null;
    }

    case 'func': {
      const fn = expr.name;

      if (isAggregateFunc(expr)) {
        const rows = groupRows ?? [row];
        if (fn === 'COUNT') {
          if (expr.args.length === 0 || expr.args[0].kind === 'star') {
            return rows.length;
          }
          const vals = rows.map((r) => evalExpr(expr.args[0], r, undefined, execSubquery)).filter((v) => v !== null);
          if (expr.distinct) {
            return new Set(vals.map((v) => String(v))).size;
          }
          return vals.length;
        }

        const vals = rows.map((r) => evalExpr(expr.args[0], r, undefined, execSubquery)).filter((v) => v !== null);
        if (fn === 'TOTAL') {
          return vals.reduce<number>((acc, v) => acc + Number(v), 0);
        }
        if (fn === 'GROUP_CONCAT') {
          if (vals.length === 0) return null;
          const sep = expr.args.length >= 2 ? evalExpr(expr.args[1], row, groupRows, execSubquery) : ',';
          if (sep === null) return null;
          const finalVals = expr.distinct ? Array.from(new Set(vals.map((v) => String(v)))) : vals.map((v) => String(v));
          return finalVals.join(String(sep));
        }
        if (vals.length === 0) return null;

        if (fn === 'SUM') return vals.reduce<number>((acc, v) => acc + Number(v), 0);
        if (fn === 'AVG') return vals.reduce<number>((acc, v) => acc + Number(v), 0) / vals.length;
        if (fn === 'MIN') {
          return vals.reduce((min, v) => (compareValues(v, min) < 0 ? v : min), vals[0]);
        }
        if (fn === 'MAX') {
          return vals.reduce((max, v) => (compareValues(v, max) > 0 ? v : max), vals[0]);
        }
      }

      const args = expr.args.map((a) => evalExpr(a, row, groupRows, execSubquery));
      return evalScalarFunc(fn, args);
    }
  }
}

// ============================================================================
// Compiled Row-Tuple Evaluator, Predicate Pushdown & Streaming Aggregation
// ============================================================================

type RowTuple = (CellValue[] | null)[];

interface CompiledSource {
  alias: string;
  tableName: string;
  columns: string[];
  colMap: Map<string, number>;
  collations?: (CollationName | undefined)[];
}

type CompiledExprFn = (
  tuple: RowTuple,
  outVals?: CellValue[],
  aggVals?: CellValue[],
  winVals?: CellValue[]
) => CellValue;

type AggExprNode = Extract<Expr, { kind: 'func' }>;

function evalScalarFunc(fn: string, args: CellValue[]): CellValue {
  switch (fn) {
    case 'COALESCE':
    case 'IFNULL':
      return args.find((a) => a !== null) ?? null;
    case 'NULLIF':
      return args.length >= 2 && compareValues(args[0], args[1]) === 0 ? null : (args[0] ?? null);
    case 'IIF':
      return isTruthy(args[0] ?? null) ? (args[1] ?? null) : (args[2] ?? null);
    case 'LIKELY':
    case 'UNLIKELY':
      return args[0] ?? null;
    case 'MIN': {
      if (args.length === 0) return null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === null || args[i] === undefined) return null;
      }
      let m = args[0];
      for (let i = 1; i < args.length; i++) {
        if (compareValues(args[i], m) < 0) m = args[i];
      }
      return m;
    }
    case 'MAX': {
      if (args.length === 0) return null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === null || args[i] === undefined) return null;
      }
      let m = args[0];
      for (let i = 1; i < args.length; i++) {
        if (compareValues(args[i], m) > 0) m = args[i];
      }
      return m;
    }
    case 'ROUND': {
      if (args[0] === null || args[0] === undefined) return null;
      const digits = args[1] !== undefined && args[1] !== null ? Math.trunc(Number(args[1])) : 0;
      const factor = Math.pow(10, digits);
      const scaled = Number(args[0]) * factor;
      const rounded = (scaled < 0 ? -Math.round(-scaled) : Math.round(scaled)) / factor;
      return Object.is(rounded, -0) ? 0 : rounded;
    }
    case 'ABS':
      return args[0] === null ? null : Math.abs(Number(args[0]));
    case 'SIGN': {
      if (args[0] === null || args[0] === undefined) return null;
      const n = Number(args[0]);
      if (Number.isNaN(n)) return null;
      return n > 0 ? 1 : n < 0 ? -1 : 0;
    }
    case 'MOD': {
      if (args[0] === null || args[1] === null || args[0] === undefined || args[1] === undefined) return null;
      const b = Number(args[1]);
      if (b === 0) return null;
      const r = Number(args[0]) % b;
      return Object.is(r, -0) ? 0 : r;
    }
    case 'CEIL':
    case 'CEILING': {
      if (args[0] === null || args[0] === undefined) return null;
      const r = Math.ceil(Number(args[0]));
      return Object.is(r, -0) ? 0 : r;
    }
    case 'FLOOR': {
      if (args[0] === null || args[0] === undefined) return null;
      const r = Math.floor(Number(args[0]));
      return Object.is(r, -0) ? 0 : r;
    }
    case 'TRUNC': {
      if (args[0] === null || args[0] === undefined) return null;
      const r = Math.trunc(Number(args[0]));
      return Object.is(r, -0) ? 0 : r;
    }
    case 'POWER':
    case 'POW':
      if (args[0] === null || args[1] === null || args[0] === undefined || args[1] === undefined) return null;
      return Math.pow(Number(args[0]), Number(args[1]));
    case 'SQRT': {
      if (args[0] === null || args[0] === undefined) return null;
      const n = Number(args[0]);
      return n < 0 ? null : Math.sqrt(n);
    }
    case 'EXP':
      return args[0] === null || args[0] === undefined ? null : Math.exp(Number(args[0]));
    case 'LN': {
      if (args[0] === null || args[0] === undefined) return null;
      const n = Number(args[0]);
      return n <= 0 ? null : Math.log(n);
    }
    case 'LOG': {
      if (args[0] === null || args[0] === undefined) return null;
      if (args.length >= 2) {
        if (args[1] === null || args[1] === undefined) return null;
        const b = Number(args[0]);
        const x = Number(args[1]);
        return b <= 0 || b === 1 || x <= 0 ? null : Math.log(x) / Math.log(b);
      }
      const n = Number(args[0]);
      return n <= 0 ? null : Math.log10(n);
    }
    case 'LOG10': {
      if (args[0] === null || args[0] === undefined) return null;
      const n = Number(args[0]);
      return n <= 0 ? null : Math.log10(n);
    }
    case 'LOG2': {
      if (args[0] === null || args[0] === undefined) return null;
      const n = Number(args[0]);
      return n <= 0 ? null : Math.log2(n);
    }
    case 'SIN':
      return args[0] === null || args[0] === undefined ? null : Math.sin(Number(args[0]));
    case 'COS':
      return args[0] === null || args[0] === undefined ? null : Math.cos(Number(args[0]));
    case 'TAN':
      return args[0] === null || args[0] === undefined ? null : Math.tan(Number(args[0]));
    case 'PI':
      return Math.PI;
    case 'LOWER':
      return args[0] === null ? null : String(args[0]).toLowerCase();
    case 'UPPER':
      return args[0] === null ? null : String(args[0]).toUpperCase();
    case 'LENGTH':
      if (args[0] === null) return null;
      return args[0] instanceof Uint8Array ? args[0].byteLength : String(args[0]).length;
    case 'TRIM':
    case 'LTRIM':
    case 'RTRIM': {
      if (args[0] === null || args[0] === undefined) return null;
      const s = String(args[0]);
      const chars = args.length >= 2 ? args[1] : ' ';
      if (chars === null) return null;
      const charSet = new Set(String(chars));
      let lo = 0;
      let hi = s.length;
      if (fn !== 'RTRIM') {
        while (lo < hi && charSet.has(s[lo])) lo++;
      }
      if (fn !== 'LTRIM') {
        while (hi > lo && charSet.has(s[hi - 1])) hi--;
      }
      return s.slice(lo, hi);
    }
    case 'REPLACE': {
      if (args[0] === null || args[1] === null || args[2] === null || args[0] === undefined || args[1] === undefined || args[2] === undefined) {
        return null;
      }
      const s = String(args[0]);
      const target = String(args[1]);
      if (target === '') return s;
      return s.split(target).join(String(args[2]));
    }
    case 'INSTR': {
      if (args[0] === null || args[1] === null || args[0] === undefined || args[1] === undefined) return null;
      return String(args[0]).indexOf(String(args[1])) + 1;
    }
    case 'CHAR': {
      return args
        .filter((a) => a !== null && a !== undefined)
        .map((a) => String.fromCodePoint(Math.trunc(Number(a))))
        .join('');
    }
    case 'UNICODE': {
      if (args[0] === null || args[0] === undefined) return null;
      const s = String(args[0]);
      return s.length === 0 ? null : (s.codePointAt(0) ?? null);
    }
    case 'PRINTF':
    case 'FORMAT': {
      if (args[0] === null || args[0] === undefined) return null;
      const fmt = String(args[0]);
      let argIdx = 1;
      return fmt.replace(/%(%|([-+0 #]*)(\d*)(?:\.(\d+))?([sdifuxXc]))/g, (match, spec, flags = '', widthStr = '', precStr = '', type = '') => {
        if (spec === '%') return '%';
        const val = args[argIdx++];
        if (type === 's') {
          const s = val === null || val === undefined ? '' : String(val);
          return precStr ? s.slice(0, Number(precStr)) : s;
        }
        if (type === 'c') {
          return val === null || val === undefined ? '' : String(val).slice(0, 1);
        }
        const num = val === null || val === undefined ? 0 : Number(val);
        if (type === 'd' || type === 'i' || type === 'u') {
          const intVal = Math.trunc(num);
          const sign = intVal < 0 ? '-' : '';
          let digits = String(Math.abs(intVal));
          const width = widthStr ? Number(widthStr) : 0;
          const padChar = flags.includes('0') ? '0' : ' ';
          if (width > digits.length + sign.length) {
            if (padChar === '0') {
              digits = digits.padStart(width - sign.length, '0');
            } else {
              return (sign + digits).padStart(width, ' ');
            }
          }
          return sign + digits;
        }
        if (type === 'f') {
          const prec = precStr !== '' ? Number(precStr) : 6;
          return num.toFixed(prec);
        }
        if (type === 'x' || type === 'X') {
          const hex = Math.trunc(num).toString(16);
          return type === 'X' ? hex.toUpperCase() : hex;
        }
        return match;
      });
    }
    case 'SUBSTR':
    case 'SUBSTRING': {
      if (args[0] === null || args[0] === undefined) return null;
      const isBlob = args[0] instanceof Uint8Array;
      const totalLen = isBlob ? (args[0] as Uint8Array).length : String(args[0]).length;
      let start = Math.trunc(Number(args[1] ?? 1));
      let len = args[2] !== undefined && args[2] !== null ? Math.trunc(Number(args[2])) : undefined;
      if (start === 0) {
        if (len !== undefined) len = len >= 0 ? len - 1 : 0;
        start = 1;
      }
      let sliceStart = 0;
      let sliceEnd = totalLen;
      if (start > 0) {
        const idx = start - 1;
        if (len === undefined) {
          sliceStart = idx;
        } else if (len >= 0) {
          sliceStart = idx;
          sliceEnd = idx + len;
        } else {
          sliceStart = Math.max(0, idx + len);
          sliceEnd = idx;
        }
      } else {
        const idx = totalLen + start;
        if (len === undefined) {
          sliceStart = Math.max(0, idx);
        } else if (len >= 0) {
          const end = idx + len;
          if (end <= 0) {
            return isBlob ? new Uint8Array(0) : '';
          }
          sliceStart = Math.max(0, idx);
          sliceEnd = end;
        } else {
          sliceStart = Math.max(0, idx + len);
          sliceEnd = Math.max(0, idx);
        }
      }
      return isBlob ? (args[0] as Uint8Array).slice(sliceStart, sliceEnd) : String(args[0]).slice(sliceStart, sliceEnd);
    }
    case 'TYPEOF': {
      const v = args[0];
      if (v === null) return 'null';
      if (v instanceof Uint8Array) return 'blob';
      if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'real';
      return 'text';
    }
    case 'HEX': {
      const v = args[0];
      if (v === null || v === undefined) return '';
      if (v instanceof Uint8Array) return bytesToHex(v);
      return bytesToHex(UTF8_ENCODER.encode(String(v)));
    }
    case 'ZEROBLOB': {
      const len = Math.max(0, Math.trunc(Number(args[0] ?? 0)));
      return new Uint8Array(len);
    }
    case 'QUOTE': {
      const v = args[0];
      if (v === null || v === undefined) return 'NULL';
      if (v instanceof Uint8Array) return `X'${bytesToHex(v)}'`;
      if (typeof v === 'number') return String(v);
      return `'${String(v).replace(/'/g, "''")}'`;
    }
    case 'DATETIME':
      return evalSqliteDateTime(args[0] ?? null, args.slice(1));
    case 'DATE':
      return evalSqliteDate(args[0] ?? null, args.slice(1));
    case 'TIME':
      return evalSqliteTime(args[0] ?? null, args.slice(1));
    case 'UNIXEPOCH':
      return evalSqliteUnixEpoch(args[0] ?? null, args.slice(1));
    case 'JULIANDAY':
      return evalSqliteJulianDay(args[0] ?? null, args.slice(1));
    case 'STRFTIME':
      return evalSqliteStrftime(args[0] ?? null, args[1] ?? null, args.slice(2));
    case 'CURRENT_DATE':
      return evalSqliteDate('now');
    case 'CURRENT_TIME':
      return evalSqliteTime('now');
    case 'CURRENT_TIMESTAMP':
      return evalSqliteDateTime('now');
    default:
      throw new Error(`Unsupported SQL function: ${fn}`);
  }
}

function resolveColumnRef(
  table: string | undefined,
  name: string,
  sources: CompiledSource[],
  outputAliases?: Map<string, number>
): { kind: 'source'; srcIdx: number; colIdx: number } | { kind: 'output'; outIdx: number } | null {
  const colLower = name.toLowerCase();
  if (table) {
    const tblLower = table.toLowerCase();
    for (let s = 0; s < sources.length; s++) {
      if (sources[s].alias === tblLower || sources[s].tableName.toLowerCase() === tblLower) {
        const c = sources[s].colMap.get(colLower);
        if (c !== undefined) return { kind: 'source', srcIdx: s, colIdx: c };
      }
    }
    return null;
  }
  if (outputAliases) {
    const outIdx = outputAliases.get(colLower);
    if (outIdx !== undefined) return { kind: 'output', outIdx };
  }
  for (let s = 0; s < sources.length; s++) {
    const c = sources[s].colMap.get(colLower);
    if (c !== undefined) return { kind: 'source', srcIdx: s, colIdx: c };
  }
  return null;
}

function isConstantExpr(expr: Expr): boolean {
  switch (expr.kind) {
    case 'literal':
      return true;
    case 'column':
    case 'star':
    case 'subquery':
    case 'inSubquery':
    case 'exists':
      return false;
    case 'unary':
    case 'isNull':
    case 'cast':
      return isConstantExpr(expr.expr);
    case 'binary':
      return (
        isConstantExpr(expr.left) &&
        isConstantExpr(expr.right) &&
        (!expr.escape || isConstantExpr(expr.escape))
      );
    case 'between':
      return isConstantExpr(expr.expr) && isConstantExpr(expr.low) && isConstantExpr(expr.high);
    case 'inList':
      return isConstantExpr(expr.expr) && expr.list.every(isConstantExpr);
    case 'case':
      return (
        (!expr.baseExpr || isConstantExpr(expr.baseExpr)) &&
        expr.whens.every((w) => isConstantExpr(w.cond) && isConstantExpr(w.then)) &&
        (!expr.elseExpr || isConstantExpr(expr.elseExpr))
      );
    case 'rowValue':
      return expr.items.every(isConstantExpr);
    case 'collate':
      return isConstantExpr(expr.expr);
    case 'func':
      if (expr.over || expr.filter || isAggregateFunc(expr)) return false;
      return expr.args.every(isConstantExpr);
  }
}

function collectAggNodes(expr: Expr, out: AggExprNode[]): void {
  switch (expr.kind) {
    case 'func':
      if (isAggregateFunc(expr)) {
        out.push(expr);
        return;
      }
      for (const a of expr.args) collectAggNodes(a, out);
      if (expr.filter) collectAggNodes(expr.filter, out);
      if (expr.over) {
        for (const p of expr.over.partitionBy) collectAggNodes(p, out);
        for (const o of expr.over.orderBy) collectAggNodes(o.expr, out);
      }
      return;
    case 'binary':
      collectAggNodes(expr.left, out);
      collectAggNodes(expr.right, out);
      if (expr.escape) collectAggNodes(expr.escape, out);
      return;
    case 'between':
      collectAggNodes(expr.expr, out);
      collectAggNodes(expr.low, out);
      collectAggNodes(expr.high, out);
      return;
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'inSubquery':
      collectAggNodes(expr.expr, out);
      return;
    case 'inList':
      collectAggNodes(expr.expr, out);
      for (const item of expr.list) collectAggNodes(item, out);
      return;
    case 'case':
      if (expr.baseExpr) collectAggNodes(expr.baseExpr, out);
      for (const w of expr.whens) {
        collectAggNodes(w.cond, out);
        collectAggNodes(w.then, out);
      }
      if (expr.elseExpr) collectAggNodes(expr.elseExpr, out);
      return;
    case 'rowValue':
      for (const item of expr.items) collectAggNodes(item, out);
      return;
    case 'collate':
      collectAggNodes(expr.expr, out);
      return;
  }
}

function splitAndConjuncts(expr: Expr): Expr[] {
  if (expr.kind === 'binary' && expr.op === 'AND') {
    return [...splitAndConjuncts(expr.left), ...splitAndConjuncts(expr.right)];
  }
  return [expr];
}

function buildRowScope(
  sources: CompiledSource[],
  tuple: RowTuple,
  parentScope?: RowScope
): RowScope {
  const scope: RowScope = parentScope ? { ...parentScope } : {};
  const innerSet = new Set<string>();
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    const row = tuple[s];
    if (!row) continue;
    const cols = src.columns;
    for (let c = 0; c < cols.length; c++) {
      const colLower = cols[c].toLowerCase();
      const val = row[c];
      if (!innerSet.has(colLower)) {
        scope[colLower] = val;
        innerSet.add(colLower);
      }
      scope[`${src.alias}.${colLower}`] = val;
      const tblLower = src.tableName.toLowerCase();
      if (tblLower !== src.alias) {
        scope[`${tblLower}.${colLower}`] = val;
      }
    }
  }
  return scope;
}

function subqueryNeedsOuter(
  stmt: SelectStatement,
  outerSources: CompiledSource[],
  hasOuterScope: boolean
): boolean {
  if (hasOuterScope) return true;
  if (outerSources.length === 0) return false;

  const innerAliases = new Set<string>();
  if (stmt.from) {
    innerAliases.add((stmt.from.alias ?? stmt.from.name).toLowerCase());
    innerAliases.add(stmt.from.name.toLowerCase());
  }
  for (const j of stmt.joins) {
    innerAliases.add((j.table.alias ?? j.table.name).toLowerCase());
    innerAliases.add(j.table.name.toLowerCase());
  }

  const checkExpr = (e: Expr): boolean => {
    switch (e.kind) {
      case 'column': {
        if (e.table) {
          return !innerAliases.has(e.table.toLowerCase());
        }
        const colLower = e.name.toLowerCase();
        return outerSources.some((s) => s.colMap.has(colLower));
      }
      case 'unary':
      case 'isNull':
      case 'cast':
        return checkExpr(e.expr);
      case 'binary':
        return checkExpr(e.left) || checkExpr(e.right);
      case 'between':
        return checkExpr(e.expr) || checkExpr(e.low) || checkExpr(e.high);
      case 'inList':
        return checkExpr(e.expr) || e.list.some(checkExpr);
      case 'inSubquery':
        return checkExpr(e.expr) || checkStmt(e.query);
      case 'subquery':
      case 'exists':
        return checkStmt(e.query);
      case 'case':
        return (
          (e.baseExpr ? checkExpr(e.baseExpr) : false) ||
          e.whens.some((w) => checkExpr(w.cond) || checkExpr(w.then)) ||
          (e.elseExpr ? checkExpr(e.elseExpr) : false)
        );
      case 'rowValue':
        return e.items.some(checkExpr);
      case 'collate':
        return checkExpr(e.expr);
      case 'func':
        return (
          e.args.some(checkExpr) ||
          (e.filter ? checkExpr(e.filter) : false) ||
          (e.over ? e.over.partitionBy.some(checkExpr) || e.over.orderBy.some((o) => checkExpr(o.expr)) : false)
        );
      default:
        return false;
    }
  };

  const checkStmt = (s: SelectStatement): boolean => {
    if (s.from?.subquery && checkStmt(s.from.subquery)) return true;
    if (s.items.some((it) => checkExpr(it.expr))) return true;
    if (s.joins.some((j) => (j.table.subquery ? checkStmt(j.table.subquery) : false) || (j.on ? checkExpr(j.on) : false))) return true;
    if (s.where && checkExpr(s.where)) return true;
    if (s.groupBy.some(checkExpr)) return true;
    if (s.having && checkExpr(s.having)) return true;
    if (s.orderBy.some((o) => checkExpr(o.expr))) return true;
    if (s.unions?.some((u) => checkStmt(u.query))) return true;
    if (s.compounds?.some((c) => checkStmt(c.query))) return true;
    if (s.ctes?.defs.some((d) => checkStmt(d.query))) return true;
    return false;
  };

  return checkStmt(stmt);
}

function collectSubqueryCols(
  stmt: SelectStatement,
  outerSources: CompiledSource[],
  onCol: (ref: { srcIdx: number; colIdx: number }) => void
): void {
  if (outerSources.length === 0) return;
  const innerAliases = new Set<string>();
  if (stmt.from) {
    innerAliases.add((stmt.from.alias ?? stmt.from.name).toLowerCase());
    innerAliases.add(stmt.from.name.toLowerCase());
  }
  for (const j of stmt.joins) {
    innerAliases.add((j.table.alias ?? j.table.name).toLowerCase());
    innerAliases.add(j.table.name.toLowerCase());
  }
  const walkExpr = (e: Expr) => {
    switch (e.kind) {
      case 'column': {
        if (e.table && innerAliases.has(e.table.toLowerCase())) return;
        const ref = resolveColumnRef(e.table, e.name, outerSources);
        if (ref && ref.kind === 'source') onCol(ref);
        break;
      }
      case 'unary':
      case 'isNull':
      case 'cast':
        walkExpr(e.expr);
        break;
      case 'binary':
        walkExpr(e.left);
        walkExpr(e.right);
        break;
      case 'between':
        walkExpr(e.expr);
        walkExpr(e.low);
        walkExpr(e.high);
        break;
      case 'inList':
        walkExpr(e.expr);
        e.list.forEach(walkExpr);
        break;
      case 'inSubquery':
        walkExpr(e.expr);
        walkStmt(e.query);
        break;
      case 'subquery':
      case 'exists':
        walkStmt(e.query);
        break;
      case 'case':
        if (e.baseExpr) walkExpr(e.baseExpr);
        e.whens.forEach((w) => {
          walkExpr(w.cond);
          walkExpr(w.then);
        });
        if (e.elseExpr) walkExpr(e.elseExpr);
        break;
      case 'rowValue':
        e.items.forEach(walkExpr);
        break;
      case 'collate':
        walkExpr(e.expr);
        break;
      case 'func':
        e.args.forEach(walkExpr);
        if (e.filter) walkExpr(e.filter);
        if (e.over) {
          e.over.partitionBy.forEach(walkExpr);
          e.over.orderBy.forEach((o) => walkExpr(o.expr));
        }
        break;
    }
  };
  const walkStmt = (s: SelectStatement) => {
    if (s.from?.subquery) walkStmt(s.from.subquery);
    s.items.forEach((it) => walkExpr(it.expr));
    s.joins.forEach((j) => {
      if (j.table.subquery) walkStmt(j.table.subquery);
      if (j.on) walkExpr(j.on);
    });
    if (s.where) walkExpr(s.where);
    s.groupBy.forEach(walkExpr);
    if (s.having) walkExpr(s.having);
    s.orderBy.forEach((o) => walkExpr(o.expr));
    s.unions?.forEach((u) => walkStmt(u.query));
    s.compounds?.forEach((c) => walkStmt(c.query));
    s.ctes?.defs.forEach((d) => walkStmt(d.query));
  };
  walkStmt(stmt);
}

function collectExprSources(expr: Expr, sources: CompiledSource[], out = new Set<number>()): Set<number> {
  switch (expr.kind) {
    case 'column': {
      const ref = resolveColumnRef(expr.table, expr.name, sources);
      if (ref && ref.kind === 'source') out.add(ref.srcIdx);
      else out.add(-1);
      break;
    }
    case 'unary':
    case 'isNull':
    case 'cast':
      collectExprSources(expr.expr, sources, out);
      break;
    case 'inSubquery':
      collectExprSources(expr.expr, sources, out);
      if (subqueryNeedsOuter(expr.query, sources, false)) out.add(-1);
      break;
    case 'subquery':
    case 'exists':
      if (subqueryNeedsOuter(expr.query, sources, false)) out.add(-1);
      break;
    case 'binary':
      collectExprSources(expr.left, sources, out);
      collectExprSources(expr.right, sources, out);
      if (expr.escape) collectExprSources(expr.escape, sources, out);
      break;
    case 'between':
      collectExprSources(expr.expr, sources, out);
      collectExprSources(expr.low, sources, out);
      collectExprSources(expr.high, sources, out);
      break;
    case 'inList':
      collectExprSources(expr.expr, sources, out);
      for (const item of expr.list) collectExprSources(item, sources, out);
      break;
    case 'case':
      if (expr.baseExpr) collectExprSources(expr.baseExpr, sources, out);
      for (const w of expr.whens) {
        collectExprSources(w.cond, sources, out);
        collectExprSources(w.then, sources, out);
      }
      if (expr.elseExpr) collectExprSources(expr.elseExpr, sources, out);
      break;
    case 'rowValue':
      for (const it of expr.items) collectExprSources(it, sources, out);
      break;
    case 'collate':
      collectExprSources(expr.expr, sources, out);
      break;
    case 'func':
      for (const a of expr.args) collectExprSources(a, sources, out);
      if (expr.filter) collectExprSources(expr.filter, sources, out);
      if (expr.over) {
        for (const p of expr.over.partitionBy) collectExprSources(p, sources, out);
        for (const o of expr.over.orderBy) collectExprSources(o.expr, sources, out);
      }
      break;
  }
  return out;
}

type RowNumFn = (row: CellValue[]) => number | null;

function compileRowArithNode(expr: Expr, srcIdx: number, sources: CompiledSource[]): RowNumFn | null {
  if (expr.kind === 'literal') {
    if (typeof expr.value !== 'number') return null;
    const v = expr.value;
    return () => v;
  }
  if (expr.kind === 'column') {
    const ref = resolveColumnRef(expr.table, expr.name, sources);
    if (!ref || ref.kind !== 'source' || ref.srcIdx !== srcIdx) return null;
    const ci = ref.colIdx;
    return (row) => {
      const v = row[ci];
      return v === null ? null : (v as number);
    };
  }
  if (expr.kind === 'unary' && (expr.op === '-' || expr.op === '+')) {
    const inner = compileRowArithNode(expr.expr, srcIdx, sources);
    if (!inner) return null;
    if (expr.op === '+') return inner;
    return (row) => {
      const v = inner(row);
      return v === null ? null : -v;
    };
  }
  if (expr.kind === 'binary' && (expr.op === '+' || expr.op === '-' || expr.op === '*' || expr.op === '/')) {
    const op = expr.op;
    // Ultra-fast pattern: (((colA * colB) * (k - colC)) / k1) * k2
    if (
      op === '*' &&
      expr.right.kind === 'literal' &&
      typeof expr.right.value === 'number' &&
      expr.left.kind === 'binary' &&
      expr.left.op === '/' &&
      expr.left.right.kind === 'literal' &&
      typeof expr.left.right.value === 'number' &&
      expr.left.right.value !== 0
    ) {
      const k2 = expr.right.value;
      const invK1 = 1 / expr.left.right.value;
      const inner = compileRowArithNode(expr.left.left, srcIdx, sources);
      if (inner) {
        return (row) => {
          const v = inner(row);
          return v === null ? null : (v * invK1) * k2;
        };
      }
    }
    // Ultra-fast pattern: (colA * colB) * (k - colC)
    if (
      op === '*' &&
      expr.left.kind === 'binary' &&
      expr.left.op === '*' &&
      expr.left.left.kind === 'column' &&
      expr.left.right.kind === 'column' &&
      expr.right.kind === 'binary' &&
      expr.right.op === '-' &&
      expr.right.left.kind === 'literal' &&
      typeof expr.right.left.value === 'number' &&
      expr.right.right.kind === 'column'
    ) {
      const rA = resolveColumnRef(expr.left.left.table, expr.left.left.name, sources);
      const rB = resolveColumnRef(expr.left.right.table, expr.left.right.name, sources);
      const rC = resolveColumnRef(expr.right.right.table, expr.right.right.name, sources);
      if (
        rA?.kind === 'source' && rA.srcIdx === srcIdx &&
        rB?.kind === 'source' && rB.srcIdx === srcIdx &&
        rC?.kind === 'source' && rC.srcIdx === srcIdx
      ) {
        const cA = rA.colIdx, cB = rB.colIdx, cC = rC.colIdx, k = expr.right.left.value;
        return (row) => {
          const a = row[cA]; const b = row[cB]; const c = row[cC];
          return a === null || b === null || c === null
            ? null
            : (a as number) * (b as number) * (k - (c as number));
        };
      }
    }
    const lFn = compileRowArithNode(expr.left, srcIdx, sources);
    const rFn = compileRowArithNode(expr.right, srcIdx, sources);
    if (!lFn || !rFn) return null;
    if (op === '+') return (row) => { const l = lFn(row); const r = rFn(row); return l === null || r === null ? null : l + r; };
    if (op === '-') return (row) => { const l = lFn(row); const r = rFn(row); return l === null || r === null ? null : l - r; };
    if (op === '*') return (row) => { const l = lFn(row); const r = rFn(row); return l === null || r === null ? null : l * r; };
    return (row) => { const l = lFn(row); const r = rFn(row); return l === null || r === null || r === 0 ? null : l / r; };
  }
  return null;
}

function tryCompileSingleSourceRowArith(
  expr: Expr,
  sources: CompiledSource[]
): { srcIdx: number; rowFn: RowNumFn } | null {
  if (expr.kind !== 'binary' || !['+', '-', '*', '/'].includes(expr.op)) return null;
  const refs = collectExprSources(expr, sources);
  if (refs.size !== 1) return null;
  const [srcIdx] = refs;
  if (srcIdx < 0) return null;
  const rowFn = compileRowArithNode(expr, srcIdx, sources);
  if (!rowFn) return null;
  return { srcIdx, rowFn };
}

function compileTupleExpr(
  expr: Expr,
  sources: CompiledSource[],
  outputAliases?: Map<string, number>,
  aggSlotMap?: Map<AggExprNode, number>,
  execSubquery?: SubqueryExecutor,
  outerScope?: RowScope,
  winSlotMap?: Map<WinExprNode, number>
): CompiledExprFn {
  if (isConstantExpr(expr)) {
    const constVal = evalExpr(expr, {}, undefined, execSubquery);
    return () => constVal;
  }

  switch (expr.kind) {
    case 'literal': {
      const v = expr.value;
      return () => v;
    }

    case 'star':
      return () => 1;

    case 'subquery': {
      if (!execSubquery) return () => null;
      if (subqueryNeedsOuter(expr.query, sources, !!outerScope)) {
        const q = expr.query;
        return (t) => {
          const scope = buildRowScope(sources, t, outerScope);
          const res = execSubquery(q, scope);
          return res.values[0]?.[0] ?? null;
        };
      }
      const res = execSubquery(expr.query, outerScope);
      const val = res.values[0]?.[0] ?? null;
      return () => val;
    }

    case 'exists': {
      if (!execSubquery) return () => 0;
      if (subqueryNeedsOuter(expr.query, sources, !!outerScope)) {
        const q = expr.query;
        return (t) => {
          const scope = buildRowScope(sources, t, outerScope);
          const res = execSubquery(q, scope);
          return res.values.length > 0 ? 1 : 0;
        };
      }
      const res = execSubquery(expr.query, outerScope);
      const val = res.values.length > 0 ? 1 : 0;
      return () => val;
    }

    case 'inSubquery': {
      const neg = expr.negated;
      if (!execSubquery) return () => (neg ? 1 : 0);
      if (expr.expr.kind === 'rowValue') {
        const lhsFns = expr.expr.items.map((it) =>
          compileTupleExpr(it, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
        );
        const lhsCollations = expr.expr.items.map((it) => getExprCollation(it, sources) ?? 'BINARY');
        if (subqueryNeedsOuter(expr.query, sources, !!outerScope)) {
          const q = expr.query;
          return (t, o, a) => {
            const scope = buildRowScope(sources, t, outerScope);
            const res = execSubquery(q, scope);
            if (res.values.length === 0) return neg ? 1 : 0;
            const lhs = lhsFns.map((fn) => fn(t, o, a));
            let hasNull = false;
            for (let i = 0; i < res.values.length; i++) {
              const cmp = evalRowValueCompare('=', lhs, res.values[i], lhsCollations);
              if (cmp === 1) return neg ? 0 : 1;
              if (cmp === null) hasNull = true;
            }
            if (hasNull) return null;
            return neg ? 1 : 0;
          };
        }
        const res = execSubquery(expr.query, outerScope);
        if (res.values.length === 0) return () => (neg ? 1 : 0);
        return (t, o, a) => {
          const lhs = lhsFns.map((fn) => fn(t, o, a));
          let hasNull = false;
          for (let i = 0; i < res.values.length; i++) {
            const cmp = evalRowValueCompare('=', lhs, res.values[i], lhsCollations);
            if (cmp === 1) return neg ? 0 : 1;
            if (cmp === null) hasNull = true;
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const valFn = compileTupleExpr(expr.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const valCollation = getExprCollation(expr.expr, sources) ?? 'BINARY';
      if (subqueryNeedsOuter(expr.query, sources, !!outerScope)) {
        const q = expr.query;
        return (t, o, a) => {
          const scope = buildRowScope(sources, t, outerScope);
          const res = execSubquery(q, scope);
          if (res.values.length === 0) return neg ? 1 : 0;
          const v = valFn(t, o, a);
          if (v === null) return null;
          let hasNull = false;
          for (let i = 0; i < res.values.length; i++) {
            const cv = res.values[i][0];
            if (cv === null || cv === undefined) {
              hasNull = true;
            } else if (compareValues(v, cv, valCollation) === 0) {
              return neg ? 0 : 1;
            }
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const res = execSubquery(expr.query, outerScope);
      if (res.values.length === 0) return () => (neg ? 1 : 0);
      if (valCollation !== 'BINARY') {
        const vals = res.values.map((r) => r[0]);
        return (t, o, a) => {
          const v = valFn(t, o, a);
          if (v === null) return null;
          let hasNull = false;
          for (let i = 0; i < vals.length; i++) {
            const cv = vals[i];
            if (cv === null || cv === undefined) hasNull = true;
            else if (compareValues(v, cv, valCollation) === 0) return neg ? 0 : 1;
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const valueSet = new Set<CellValue>();
      let hasNull = false;
      for (let i = 0; i < res.values.length; i++) {
        const cv = res.values[i][0];
        if (cv === null || cv === undefined) hasNull = true;
        else valueSet.add(cv);
      }
      return (t, o, a) => {
        const v = valFn(t, o, a);
        if (v === null) return null;
        if (valueSet.has(v)) return neg ? 0 : 1;
        if (hasNull) return null;
        return neg ? 1 : 0;
      };
    }

    case 'column': {
      const ref = resolveColumnRef(expr.table, expr.name, sources, outputAliases);
      if (!ref) {
        if (outerScope) {
          const outerVal = lookupColumn(outerScope, expr.table, expr.name);
          return () => outerVal;
        }
        return () => null;
      }
      if (ref.kind === 'output') {
        const oi = ref.outIdx;
        return (_t, outVals) => (outVals ? outVals[oi] : null);
      }
      const si = ref.srcIdx;
      const ci = ref.colIdx;
      return (tuple) => {
        const row = tuple[si];
        return row !== null ? row[ci] : null;
      };
    }

    case 'unary': {
      const inner = compileTupleExpr(expr.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      if (expr.op === 'NOT') {
        return (t, o, a) => {
          const v = inner(t, o, a);
          return v === null ? null : isTruthy(v) ? 0 : 1;
        };
      }
      if (expr.op === '~') {
        return (t, o, a) => {
          const v = inner(t, o, a);
          return v === null ? null : fromInt64(~toInt64(v));
        };
      }
      const isNeg = expr.op === '-';
      return (t, o, a) => {
        const v = inner(t, o, a);
        if (v === null) return null;
        const num = Number(v);
        return isNeg ? -num : num;
      };
    }

    case 'isNull': {
      const inner = compileTupleExpr(expr.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const neg = expr.negated;
      return (t, o, a) => {
        const isN = inner(t, o, a) === null;
        return (neg ? !isN : isN) ? 1 : 0;
      };
    }

    case 'between': {
      const valFn = compileTupleExpr(expr.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const loFn = compileTupleExpr(expr.low, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const hiFn = compileTupleExpr(expr.high, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const loCollation = resolveComparisonCollation(expr.expr, expr.low, sources);
      const hiCollation = resolveComparisonCollation(expr.expr, expr.high, sources);
      const neg = expr.negated;
      return (t, o, a) => {
        const v = valFn(t, o, a);
        const lo = loFn(t, o, a);
        const hi = hiFn(t, o, a);
        if (v === null || lo === null || hi === null) return null;
        const inRange = compareValues(v, lo, loCollation) >= 0 && compareValues(v, hi, hiCollation) <= 0;
        return (neg ? !inRange : inRange) ? 1 : 0;
      };
    }

    case 'inList': {
      const neg = expr.negated;
      if (expr.expr.kind === 'rowValue') {
        const lhsFns = expr.expr.items.map((it) =>
          compileTupleExpr(it, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
        );
        const listTupleFns = expr.list.map((cand) => {
          if (cand.kind === 'rowValue') {
            const cFns = cand.items.map((it) =>
              compileTupleExpr(it, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
            );
            return (t: RowTuple, o?: CellValue[], a?: CellValue[]) => cFns.map((fn) => fn(t, o, a));
          }
          const fn = compileTupleExpr(cand, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
          return (t: RowTuple, o?: CellValue[], a?: CellValue[]) => [fn(t, o, a)];
        });
        const lhsCollations = expr.expr.items.map((it) => getExprCollation(it, sources) ?? 'BINARY');
        if (listTupleFns.length === 0) return () => (neg ? 1 : 0);
        return (t, o, a) => {
          const lhs = lhsFns.map((fn) => fn(t, o, a));
          let hasNull = false;
          for (let i = 0; i < listTupleFns.length; i++) {
            const cmp = evalRowValueCompare('=', lhs, listTupleFns[i](t, o, a), lhsCollations);
            if (cmp === 1) return neg ? 0 : 1;
            if (cmp === null) hasNull = true;
          }
          if (hasNull) return null;
          return neg ? 1 : 0;
        };
      }
      const valFn = compileTupleExpr(expr.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const listFns = expr.list.map((i) => ({
        fn: compileTupleExpr(i, sources, outputAliases, aggSlotMap, execSubquery, outerScope),
        collation: resolveComparisonCollation(expr.expr, i, sources),
      }));
      if (listFns.length === 0) return () => (neg ? 1 : 0);
      return (t, o, a) => {
        const v = valFn(t, o, a);
        if (v === null) return null;
        let hasNull = false;
        for (let i = 0; i < listFns.length; i++) {
          const iv = listFns[i].fn(t, o, a);
          if (iv === null) {
            hasNull = true;
          } else if (compareValues(v, iv, listFns[i].collation) === 0) {
            return neg ? 0 : 1;
          }
        }
        if (hasNull) return null;
        return neg ? 1 : 0;
      };
    }

    case 'binary': {
      const op = expr.op;
      if (expr.left.kind === 'rowValue' || expr.right.kind === 'rowValue') {
        const compileTupleSide = (side: Expr): ((t: RowTuple, o?: CellValue[], a?: CellValue[]) => CellValue[]) => {
          if (side.kind === 'rowValue') {
            const fns = side.items.map((it) =>
              compileTupleExpr(it, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
            );
            return (t, o, a) => fns.map((fn) => fn(t, o, a));
          }
          if (side.kind === 'subquery' && execSubquery) {
            const q = side.query;
            const width = expr.left.kind === 'rowValue' ? expr.left.items.length : (expr.right.kind === 'rowValue' ? expr.right.items.length : 1);
            if (subqueryNeedsOuter(q, sources, !!outerScope)) {
              return (t) => {
                const scope = buildRowScope(sources, t, outerScope);
                const res = execSubquery(q, scope);
                return res.values[0] ?? new Array(width).fill(null);
              };
            }
            const res = execSubquery(q, outerScope);
            const rowVals = res.values[0] ?? new Array(width).fill(null);
            return () => rowVals;
          }
          const fn = compileTupleExpr(side, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
          return (t, o, a) => [fn(t, o, a)];
        };
        const leftTupleFn = compileTupleSide(expr.left);
        const rightTupleFn = compileTupleSide(expr.right);
        const leftItems = expr.left.kind === 'rowValue' ? expr.left.items : [expr.left];
        const rightItems = expr.right.kind === 'rowValue' ? expr.right.items : [expr.right];
        const collations = leftItems.map((li, idx) =>
          resolveComparisonCollation(li, rightItems[idx] ?? li, sources)
        );
        return (t, o, a) => evalRowValueCompare(op, leftTupleFn(t, o, a), rightTupleFn(t, o, a), collations);
      }
      const leftFn = compileTupleExpr(expr.left, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const rightFn = compileTupleExpr(expr.right, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      if (op === 'AND') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          if (l !== null && !isTruthy(l)) return 0;
          const r = rightFn(t, o, a);
          if (r !== null && !isTruthy(r)) return 0;
          if (l === null || r === null) return null;
          return 1;
        };
      }
      if (op === 'OR') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          if (isTruthy(l)) return 1;
          const r = rightFn(t, o, a);
          if (isTruthy(r)) return 1;
          if (l === null || r === null) return null;
          return 0;
        };
      }
      if (op === 'LIKE' || op === 'NOT LIKE') {
        const escapeFn = expr.escape
          ? compileTupleExpr(expr.escape, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
          : null;
        const negated = op === 'NOT LIKE';
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          const esc = escapeFn ? escapeFn(t, o, a) : undefined;
          if (escapeFn && esc === null) return null;
          const matched = likeMatch(l, r, esc);
          return (negated ? !matched : matched) ? 1 : 0;
        };
      }
      if (op === 'GLOB' || op === 'NOT GLOB') {
        const negated = op === 'NOT GLOB';
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          const matched = globMatch(l, r);
          return (negated ? !matched : matched) ? 1 : 0;
        };
      }
      if (op === 'REGEXP' || op === 'NOT REGEXP') {
        const negated = op === 'NOT REGEXP';
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          const matched = new RegExp(String(r)).test(String(l));
          return (negated ? !matched : matched) ? 1 : 0;
        };
      }
      if (op === '||') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          return l === null || r === null ? null : `${l}${r}`;
        };
      }
      if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
        if (!outputAliases) {
          const singleArith = tryCompileSingleSourceRowArith(expr, sources);
          if (singleArith) {
            const si = singleArith.srcIdx;
            const rFn = singleArith.rowFn;
            return (t) => {
              const row = t[si];
              return row === null ? null : rFn(row);
            };
          }
        }
        const lColRef =
          expr.left.kind === 'column'
            ? resolveColumnRef(expr.left.table, expr.left.name, sources, outputAliases)
            : null;
        const rColRef =
          expr.right.kind === 'column'
            ? resolveColumnRef(expr.right.table, expr.right.name, sources, outputAliases)
            : null;

        // Fast path: col op col (e.g. UnitPrice * Quantity)
        if (lColRef?.kind === 'source' && rColRef?.kind === 'source') {
          const ls = lColRef.srcIdx, lc = lColRef.colIdx;
          const rs = rColRef.srcIdx, rc = rColRef.colIdx;
          if (op === '*') {
            return (t) => {
              const lr = t[ls]; const rr = t[rs];
              if (lr === null || rr === null) return null;
              const l = lr[lc]; const r = rr[rc];
              return l === null || r === null ? null : (l as number) * (r as number);
            };
          }
          if (op === '+') {
            return (t) => {
              const lr = t[ls]; const rr = t[rs];
              if (lr === null || rr === null) return null;
              const l = lr[lc]; const r = rr[rc];
              return l === null || r === null ? null : Number(l) + Number(r);
            };
          }
          if (op === '-') {
            return (t) => {
              const lr = t[ls]; const rr = t[rs];
              if (lr === null || rr === null) return null;
              const l = lr[lc]; const r = rr[rc];
              return l === null || r === null ? null : (l as number) - (r as number);
            };
          }
        }

        // Fast path: literalNum op col (e.g. 1 - Discount)
        if (
          expr.left.kind === 'literal' &&
          typeof expr.left.value === 'number' &&
          rColRef?.kind === 'source'
        ) {
          const lv = expr.left.value;
          const rs = rColRef.srcIdx, rc = rColRef.colIdx;
          if (op === '-') {
            return (t) => {
              const rr = t[rs];
              if (rr === null) return null;
              const r = rr[rc];
              return r === null ? null : lv - (r as number);
            };
          }
          if (op === '*') {
            return (t) => {
              const rr = t[rs];
              if (rr === null) return null;
              const r = rr[rc];
              return r === null ? null : lv * (r as number);
            };
          }
        }

        // Fast path: expr op literalNum (e.g. expr / 100, expr * 100)
        if (expr.right.kind === 'literal' && typeof expr.right.value === 'number') {
          const rv = expr.right.value;
          if (op === '*') {
            return (t, o, a) => {
              const l = leftFn(t, o, a);
              return l === null ? null : (l as number) * rv;
            };
          }
          if (op === '/') {
            if (rv === 0) return () => null;
            const inv = 1 / rv;
            return (t, o, a) => {
              const l = leftFn(t, o, a);
              return l === null ? null : (l as number) * inv;
            };
          }
        }

        if (op === '+') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            return l === null || r === null ? null : Number(l) + Number(r);
          };
        }
        if (op === '-') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            return l === null || r === null ? null : Number(l) - Number(r);
          };
        }
        if (op === '*') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            return l === null || r === null ? null : Number(l) * Number(r);
          };
        }
        if (op === '/') {
          return (t, o, a) => {
            const l = leftFn(t, o, a);
            const r = rightFn(t, o, a);
            if (l === null || r === null) return null;
            const rn = Number(r);
            return rn === 0 ? null : Number(l) / rn;
          };
        }
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          const rn = Number(r);
          return rn === 0 ? null : Number(l) % rn;
        };
      }
      const cmpCollation = resolveComparisonCollation(expr.left, expr.right, sources);
      if (op === 'IS' || op === 'IS NOT') {
        const neg = op === 'IS NOT';
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          const eq = (l === null && r === null) || (l !== null && r !== null && compareValues(l, r, cmpCollation) === 0);
          return (neg ? !eq : eq) ? 1 : 0;
        };
      }
      if (op === '&' || op === '|' || op === '<<' || op === '>>') {
        return (t, o, a) => {
          const l = leftFn(t, o, a);
          const r = rightFn(t, o, a);
          if (l === null || r === null) return null;
          if (op === '&') return fromInt64(toInt64(l) & toInt64(r));
          if (op === '|') return fromInt64(toInt64(l) | toInt64(r));
          if (op === '<<') return sqliteBitShiftLeft(l, r);
          return sqliteBitShiftRight(l, r);
        };
      }
      return (t, o, a) => {
        const l = leftFn(t, o, a);
        const r = rightFn(t, o, a);
        if (l === null || r === null) return null;
        const cmp = compareValues(l, r, cmpCollation);
        switch (op) {
          case '=': return cmp === 0 ? 1 : 0;
          case '!=':
          case '<>': return cmp !== 0 ? 1 : 0;
          case '<': return cmp < 0 ? 1 : 0;
          case '<=': return cmp <= 0 ? 1 : 0;
          case '>': return cmp > 0 ? 1 : 0;
          case '>=': return cmp >= 0 ? 1 : 0;
          default: return null;
        }
      };
    }

    case 'collate': {
      return compileTupleExpr(expr.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
    }

    case 'rowValue': {
      const fns = expr.items.map((it) =>
        compileTupleExpr(it, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
      );
      return (t, o, a) => (fns.length > 0 ? fns[0](t, o, a) : null);
    }

    case 'cast': {
      const inner = compileTupleExpr(expr.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope);
      const target = expr.targetType;
      return (t, o, a) => castSqliteValue(inner(t, o, a), target);
    }

    case 'case': {
      const baseFn = expr.baseExpr
        ? compileTupleExpr(expr.baseExpr, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
        : null;
      const baseCollation = expr.baseExpr ? getExprCollation(expr.baseExpr, sources) : undefined;
      const whens = expr.whens.map((w) => ({
        cond: compileTupleExpr(w.cond, sources, outputAliases, aggSlotMap, execSubquery, outerScope),
        then: compileTupleExpr(w.then, sources, outputAliases, aggSlotMap, execSubquery, outerScope),
        collation: baseCollation ?? getExprCollation(w.cond, sources) ?? 'BINARY',
      }));
      const elseFn = expr.elseExpr
        ? compileTupleExpr(expr.elseExpr, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
        : null;
      if (baseFn) {
        return (t, o, a) => {
          const baseVal = baseFn(t, o, a);
          if (baseVal !== null) {
            for (let i = 0; i < whens.length; i++) {
              const wVal = whens[i].cond(t, o, a);
              if (wVal !== null && compareValues(baseVal, wVal, whens[i].collation) === 0) {
                return whens[i].then(t, o, a);
              }
            }
          }
          return elseFn ? elseFn(t, o, a) : null;
        };
      }
      return (t, o, a) => {
        for (let i = 0; i < whens.length; i++) {
          if (isTruthy(whens[i].cond(t, o, a))) return whens[i].then(t, o, a);
        }
        return elseFn ? elseFn(t, o, a) : null;
      };
    }

    case 'func': {
      if (expr.over) {
        const slot = winSlotMap?.get(expr as WinExprNode);
        if (slot !== undefined) {
          return (_t, _o, _a, winVals) => (winVals ? winVals[slot] : null);
        }
        return () => null;
      }
      if (isAggregateFunc(expr)) {
        const slot = aggSlotMap?.get(expr);
        if (slot !== undefined) {
          return (_t, _o, aggVals) => (aggVals ? aggVals[slot] : null);
        }
        return () => null;
      }
      const fn = expr.name;
      const argFns = expr.args.map((arg) =>
        compileTupleExpr(arg, sources, outputAliases, aggSlotMap, execSubquery, outerScope, winSlotMap)
      );
      return (t, o, a, w) => evalScalarFunc(fn, argFns.map((f) => f(t, o, a, w)));
    }
  }
}

type WinExprNode = Extract<Expr, { kind: 'func' }> & { over: WindowSpec };

function hasWindowFunc(expr: Expr): boolean {
  switch (expr.kind) {
    case 'func':
      if (expr.over) return true;
      return expr.args.some(hasWindowFunc);
    case 'binary':
      return hasWindowFunc(expr.left) || hasWindowFunc(expr.right) || (expr.escape ? hasWindowFunc(expr.escape) : false);
    case 'between':
      return hasWindowFunc(expr.expr) || hasWindowFunc(expr.low) || hasWindowFunc(expr.high);
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'collate':
    case 'inSubquery':
      return hasWindowFunc(expr.expr);
    case 'inList':
      return hasWindowFunc(expr.expr) || expr.list.some(hasWindowFunc);
    case 'rowValue':
      return expr.items.some(hasWindowFunc);
    case 'case':
      return (
        (expr.baseExpr ? hasWindowFunc(expr.baseExpr) : false) ||
        expr.whens.some((w) => hasWindowFunc(w.cond) || hasWindowFunc(w.then)) ||
        (expr.elseExpr ? hasWindowFunc(expr.elseExpr) : false)
      );
    default:
      return false;
  }
}

function collectWinNodes(expr: Expr, out: WinExprNode[]): void {
  switch (expr.kind) {
    case 'func':
      if (expr.over) {
        out.push(expr as WinExprNode);
        return;
      }
      for (const a of expr.args) collectWinNodes(a, out);
      return;
    case 'binary':
      collectWinNodes(expr.left, out);
      collectWinNodes(expr.right, out);
      if (expr.escape) collectWinNodes(expr.escape, out);
      return;
    case 'between':
      collectWinNodes(expr.expr, out);
      collectWinNodes(expr.low, out);
      collectWinNodes(expr.high, out);
      return;
    case 'unary':
    case 'isNull':
    case 'cast':
    case 'collate':
    case 'inSubquery':
      collectWinNodes(expr.expr, out);
      return;
    case 'inList':
      collectWinNodes(expr.expr, out);
      for (const item of expr.list) collectWinNodes(item, out);
      return;
    case 'rowValue':
      for (const item of expr.items) collectWinNodes(item, out);
      return;
    case 'case':
      if (expr.baseExpr) collectWinNodes(expr.baseExpr, out);
      for (const w of expr.whens) {
        collectWinNodes(w.cond, out);
        collectWinNodes(w.then, out);
      }
      if (expr.elseExpr) collectWinNodes(expr.elseExpr, out);
      return;
  }
}

function evaluateWindowNodes(
  winNodes: WinExprNode[],
  namedWindows: Map<string, WindowSpec> | undefined,
  rows: { tuple: RowTuple; aggVals?: CellValue[] }[],
  sources: CompiledSource[],
  execSubquery: SubqueryExecutor,
  outerScope?: RowScope
): CellValue[][] {
  const numRows = rows.length;
  const numWins = winNodes.length;
  const out: CellValue[][] = Array.from({ length: numRows }, () => new Array<CellValue>(numWins).fill(null));
  if (numRows === 0 || numWins === 0) return out;

  for (let wIdx = 0; wIdx < numWins; wIdx++) {
    const node = winNodes[wIdx];
    let spec = node.over;
    if (spec.refName) {
      const base = namedWindows?.get(spec.refName.toLowerCase());
      if (!base) throw new Error(`no such window: ${spec.refName}`);
      spec = {
        partitionBy: spec.partitionBy.length > 0 ? spec.partitionBy : base.partitionBy,
        orderBy: spec.orderBy.length > 0 ? spec.orderBy : base.orderBy,
        frame: spec.frame ?? base.frame,
      };
    }

    const partFns = spec.partitionBy.map((e) =>
      compileTupleExpr(e, sources, undefined, undefined, execSubquery, outerScope)
    );
    const ordSpecs = spec.orderBy.map((ord) => ({
      fn: compileTupleExpr(ord.expr, sources, undefined, undefined, execSubquery, outerScope),
      direction: ord.direction,
      collation: (ord.collation ?? (ord.nocase ? 'NOCASE' : getExprCollation(ord.expr, sources) ?? 'BINARY')) as CollationName,
    }));

    // Group row indices into partitions
    const partitions = new Map<string, number[]>();
    for (let r = 0; r < numRows; r++) {
      let key = '';
      if (partFns.length > 0) {
        const entry = rows[r];
        key = partFns
          .map((fn) => {
            const v = fn(entry.tuple, undefined, entry.aggVals);
            return v === null ? 'N' : v instanceof Uint8Array ? 'B:' + bytesToHex(v) : typeof v + ':' + String(v);
          })
          .join('\0');
      }
      let bucket = partitions.get(key);
      if (!bucket) {
        bucket = [];
        partitions.set(key, bucket);
      }
      bucket.push(r);
    }

    const arg0Fn =
      node.args.length > 0 && node.args[0].kind !== 'star'
        ? compileTupleExpr(node.args[0], sources, undefined, undefined, execSubquery, outerScope)
        : null;
    const arg1Fn =
      node.args.length > 1
        ? compileTupleExpr(node.args[1], sources, undefined, undefined, execSubquery, outerScope)
        : null;
    const arg2Fn =
      node.args.length > 2
        ? compileTupleExpr(node.args[2], sources, undefined, undefined, execSubquery, outerScope)
        : null;

    const fnName = node.name;
    const hasOrderBy = ordSpecs.length > 0;
    const effectiveFrame =
      spec.frame ??
      (hasOrderBy
        ? { mode: 'RANGE' as const, start: { type: 'UNBOUNDED_PRECEDING' as const }, end: { type: 'CURRENT_ROW' as const } }
        : { mode: 'ROWS' as const, start: { type: 'UNBOUNDED_PRECEDING' as const }, end: { type: 'UNBOUNDED_FOLLOWING' as const } });

    for (const partIndices of partitions.values()) {
      const partLen = partIndices.length;
      const ordKeys: CellValue[][] = new Array(partLen);
      if (hasOrderBy) {
        const withKeys = partIndices.map((rowIdx) => {
          const entry = rows[rowIdx];
          return {
            rowIdx,
            keys: ordSpecs.map((o) => o.fn(entry.tuple, undefined, entry.aggVals)),
          };
        });
        withKeys.sort((a, b) => {
          for (let i = 0; i < ordSpecs.length; i++) {
            const cmp = compareValues(a.keys[i], b.keys[i], ordSpecs[i].collation);
            if (cmp !== 0) return ordSpecs[i].direction === 'DESC' ? -cmp : cmp;
          }
          return a.rowIdx - b.rowIdx;
        });
        for (let p = 0; p < partLen; p++) {
          partIndices[p] = withKeys[p].rowIdx;
          ordKeys[p] = withKeys[p].keys;
        }
      }

      const keysEqual = (p1: number, p2: number): boolean => {
        if (!hasOrderBy) return true;
        const k1 = ordKeys[p1];
        const k2 = ordKeys[p2];
        for (let i = 0; i < ordSpecs.length; i++) {
          if (compareValues(k1[i], k2[i], ordSpecs[i].collation) !== 0) return false;
        }
        return true;
      };

      const arg0Vals: CellValue[] | null = arg0Fn
        ? partIndices.map((rIdx) => arg0Fn(rows[rIdx].tuple, undefined, rows[rIdx].aggVals))
        : null;

      let currentRank = 1;
      let currentDenseRank = 1;

      for (let p = 0; p < partLen; p++) {
        const rowIdx = partIndices[p];
        if (p > 0 && hasOrderBy && !keysEqual(p - 1, p)) {
          currentRank = p + 1;
          currentDenseRank++;
        }

        if (fnName === 'ROW_NUMBER') {
          out[rowIdx][wIdx] = p + 1;
          continue;
        }
        if (fnName === 'RANK') {
          out[rowIdx][wIdx] = currentRank;
          continue;
        }
        if (fnName === 'DENSE_RANK') {
          out[rowIdx][wIdx] = currentDenseRank;
          continue;
        }
        if (fnName === 'NTILE') {
          const nBuckets = arg0Vals ? Math.max(1, Math.trunc(Number(arg0Vals[p] ?? 1))) : 1;
          const baseSize = Math.floor(partLen / nBuckets);
          const rem = partLen % nBuckets;
          const cutoff = rem * (baseSize + 1);
          const tile = p < cutoff
            ? Math.floor(p / (baseSize + 1)) + 1
            : rem + Math.floor((p - cutoff) / Math.max(1, baseSize)) + 1;
          out[rowIdx][wIdx] = Math.min(nBuckets, tile);
          continue;
        }
        if (fnName === 'LAG' || fnName === 'LEAD') {
          const offset = arg1Fn ? Math.trunc(Number(arg1Fn(rows[rowIdx].tuple, undefined, rows[rowIdx].aggVals) ?? 1)) : 1;
          const targetP = fnName === 'LAG' ? p - offset : p + offset;
          if (targetP >= 0 && targetP < partLen) {
            out[rowIdx][wIdx] = arg0Vals ? arg0Vals[targetP] : null;
          } else {
            out[rowIdx][wIdx] = arg2Fn ? arg2Fn(rows[rowIdx].tuple, undefined, rows[rowIdx].aggVals) : null;
          }
          continue;
        }

        // Compute frame bounds [fStart, fEnd]
        let fStart = 0;
        let fEnd = partLen - 1;
        if (effectiveFrame.mode === 'ROWS') {
          const s = effectiveFrame.start;
          if (s.type === 'UNBOUNDED_PRECEDING') fStart = 0;
          else if (s.type === 'CURRENT_ROW') fStart = p;
          else if (s.type === 'PRECEDING') fStart = p - s.offset;
          else if (s.type === 'FOLLOWING') fStart = p + s.offset;
          else if (s.type === 'UNBOUNDED_FOLLOWING') fStart = partLen - 1;

          const e = effectiveFrame.end;
          if (e.type === 'UNBOUNDED_FOLLOWING') fEnd = partLen - 1;
          else if (e.type === 'CURRENT_ROW') fEnd = p;
          else if (e.type === 'PRECEDING') fEnd = p - e.offset;
          else if (e.type === 'FOLLOWING') fEnd = p + e.offset;
          else if (e.type === 'UNBOUNDED_PRECEDING') fEnd = 0;
        } else {
          // RANGE mode: peer-aware
          const s = effectiveFrame.start;
          if (s.type === 'UNBOUNDED_PRECEDING') fStart = 0;
          else if (s.type === 'CURRENT_ROW') {
            fStart = p;
            while (fStart > 0 && keysEqual(fStart - 1, p)) fStart--;
          } else if (s.type === 'UNBOUNDED_FOLLOWING') {
            fStart = partLen - 1;
          }
          const e = effectiveFrame.end;
          if (e.type === 'UNBOUNDED_FOLLOWING') fEnd = partLen - 1;
          else if (e.type === 'CURRENT_ROW') {
            fEnd = p;
            while (fEnd + 1 < partLen && keysEqual(p, fEnd + 1)) fEnd++;
          } else if (e.type === 'UNBOUNDED_PRECEDING') {
            fEnd = 0;
          }
        }
        fStart = Math.max(0, fStart);
        fEnd = Math.min(partLen - 1, fEnd);

        if (fStart > fEnd) {
          out[rowIdx][wIdx] = fnName === 'COUNT' ? 0 : fnName === 'TOTAL' ? 0 : null;
          continue;
        }

        if (fnName === 'FIRST_VALUE') {
          out[rowIdx][wIdx] = arg0Vals ? arg0Vals[fStart] : null;
        } else if (fnName === 'LAST_VALUE') {
          out[rowIdx][wIdx] = arg0Vals ? arg0Vals[fEnd] : null;
        } else if (fnName === 'NTH_VALUE') {
          const n = arg1Fn ? Math.trunc(Number(arg1Fn(rows[rowIdx].tuple, undefined, rows[rowIdx].aggVals) ?? 0)) : 0;
          const idx = fStart + n - 1;
          out[rowIdx][wIdx] = n >= 1 && idx <= fEnd && arg0Vals ? arg0Vals[idx] : null;
        } else if (fnName === 'COUNT') {
          if (!arg0Vals) {
            out[rowIdx][wIdx] = fEnd - fStart + 1;
          } else {
            let cnt = 0;
            for (let k = fStart; k <= fEnd; k++) {
              if (arg0Vals[k] !== null) cnt++;
            }
            out[rowIdx][wIdx] = cnt;
          }
        } else if (fnName === 'SUM' || fnName === 'AVG' || fnName === 'TOTAL') {
          let sum = 0;
          let cnt = 0;
          if (arg0Vals) {
            for (let k = fStart; k <= fEnd; k++) {
              const v = arg0Vals[k];
              if (v !== null) {
                sum += Number(v);
                cnt++;
              }
            }
          }
          if (fnName === 'TOTAL') out[rowIdx][wIdx] = cnt > 0 ? sum : 0;
          else if (cnt === 0) out[rowIdx][wIdx] = null;
          else out[rowIdx][wIdx] = fnName === 'SUM' ? sum : sum / cnt;
        } else if (fnName === 'MIN' || fnName === 'MAX') {
          let best: CellValue = null;
          let hasBest = false;
          if (arg0Vals) {
            for (let k = fStart; k <= fEnd; k++) {
              const v = arg0Vals[k];
              if (v === null) continue;
              if (!hasBest || (fnName === 'MIN' ? compareValues(v, best) < 0 : compareValues(v, best) > 0)) {
                best = v;
                hasBest = true;
              }
            }
          }
          out[rowIdx][wIdx] = hasBest ? best : null;
        }
      }
    }
  }
  return out;
}

function defaultColumnLabel(expr: Expr, idx: number): string {
  if (expr.kind === 'column') return expr.name;
  if (expr.kind === 'func') {
    if (expr.name === 'COUNT' && expr.args[0]?.kind === 'star') return 'COUNT(*)';
    return `${expr.name}(...)`;
  }
  return `col_${idx + 1}`;
}

function parseSqlExpr(exprSql: string): Expr {
  const selectSql = `SELECT ${exprSql}`;
  const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
  if (!stmt || stmt.kind !== 'select' || stmt.items.length === 0) {
    throw new Error(`Invalid SQL expression: ${exprSql}`);
  }
  return stmt.items[0].expr;
}

function substituteTriggerRefs(
  sql: string,
  cols: ColumnInfo[],
  oldRow: CellValue[] | null,
  newRow: CellValue[] | null
): string {
  const colMap = new Map<string, number>();
  cols.forEach((c, i) => colMap.set(c.name.toLowerCase(), i));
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

function parseDefaultLiteral(raw: string | null): CellValue {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.toUpperCase() === 'NULL') return null;
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  const upper = trimmed.toUpperCase();
  if (
    (trimmed.startsWith('(') && trimmed.endsWith(')')) ||
    upper === 'CURRENT_DATE' ||
    upper === 'CURRENT_TIME' ||
    upper === 'CURRENT_TIMESTAMP'
  ) {
    try {
      const expr = parseSqlExpr(trimmed);
      return evalExpr(expr, {});
    } catch {
      // fall through
    }
  }
  const num = Number(trimmed);
  if (!Number.isNaN(num)) return num;
  return trimmed;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function formatColumnDefSql(col: NewColumnDraft): string {
  const parts: string[] = [quoteIdent(col.name.trim()), col.type.trim().toUpperCase() || 'TEXT'];
  if (col.pk) parts.push('PRIMARY KEY');
  if (col.notnull && !col.pk) parts.push('NOT NULL');
  if (col.dflt_value.trim() !== '') {
    const raw = col.dflt_value.trim();
    const isNum = !Number.isNaN(Number(raw));
    const isAlreadyQuoted = raw.startsWith("'") && raw.endsWith("'");
    parts.push(`DEFAULT ${isNum || isAlreadyQuoted ? raw : `'${raw.replace(/'/g, "''")}'`}`);
  }
  return parts.join(' ');
}

// ============================================================================
// CustomSqliteDatabase — Zero-Dependency Pure-TS Read/Write SQLite Engine
// ============================================================================

interface LazyViewPlan {
  columns: string[];
  tuples: RowTuple[];
  itemFns: CompiledExprFn[];
}

interface StreamingJoinViewPlan {
  columns: string[];
  itemFns: CompiledExprFn[];
  itemKinds: ('left' | 'post' | 'factCol' | 'other')[];
  itemFactCols: number[];
  leftOnlyItemFns: CompiledExprFn[];
  postDimOnlyItemFns: CompiledExprFn[];
  factDirectCols: number[];
  factNumericFns: CompiledExprFn[];
  factOtherFns: CompiledExprFn[];
  totalSources: number;
  factSrcIdx: number;
  factRootPage: number;
  factColCount: number;
  factRowidAliasIdx: number;
  factColMask?: Uint8Array;
  factMaxNeededCol?: number;
  factKeyCol0: number;
  uniqueLeft: Map<CellValue, RowTuple>;
  postDim?: {
    srcIdx: number;
    factKeyCol: number;
    uniqueRight: Map<CellValue, CellValue[]>;
  };
  totalRows: number | null;
}

export class CustomSqliteDatabase {
  private rawBytes: Uint8Array;
  readonly header: SqliteHeader;
  masterRows: MasterRow[];
  private _isDirty = false;
  private cteStack: Map<string, { columns: string[]; rows: CellValue[][] }>[] = [];
  private foreignKeysEnabled = false;
  private userVersion = 0;
  private applicationId = 0;
  private lastInsertRowid = 0;
  private autoIncSeq = new Map<string, number>();
  private constraintsCache = new Map<string, TableConstraints>();
  private txBaseSnapshot: {
    masterRows: MasterRow[];
    tableCache: Map<string, TableData>;
    autoIncSeq: Map<string, number>;
  } | null = null;
  private savepoints: {
    name: string;
    snapshot: {
      masterRows: MasterRow[];
      tableCache: Map<string, TableData>;
      autoIncSeq: Map<string, number>;
    };
  }[] = [];

  private takeSnapshot(): {
    masterRows: MasterRow[];
    tableCache: Map<string, TableData>;
    autoIncSeq: Map<string, number>;
  } {
    const tc = new Map<string, TableData>();
    for (const [k, v] of this.tableCache.entries()) {
      tc.set(k, { columns: v.columns.slice(), rows: v.rows.map((r) => r.slice()) });
    }
    return {
      masterRows: this.masterRows.map((m) => ({ ...m })),
      tableCache: tc,
      autoIncSeq: new Map(this.autoIncSeq),
    };
  }

  private restoreSnapshot(snap: {
    masterRows: MasterRow[];
    tableCache: Map<string, TableData>;
    autoIncSeq: Map<string, number>;
  }): void {
    this.masterRows = snap.masterRows.map((m) => ({ ...m }));
    this.tableCache = new Map();
    for (const [k, v] of snap.tableCache.entries()) {
      this.tableCache.set(k, { columns: v.columns.slice(), rows: v.rows.map((r) => r.slice()) });
    }
    this.autoIncSeq = new Map(snap.autoIncSeq);
    this.columnsCache.clear();
    this.constraintsCache.clear();
    this.isDirty = true;
  }

  private getTableConstraints(tableName: string): TableConstraints {
    const key = tableName.toLowerCase();
    const cached = this.constraintsCache.get(key);
    if (cached) return cached;
    const master = this.masterRows.find((r) => r.type === 'table' && r.name.toLowerCase() === key);
    const parsed = parseTableConstraints(master?.sql ?? null);
    this.constraintsCache.set(key, parsed);
    return parsed;
  }

  private computeGeneratedColumns(cols: ColumnInfo[], row: CellValue[], execSubquery: SubqueryExecutor): void {
    let hasGen = false;
    for (let i = 0; i < cols.length; i++) {
      if (cols[i].generatedExpr !== undefined) {
        hasGen = true;
        break;
      }
    }
    if (!hasGen) return;
    const scope: RowScope = {};
    cols.forEach((c, i) => {
      scope[c.name.toLowerCase()] = row[i];
    });
    for (let i = 0; i < cols.length; i++) {
      const genSql = cols[i].generatedExpr;
      if (genSql !== undefined) {
        const expr = parseSqlExpr(genSql);
        const val = coerceValueByAffinity(evalExpr(expr, scope, undefined, execSubquery), cols[i].type);
        row[i] = val;
        scope[cols[i].name.toLowerCase()] = val;
      }
    }
  }

  private findUniqueOrPkConflict(
    tableName: string,
    cols: ColumnInfo[],
    data: TableData,
    row: CellValue[],
    ignoreRowIndices?: Set<number>
  ): { kind: 'pk' | 'unique'; columns: string[]; conflictRowIdx: number } | null {
    const constraints = this.getTableConstraints(tableName);
    const colIndexByLower = new Map<string, number>();
    cols.forEach((c, i) => colIndexByLower.set(c.name.toLowerCase(), i));

    const checkGroup = (
      kind: 'pk' | 'unique',
      groupCols: string[]
    ): { kind: 'pk' | 'unique'; columns: string[]; conflictRowIdx: number } | null => {
      if (groupCols.length === 0) return null;
      const idxs: number[] = [];
      for (const cn of groupCols) {
        const idx = colIndexByLower.get(cn.toLowerCase());
        if (idx === undefined) return null;
        // In SQLite, NULL values in UNIQUE/PK never conflict with other NULLs
        if (row[idx] === null || row[idx] === undefined) return null;
        idxs.push(idx);
      }
      for (let ri = 0; ri < data.rows.length; ri++) {
        if (ignoreRowIndices && ignoreRowIndices.has(ri)) continue;
        const existing = data.rows[ri];
        let allEqual = true;
        for (let k = 0; k < idxs.length; k++) {
          const ci = idxs[k];
          const ev = existing[ci];
          if (ev === null || ev === undefined) {
            allEqual = false;
            break;
          }
          const colColl = cols[ci].collation ?? 'BINARY';
          if (compareValues(row[ci], ev, colColl) !== 0) {
            allEqual = false;
            break;
          }
        }
        if (allEqual) {
          return { kind, columns: groupCols, conflictRowIdx: ri };
        }
      }
      return null;
    };

    if (constraints.primaryKey.length > 0) {
      const pkHit = checkGroup('pk', constraints.primaryKey);
      if (pkHit) return pkHit;
    }
    for (const uGroup of constraints.uniqueGroups) {
      const uHit = checkGroup('unique', uGroup);
      if (uHit) return uHit;
    }
    // Also check CREATE UNIQUE INDEX on this table
    const tblLower = tableName.toLowerCase();
    for (const m of this.masterRows) {
      if (m.type === 'index' && m.tbl_name.toLowerCase() === tblLower && m.sql && /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(m.sql)) {
        const parsed = this.parseIndexSql(m.sql);
        if (parsed.columns.length > 0) {
          const uHit = checkGroup('unique', parsed.columns);
          if (uHit) return uHit;
        }
      }
    }
    return null;
  }

  private parseIndexSql(sql: string): { unique: boolean; name: string; table: string; columns: string[] } {
    const unique = /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(sql);
    const m = sql.match(/\bINDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s+ON\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s*\(([^)]+)\)/i);
    if (!m) return { unique, name: '', table: '', columns: [] };
    const stripQ = (s: string) => s.replace(/^["`\[]|["`\]]$/g, '').replace(/""/g, '"');
    const cols = m[3]
      .split(',')
      .map((part) => stripQ(part.trim().split(/\s+/)[0]))
      .filter(Boolean);
    return { unique, name: stripQ(m[1]), table: stripQ(m[2]), columns: cols };
  }

  private executeCreateIndex(stmt: CreateIndexStatement): void {
    const exists = this.masterRows.some(
      (r) => r.type === 'index' && r.name.toLowerCase() === stmt.name.toLowerCase()
    );
    if (exists) {
      if (!stmt.ifNotExists) throw new Error(`Index "${stmt.name}" already exists.`);
      return;
    }
    const tblMaster = this.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === stmt.table.toLowerCase()
    );
    if (!tblMaster) throw new Error(`No such table: "${stmt.table}"`);

    if (stmt.unique) {
      const { data, cols } = this.ensureMutableTable(tblMaster.name);
      const colIdxs = stmt.columns.map((c) => cols.findIndex((col) => col.name.toLowerCase() === c.toLowerCase()));
      if (colIdxs.some((i) => i < 0)) throw new Error(`Invalid index column on "${tblMaster.name}".`);
      for (let i = 0; i < data.rows.length; i++) {
        for (let j = i + 1; j < data.rows.length; j++) {
          let allNullFree = true;
          let allEq = true;
          for (const ci of colIdxs) {
            const a = data.rows[i][ci];
            const b = data.rows[j][ci];
            if (a === null || b === null) {
              allNullFree = false;
              break;
            }
            if (compareValues(a, b, cols[ci].collation ?? 'BINARY') !== 0) {
              allEq = false;
              break;
            }
          }
          if (allNullFree && allEq) {
            throw new Error(`UNIQUE constraint failed: ${tblMaster.name}.${stmt.columns.join(', ')}`);
          }
        }
      }
    }

    this.masterRows.push({
      type: 'index',
      name: stmt.name,
      tbl_name: tblMaster.name,
      rootpage: 0,
      sql: stmt.rawSql,
    });
    this.tableIndexMap = null;
    this.isDirty = true;
  }

  private executeDropIndex(stmt: DropIndexStatement): void {
    const idx = this.masterRows.findIndex(
      (r) => r.type === 'index' && r.name.toLowerCase() === stmt.name.toLowerCase()
    );
    if (idx === -1) {
      if (!stmt.ifExists) throw new Error(`No such index: "${stmt.name}"`);
      return;
    }
    this.masterRows.splice(idx, 1);
    this.tableIndexMap = null;
    this.isDirty = true;
  }

  private executeCreateTrigger(stmt: CreateTriggerStatement): void {
    const exists = this.masterRows.some(
      (r) => r.type === 'trigger' && r.name.toLowerCase() === stmt.name.toLowerCase()
    );
    if (exists) {
      if (!stmt.ifNotExists) throw new Error(`Trigger "${stmt.name}" already exists.`);
      return;
    }
    const tblMaster = this.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === stmt.table.toLowerCase()
    );
    if (!tblMaster) throw new Error(`No such table: "${stmt.table}"`);

    this.masterRows.push({
      type: 'trigger',
      name: stmt.name,
      tbl_name: tblMaster.name,
      rootpage: 0,
      sql: stmt.rawSql,
    });
    this.isDirty = true;
  }

  private executeDropTrigger(stmt: DropTriggerStatement): void {
    const idx = this.masterRows.findIndex(
      (r) => r.type === 'trigger' && r.name.toLowerCase() === stmt.name.toLowerCase()
    );
    if (idx === -1) {
      if (!stmt.ifExists) throw new Error(`No such trigger: "${stmt.name}"`);
      return;
    }
    this.masterRows.splice(idx, 1);
    this.isDirty = true;
  }

  private fireTriggers(
    timing: 'BEFORE' | 'AFTER',
    event: 'INSERT' | 'UPDATE' | 'DELETE',
    tableName: string,
    cols: ColumnInfo[],
    oldRow: CellValue[] | null,
    newRow: CellValue[] | null
  ): void {
    const tblKey = tableName.toLowerCase();
    const triggers = this.masterRows.filter(
      (r) => r.type === 'trigger' && r.tbl_name.toLowerCase() === tblKey && r.sql
    );
    if (triggers.length === 0) return;

    for (const trg of triggers) {
      const sql = trg.sql!;
      const hdrMatch = sql.match(
        /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)\s+(BEFORE|AFTER|INSTEAD\s+OF)?\s*(INSERT|UPDATE|DELETE)(?:\s+OF\s+[\s\S]*?)?\s+ON\s+(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)(?:\s+FOR\s+EACH\s+ROW)?(?:\s+WHEN\s+([\s\S]*?))?\s+BEGIN\s+([\s\S]+)\s+END\s*;?\s*$/i
      );
      if (!hdrMatch) continue;
      const trgTiming = (hdrMatch[1] ?? 'BEFORE').replace(/\s+/g, ' ').trim().toUpperCase();
      const trgEvent = hdrMatch[2].toUpperCase();
      if (trgTiming !== timing || trgEvent !== event) continue;

      const whenSql = hdrMatch[3]?.trim();
      const bodySql = hdrMatch[4].trim();

      const scope: RowScope = {};
      cols.forEach((c, idx) => {
        const cn = c.name.toLowerCase();
        if (newRow) scope[`new.${cn}`] = newRow[idx];
        if (oldRow) scope[`old.${cn}`] = oldRow[idx];
      });

      if (whenSql) {
        const whenExpr = parseSqlExpr(whenSql);
        const execSubquery: SubqueryExecutor = (q, outer) => this.executeSelect(q, performance.now(), outer);
        if (!isTruthy(evalExpr(whenExpr, scope, undefined, execSubquery))) {
          continue;
        }
      }

      // Substitute NEW.col and OLD.col references in trigger body with bound literals
      const substitutedBody = substituteTriggerRefs(bodySql, cols, oldRow, newRow);
      this.exec(substitutedBody);
    }
  }

  private renameTable(oldName: string, newName: string): void {
    const oldKey = oldName.toLowerCase();
    const newKey = newName.toLowerCase();
    if (this.masterRows.some((r) => r.name.toLowerCase() === newKey)) {
      throw new Error(`Table or object "${newName}" already exists.`);
    }
    const master = this.masterRows.find((r) => r.type === 'table' && r.name.toLowerCase() === oldKey);
    if (!master) throw new Error(`No such table: "${oldName}"`);
    const { data, cols } = this.ensureMutableTable(master.name);

    master.name = newName;
    master.tbl_name = newName;
    if (master.sql) {
      master.sql = master.sql.replace(
        /^(\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)/i,
        `$1${quoteIdent(newName)}`
      );
    }
    // Update associated indexes & triggers tbl_name
    for (const r of this.masterRows) {
      if ((r.type === 'index' || r.type === 'trigger') && r.tbl_name.toLowerCase() === oldKey) {
        r.tbl_name = newName;
      }
    }
    this.tableCache.delete(oldKey);
    this.tableCache.set(newKey, data);
    this.columnsCache.delete(oldKey);
    this.columnsCache.set(newKey, cols);
    this.constraintsCache.delete(oldKey);
    this.isDirty = true;
  }

  private renameColumn(tableName: string, oldCol: string, newCol: string): void {
    const { master, data, cols } = this.ensureMutableTable(tableName);
    const colIdx = cols.findIndex((c) => c.name.toLowerCase() === oldCol.toLowerCase());
    if (colIdx === -1) throw new Error(`No such column "${oldCol}" in table "${master.name}".`);
    if (cols.some((c) => c.name.toLowerCase() === newCol.toLowerCase())) {
      throw new Error(`Column "${newCol}" already exists in table "${master.name}".`);
    }
    cols[colIdx].name = newCol;
    data.columns[colIdx] = newCol;
    this.rebuildTableSql(master, cols);
    this.constraintsCache.delete(master.name.toLowerCase());
    this.isDirty = true;
  }

  private dropColumn(tableName: string, colName: string): void {
    const { master, data, cols } = this.ensureMutableTable(tableName);
    const colIdx = cols.findIndex((c) => c.name.toLowerCase() === colName.toLowerCase());
    if (colIdx === -1) throw new Error(`No such column "${colName}" in table "${master.name}".`);
    if (cols.length <= 1) throw new Error(`Cannot drop the only column of table "${master.name}".`);
    cols.splice(colIdx, 1);
    cols.forEach((c, i) => {
      c.cid = i;
    });
    data.columns.splice(colIdx, 1);
    for (const row of data.rows) {
      row.splice(colIdx, 1);
    }
    this.rebuildTableSql(master, cols);
    this.constraintsCache.delete(master.name.toLowerCase());
    this.isDirty = true;
  }

  private rebuildTableSql(master: MasterRow, cols: ColumnInfo[]): void {
    const colDefs = cols.map((c) => {
      const parts: string[] = [quoteIdent(c.name), c.type || 'TEXT'];
      if (c.pk) parts.push('PRIMARY KEY');
      if (c.autoincrement) parts.push('AUTOINCREMENT');
      if (c.notnull && !c.pk) parts.push('NOT NULL');
      if (c.dflt_value !== null) parts.push(`DEFAULT ${c.dflt_value}`);
      if (c.collation) parts.push(`COLLATE ${c.collation}`);
      if (c.generatedExpr !== undefined) {
        parts.push(`GENERATED ALWAYS AS (${c.generatedExpr}) ${c.generatedStored ? 'STORED' : 'VIRTUAL'}`);
      }
      return parts.join(' ');
    });
    master.sql = `CREATE TABLE ${quoteIdent(master.name)} (\n  ${colDefs.join(',\n  ')}\n)`;
  }

  private validateNonUniqueConstraints(
    tableName: string,
    cols: ColumnInfo[],
    row: CellValue[],
    execSubquery: SubqueryExecutor
  ): void {
    // 1. NOT NULL
    for (let i = 0; i < cols.length; i++) {
      if (cols[i].notnull && (row[i] === null || row[i] === undefined)) {
        throw new Error(`NOT NULL constraint failed: ${tableName}.${cols[i].name}`);
      }
    }

    const constraints = this.getTableConstraints(tableName);

    // 2. CHECK constraints
    if (constraints.checks.length > 0) {
      const scope: RowScope = {};
      const alias = tableName.toLowerCase();
      cols.forEach((c, i) => {
        scope[c.name.toLowerCase()] = row[i];
        scope[`${alias}.${c.name.toLowerCase()}`] = row[i];
      });
      for (const checkSql of constraints.checks) {
        const expr = parseSqlExpr(checkSql);
        const val = evalExpr(expr, scope, undefined, execSubquery);
        if (val !== null && !isTruthy(val)) {
          throw new Error(`CHECK constraint failed: ${checkSql}`);
        }
      }
    }

    // 3. FOREIGN KEY constraints (child -> parent)
    if (this.foreignKeysEnabled && constraints.foreignKeys.length > 0) {
      const colIndexByLower = new Map<string, number>();
      cols.forEach((c, i) => colIndexByLower.set(c.name.toLowerCase(), i));
      for (const fk of constraints.foreignKeys) {
        const childVals: CellValue[] = [];
        let hasNull = false;
        for (const cn of fk.columns) {
          const ci = colIndexByLower.get(cn.toLowerCase());
          const v = ci !== undefined ? row[ci] : null;
          if (v === null || v === undefined) {
            hasNull = true;
            break;
          }
          childVals.push(v);
        }
        if (hasNull) continue;

        const parentCols = this.getTableColumns(fk.refTable);
        const parentConstraints = this.getTableConstraints(fk.refTable);
        const refColNames = fk.refColumns && fk.refColumns.length > 0 ? fk.refColumns : parentConstraints.primaryKey;
        const parentColIdxs = refColNames.map((rc) =>
          parentCols.findIndex((c) => c.name.toLowerCase() === rc.toLowerCase())
        );
        if (parentColIdxs.some((i) => i < 0) || parentColIdxs.length !== childVals.length) {
          throw new Error('FOREIGN KEY constraint failed');
        }
        const parentData = this.readTableData(fk.refTable);
        let found = false;
        for (const pRow of parentData.rows) {
          let match = true;
          for (let k = 0; k < childVals.length; k++) {
            const pIdx = parentColIdxs[k];
            const pv = pRow[pIdx];
            if (pv === null || pv === undefined || compareValues(childVals[k], pv, parentCols[pIdx].collation ?? 'BINARY') !== 0) {
              match = false;
              break;
            }
          }
          if (match) {
            found = true;
            break;
          }
        }
        if (!found) {
          throw new Error('FOREIGN KEY constraint failed');
        }
      }
    }
  }

  private enforceParentDeleteFk(parentTable: string, parentCols: ColumnInfo[], deletedParentRow: CellValue[]): void {
    if (!this.foreignKeysEnabled) return;
    const parentKey = parentTable.toLowerCase();
    const parentConstraints = this.getTableConstraints(parentTable);

    for (const m of this.masterRows) {
      if (m.type !== 'table') continue;
      const childConstraints = this.getTableConstraints(m.name);
      for (const fk of childConstraints.foreignKeys) {
        if (fk.refTable.toLowerCase() !== parentKey) continue;
        const refColNames = fk.refColumns && fk.refColumns.length > 0 ? fk.refColumns : parentConstraints.primaryKey;
        const parentColIdxs = refColNames.map((rc) =>
          parentCols.findIndex((c) => c.name.toLowerCase() === rc.toLowerCase())
        );
        if (parentColIdxs.some((i) => i < 0)) continue;
        const parentVals = parentColIdxs.map((i) => deletedParentRow[i]);
        if (parentVals.some((v) => v === null || v === undefined)) continue;

        const { data: childData, cols: childCols } = this.ensureMutableTable(m.name);
        const childColIdxs = fk.columns.map((cc) =>
          childCols.findIndex((c) => c.name.toLowerCase() === cc.toLowerCase())
        );
        if (childColIdxs.some((i) => i < 0)) continue;

        const matchingChildIndices: number[] = [];
        for (let ri = 0; ri < childData.rows.length; ri++) {
          const cRow = childData.rows[ri];
          let match = true;
          for (let k = 0; k < childColIdxs.length; k++) {
            const cv = cRow[childColIdxs[k]];
            if (cv === null || cv === undefined || compareValues(cv, parentVals[k], parentCols[parentColIdxs[k]].collation ?? 'BINARY') !== 0) {
              match = false;
              break;
            }
          }
          if (match) matchingChildIndices.push(ri);
        }

        if (matchingChildIndices.length === 0) continue;

        if (fk.onDelete === 'RESTRICT' || fk.onDelete === 'NO ACTION') {
          throw new Error('FOREIGN KEY constraint failed');
        } else if (fk.onDelete === 'CASCADE') {
          const toDelete = matchingChildIndices.map((ri) => childData.rows[ri].slice());
          for (let i = matchingChildIndices.length - 1; i >= 0; i--) {
            childData.rows.splice(matchingChildIndices[i], 1);
          }
          for (const cRow of toDelete) {
            this.enforceParentDeleteFk(m.name, childCols, cRow);
          }
        } else if (fk.onDelete === 'SET NULL') {
          for (const ri of matchingChildIndices) {
            for (const ci of childColIdxs) {
              if (childCols[ci].notnull) throw new Error(`NOT NULL constraint failed: ${m.name}.${childCols[ci].name}`);
              childData.rows[ri][ci] = null;
            }
          }
        } else if (fk.onDelete === 'SET DEFAULT') {
          for (const ri of matchingChildIndices) {
            for (const ci of childColIdxs) {
              childData.rows[ri][ci] = parseDefaultLiteral(childCols[ci].dflt_value);
            }
          }
        }
      }
    }
  }

  private enforceParentUpdateFk(
    parentTable: string,
    parentCols: ColumnInfo[],
    oldParentRow: CellValue[],
    newParentRow: CellValue[]
  ): void {
    if (!this.foreignKeysEnabled) return;
    const parentKey = parentTable.toLowerCase();
    const parentConstraints = this.getTableConstraints(parentTable);

    for (const m of this.masterRows) {
      if (m.type !== 'table') continue;
      const childConstraints = this.getTableConstraints(m.name);
      for (const fk of childConstraints.foreignKeys) {
        if (fk.refTable.toLowerCase() !== parentKey) continue;
        const refColNames = fk.refColumns && fk.refColumns.length > 0 ? fk.refColumns : parentConstraints.primaryKey;
        const parentColIdxs = refColNames.map((rc) =>
          parentCols.findIndex((c) => c.name.toLowerCase() === rc.toLowerCase())
        );
        if (parentColIdxs.some((i) => i < 0)) continue;
        const oldVals = parentColIdxs.map((i) => oldParentRow[i]);
        const newVals = parentColIdxs.map((i) => newParentRow[i]);
        // Only act if at least one referenced key column actually changed
        const changed = oldVals.some((ov, k) => compareValues(ov, newVals[k], parentCols[parentColIdxs[k]].collation ?? 'BINARY') !== 0);
        if (!changed || oldVals.some((v) => v === null || v === undefined)) continue;

        const { data: childData, cols: childCols } = this.ensureMutableTable(m.name);
        const childColIdxs = fk.columns.map((cc) =>
          childCols.findIndex((c) => c.name.toLowerCase() === cc.toLowerCase())
        );
        if (childColIdxs.some((i) => i < 0)) continue;

        const matchingChildIndices: number[] = [];
        for (let ri = 0; ri < childData.rows.length; ri++) {
          const cRow = childData.rows[ri];
          let match = true;
          for (let k = 0; k < childColIdxs.length; k++) {
            const cv = cRow[childColIdxs[k]];
            if (cv === null || cv === undefined || compareValues(cv, oldVals[k], parentCols[parentColIdxs[k]].collation ?? 'BINARY') !== 0) {
              match = false;
              break;
            }
          }
          if (match) matchingChildIndices.push(ri);
        }

        if (matchingChildIndices.length === 0) continue;

        if (fk.onUpdate === 'RESTRICT' || fk.onUpdate === 'NO ACTION') {
          throw new Error('FOREIGN KEY constraint failed');
        } else if (fk.onUpdate === 'CASCADE') {
          for (const ri of matchingChildIndices) {
            const oldChild = childData.rows[ri].slice();
            for (let k = 0; k < childColIdxs.length; k++) {
              childData.rows[ri][childColIdxs[k]] = newVals[k];
            }
            this.enforceParentUpdateFk(m.name, childCols, oldChild, childData.rows[ri]);
          }
        } else if (fk.onUpdate === 'SET NULL') {
          for (const ri of matchingChildIndices) {
            for (const ci of childColIdxs) {
              childData.rows[ri][ci] = null;
            }
          }
        } else if (fk.onUpdate === 'SET DEFAULT') {
          for (const ri of matchingChildIndices) {
            for (const ci of childColIdxs) {
              childData.rows[ri][ci] = parseDefaultLiteral(childCols[ci].dflt_value);
            }
          }
        }
      }
    }
  }

  private evalReturning(
    returning: SelectItem[],
    cols: ColumnInfo[],
    affectedRows: CellValue[][],
    tableName: string,
    execSubquery: SubqueryExecutor
  ): { columns: string[]; values: CellValue[][] } {
    const expanded: { expr: Expr; label: string }[] = [];
    for (let i = 0; i < returning.length; i++) {
      const item = returning[i];
      if (item.expr.kind === 'star') {
        for (const c of cols) {
          expanded.push({ expr: { kind: 'column', name: c.name }, label: c.name });
        }
      } else {
        expanded.push({ expr: item.expr, label: item.alias ?? defaultColumnLabel(item.expr, i) });
      }
    }
    const alias = tableName.toLowerCase();
    const outValues: CellValue[][] = affectedRows.map((row) => {
      const scope: RowScope = {};
      cols.forEach((c, idx) => {
        const cn = c.name.toLowerCase();
        scope[cn] = row[idx];
        scope[`${alias}.${cn}`] = row[idx];
      });
      return expanded.map((it) => evalExpr(it.expr, scope, undefined, execSubquery));
    });
    return {
      columns: expanded.map((it) => it.label),
      values: outValues,
    };
  }

  private getActiveCte(name: string): { columns: string[]; rows: CellValue[][] } | undefined {
    const key = name.toLowerCase();
    for (let i = this.cteStack.length - 1; i >= 0; i--) {
      const hit = this.cteStack[i].get(key);
      if (hit) return hit;
    }
    return undefined;
  }

  get isDirty(): boolean {
    return this._isDirty;
  }
  set isDirty(value: boolean) {
    this._isDirty = value;
    if (value) {
      this.viewCache.clear();
      this.lazyViewCache.clear();
      this.streamingJoinViewCache.clear();
      this.tableRowCountCache.clear();
      this.projectedTableCache.clear();
      this.tableIndexMap = null;
    }
  }

  private tableCache = new Map<string, TableData>();
  private projectedTableCache = new Map<string, { colMask: Uint8Array; rows: CellValue[][] }>();
  private viewCache = new Map<string, TableData>();
  private lazyViewCache = new Map<string, LazyViewPlan>();
  private streamingJoinViewCache = new Map<string, StreamingJoinViewPlan | null>();
  private columnsCache = new Map<string, ColumnInfo[]>();
  private tableRowCountCache = new Map<string, number>();
  private tableIndexMap: Map<string, Map<string, number>> | null = null;

  private getIndexRootPage(tableName: string, colName: string): number | null {
    if (!this.tableIndexMap) {
      this.tableIndexMap = new Map<string, Map<string, number>>();
      for (const r of this.masterRows) {
        if (r.type !== 'index' || r.rootpage <= 0) continue;
        const tblKey = r.tbl_name.toLowerCase();
        const tblMaster = this.masterRows.find(
          (m) => m.type === 'table' && m.name.toLowerCase() === tblKey
        );
        const leadCol = parseIndexLeadingColumn(r, tblMaster?.sql ?? null);
        if (!leadCol) continue;
        const colKey = leadCol.toLowerCase();
        let colMap = this.tableIndexMap.get(tblKey);
        if (!colMap) {
          colMap = new Map<string, number>();
          this.tableIndexMap.set(tblKey, colMap);
        }
        if (!colMap.has(colKey)) {
          colMap.set(colKey, r.rootpage);
        }
      }
    }
    return this.tableIndexMap.get(tableName.toLowerCase())?.get(colName.toLowerCase()) ?? null;
  }

  private getCachedRowCount(name: string, rootpage: number): number {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached.rows.length;
    const cnt = this.tableRowCountCache.get(key);
    if (cnt !== undefined) return cnt;
    const computed = rootpage > 0 ? countTableBTreeRows(this.rawBytes, this.header, rootpage) : 0;
    this.tableRowCountCache.set(key, computed);
    return computed;
  }

  constructor(bytes: Uint8Array) {
    this.rawBytes = bytes;
    this.header = parseSqliteHeader(bytes);
    this.masterRows = readSqliteMaster(bytes, this.header);
  }

  static createEmpty(): CustomSqliteDatabase {
    const emptyBytes = serializeSqliteDatabase({ tables: [], views: [], triggers: [] });
    return new CustomSqliteDatabase(emptyBytes);
  }

  // --------------------------------------------------------------------------
  // Schema & Read Methods
  // --------------------------------------------------------------------------

  getSchema(): SchemaItem[] {
    const typeOrder: Record<string, number> = {
      table: 1,
      view: 2,
      index: 3,
      trigger: 4,
    };

    const sorted = this.masterRows
      .filter((r) => !r.name.startsWith('sqlite_'))
      .sort((a, b) => {
        const diff = (typeOrder[a.type] ?? 9) - (typeOrder[b.type] ?? 9);
        if (diff !== 0) return diff;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

    return sorted.map((row) => {
      const item: SchemaItem = {
        name: row.name,
        type: row.type,
        sql: row.sql,
      };

      if (row.type === 'table') {
        const cols = this.getTableColumns(row.name);
        item.columns = cols;
        item.rowCount = this.getCachedRowCount(row.name, row.rootpage);
      } else if (row.type === 'view') {
        item.columns = [];
      }

      return item;
    });
  }

  getTableColumns(name: string): ColumnInfo[] {
    const key = name.toLowerCase();
    const cached = this.columnsCache.get(key);
    if (cached) return cached;

    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return [
        { cid: 0, name: 'type', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
        { cid: 1, name: 'name', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
        { cid: 2, name: 'tbl_name', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
        { cid: 3, name: 'rootpage', type: 'INTEGER', notnull: false, dflt_value: null, pk: false },
        { cid: 4, name: 'sql', type: 'TEXT', notnull: false, dflt_value: null, pk: false },
      ];
    }

    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master) return [];

    if (master.type === 'view') {
      const colNames = this.getViewColumnNames(master.name, master.sql);
      const cols: ColumnInfo[] = colNames.map((c, cid) => ({
        cid,
        name: c,
        type: 'ANY',
        notnull: false,
        dflt_value: null,
        pk: false,
      }));
      this.columnsCache.set(key, cols);
      return cols;
    }

    const cols = parseCreateTableColumns(master.sql);
    this.columnsCache.set(key, cols);
    return cols;
  }

  /**
   * Extracts a view's output column names from its SELECT AST without executing the view.
   */
  private getViewColumnNames(viewName: string, sql: string | null): string[] {
    const key = viewName.toLowerCase();
    const cachedView = this.viewCache.get(key);
    if (cachedView) return cachedView.columns;
    const cachedStreaming = this.streamingJoinViewCache.get(key);
    if (cachedStreaming) return cachedStreaming.columns;
    const cachedLazy = this.lazyViewCache.get(key);
    if (cachedLazy) return cachedLazy.columns;
    if (!sql) return [];
    const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
    if (!asMatch) return [];
    try {
      const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
      const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
      if (!stmt || stmt.kind !== 'select') return [];
      const sources: { alias: string; columns: string[] }[] = [];
      if (stmt.from) {
        sources.push({
          alias: (stmt.from.alias ?? stmt.from.name).toLowerCase(),
          columns: this.getSourceColumnNames(stmt.from.name),
        });
        for (const join of stmt.joins) {
          sources.push({
            alias: (join.table.alias ?? join.table.name).toLowerCase(),
            columns: this.getSourceColumnNames(join.table.name),
          });
        }
      }
      const labels: string[] = [];
      for (let i = 0; i < stmt.items.length; i++) {
        const item = stmt.items[i];
        if (item.expr.kind === 'star') {
          const targetAlias = item.expr.table?.toLowerCase();
          const matching = targetAlias ? sources.filter((s) => s.alias === targetAlias) : sources;
          for (const src of matching) { for (const col of src.columns) labels.push(col); }
        } else {
          labels.push(item.alias ?? defaultColumnLabel(item.expr, i));
        }
      }
      return labels;
    } catch {
      return this.readTableData(viewName).columns;
    }
  }

  /**
   * Builds a StreamingJoinViewPlan for non-aggregated, non-ordered star-join views
   * (such as Northwind's Invoices & Order Details Extended) where one large fact table
   * joins 1-to-1 against small dimension tables. Instead of materializing 609k joined
   * RowTuple arrays upfront, pagination streams the fact B-Tree with key-only probing
   * and only decodes full rows for the requested [offset, offset + limit) slice!
   */
  private getOrBuildStreamingJoinViewPlan(viewName: string, sql: string): StreamingJoinViewPlan | null {
    const key = viewName.toLowerCase();
    if (this.streamingJoinViewCache.has(key)) {
      return this.streamingJoinViewCache.get(key) ?? null;
    }

    const fail = (): null => {
      this.streamingJoinViewCache.set(key, null);
      return null;
    };

    const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
    if (!asMatch) return fail();
    const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
    const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
    if (
      !stmt ||
      stmt.kind !== 'select' ||
      !stmt.from ||
      stmt.joins.length === 0 ||
      (stmt.unions && stmt.unions.length > 0) ||
      stmt.distinct ||
      stmt.orderBy.length > 0 ||
      stmt.groupBy.length > 0 ||
      stmt.limit !== undefined ||
      stmt.offset !== undefined
    ) {
      return fail();
    }

    // All joins must be INNER equijoins
    for (const jn of stmt.joins) {
      if (jn.type !== 'INNER' || !jn.on || jn.on.kind !== 'binary' || jn.on.op !== '=') return fail();
      if (jn.on.left.kind !== 'column' || jn.on.right.kind !== 'column') return fail();
    }

    const sources: CompiledSource[] = [];
    const masters: MasterRow[] = [];
    const rowCounts: number[] = [];

    const addSrc = (name: string, alias?: string): boolean => {
      const k = name.toLowerCase();
      const m = this.masterRows.find((r) => r.type === 'table' && r.name.toLowerCase() === k);
      if (!m || m.rootpage <= 0) return false;
      const cols = this.getSourceColumnNames(m.name);
      const colMap = new Map<string, number>();
      cols.forEach((c, i) => colMap.set(c.toLowerCase(), i));
      sources.push({ alias: (alias ?? name).toLowerCase(), tableName: m.name, columns: cols, colMap });
      masters.push(m);
      rowCounts.push(this.getCachedRowCount(m.name, m.rootpage));
      return true;
    };

    if (!addSrc(stmt.from.name, stmt.from.alias)) return fail();
    for (const jn of stmt.joins) {
      if (!addSrc(jn.table.name, jn.table.alias)) return fail();
    }

    // Find the single large fact table (must be a joined table, >= 10k rows, >4x larger than every other table)
    let factSrcIdx = -1;
    let maxRows = 0;
    for (let s = 0; s < rowCounts.length; s++) {
      if (rowCounts[s] > maxRows) {
        maxRows = rowCounts[s];
        factSrcIdx = s;
      }
    }
    if (factSrcIdx <= 0 || maxRows < 10000) return fail();
    for (let s = 0; s < rowCounts.length; s++) {
      if (s !== factSrcIdx && rowCounts[s] >= maxRows * 0.25) return fail();
    }
    if (this.tableCache.has(masters[factSrcIdx].name.toLowerCase())) return fail();

    // Expand items & check no aggregates
    const expandedItems: { expr: Expr; label: string }[] = [];
    for (let i = 0; i < stmt.items.length; i++) {
      const item = stmt.items[i];
      if (item.expr.kind === 'star') {
        const targetAlias = item.expr.table?.toLowerCase();
        const matching = targetAlias ? sources.filter((s) => s.alias === targetAlias) : sources;
        for (const src of matching) {
          for (const col of src.columns) {
            expandedItems.push({ expr: { kind: 'column', table: src.alias, name: col }, label: col });
          }
        }
      } else {
        if (hasAggregate(item.expr)) return fail();
        expandedItems.push({ expr: item.expr, label: item.alias ?? defaultColumnLabel(item.expr, i) });
      }
    }

    // WHERE clause (if any) must not reference the fact table
    if (stmt.where) {
      const whereRefs = collectExprSources(stmt.where, sources);
      if (whereRefs.has(factSrcIdx)) return fail();
    }

    // Order joins: pull all small ready dimension tables before the fact table
    const joinOrder: number[] = [];
    const joinedSet = new Set<number>([0]);
    const remaining: number[] = [];
    for (let k = 0; k < stmt.joins.length; k++) remaining.push(k);
    while (remaining.length > 0) {
      let bestPos = 0;
      let bestSize = Infinity;
      for (let idx = 0; idx < remaining.length; idx++) {
        const jIdx = remaining[idx];
        const rSrc = jIdx + 1;
        const onExpr = stmt.joins[jIdx].on!;
        const refs = collectExprSources(onExpr, sources);
        let ready = true;
        for (const s of refs) {
          if (s !== rSrc && !joinedSet.has(s)) {
            ready = false;
            break;
          }
        }
        if (!ready) continue;
        const est = rowCounts[rSrc];
        if (est < bestSize) {
          bestSize = est;
          bestPos = idx;
        }
      }
      const chosen = remaining.splice(bestPos, 1)[0];
      joinOrder.push(chosen);
      joinedSet.add(chosen + 1);
    }

    const factPosInOrder = joinOrder.indexOf(factSrcIdx - 1);
    if (factPosInOrder < 0) return fail();
    // Support 0 or 1 post-fact dimension table (e.g. Products in Invoices)
    const postJoinIndices = joinOrder.slice(factPosInOrder + 1);
    if (postJoinIndices.length > 1) return fail();

    // Collect needed columns per source for B-Tree projection pushdown
    const neededColsBySource = new Map<number, Set<number>>();
    const collectCols = (expr: Expr) => {
      switch (expr.kind) {
        case 'column': {
          const ref = resolveColumnRef(expr.table, expr.name, sources);
          if (ref && ref.kind === 'source') {
            let s = neededColsBySource.get(ref.srcIdx);
            if (!s) { s = new Set<number>(); neededColsBySource.set(ref.srcIdx, s); }
            s.add(ref.colIdx);
          }
          break;
        }
        case 'unary': case 'isNull': case 'cast': case 'inSubquery': collectCols(expr.expr); break;
        case 'binary': collectCols(expr.left); collectCols(expr.right); break;
        case 'between': collectCols(expr.expr); collectCols(expr.low); collectCols(expr.high); break;
        case 'inList': collectCols(expr.expr); for (const it of expr.list) collectCols(it); break;
        case 'case':
          for (const w of expr.whens) { collectCols(w.cond); collectCols(w.then); }
          if (expr.elseExpr) collectCols(expr.elseExpr);
          break;
        case 'func': for (const a of expr.args) collectCols(a); break;
      }
    };
    for (const it of expandedItems) collectCols(it.expr);
    for (const jn of stmt.joins) if (jn.on) collectCols(jn.on);
    if (stmt.where) collectCols(stmt.where);

    // Build pre-fact joined dimension tuples
    const totalSources = sources.length;
    const baseRows = this.readTableRowsForQuery(masters[0].name, neededColsBySource.get(0) ?? new Set<number>());
    let tuples: RowTuple[] = new Array<RowTuple>(baseRows.length);
    for (let i = 0; i < baseRows.length; i++) {
      const t = new Array<CellValue[] | null>(totalSources);
      t[0] = baseRows[i];
      tuples[i] = t;
    }

    const activeJoined = new Set<number>([0]);
    for (let p = 0; p < factPosInOrder; p++) {
      const j = joinOrder[p];
      const rightSrcIdx = j + 1;
      const onBin = stmt.joins[j].on as Extract<Expr, { kind: 'binary' }>;
      const lCol = onBin.left as Extract<Expr, { kind: 'column' }>;
      const rCol = onBin.right as Extract<Expr, { kind: 'column' }>;
      const lRef = resolveColumnRef(lCol.table, lCol.name, sources);
      const rRef = resolveColumnRef(rCol.table, rCol.name, sources);
      if (!lRef || lRef.kind !== 'source' || !rRef || rRef.kind !== 'source') return fail();

      let hLeftSrc = -1, hLeftCol = -1, hRightCol = -1;
      if (rRef.srcIdx === rightSrcIdx && activeJoined.has(lRef.srcIdx)) {
        hLeftSrc = lRef.srcIdx; hLeftCol = lRef.colIdx; hRightCol = rRef.colIdx;
      } else if (lRef.srcIdx === rightSrcIdx && activeJoined.has(rRef.srcIdx)) {
        hLeftSrc = rRef.srcIdx; hLeftCol = rRef.colIdx; hRightCol = lRef.colIdx;
      } else {
        return fail();
      }
      activeJoined.add(rightSrcIdx);

      const rightRows = this.readTableRowsForQuery(
        masters[rightSrcIdx].name,
        neededColsBySource.get(rightSrcIdx) ?? new Set<number>()
      );

      if (tuples.length <= rightRows.length) {
        const leftMap = new Map<CellValue, RowTuple[]>();
        for (let i = 0; i < tuples.length; i++) {
          const lt = tuples[i];
          const k = lt[hLeftSrc]?.[hLeftCol] ?? null;
          if (k === null) continue;
          const b = leftMap.get(k);
          if (b) b.push(lt); else leftMap.set(k, [lt]);
        }
        const next: RowTuple[] = [];
        for (let i = 0; i < rightRows.length; i++) {
          const r = rightRows[i];
          const k = r[hRightCol];
          if (k === null) continue;
          const matches = leftMap.get(k);
          if (!matches) continue;
          for (let m = 0; m < matches.length; m++) {
            const combined = matches[m].slice();
            combined[rightSrcIdx] = r;
            next.push(combined);
          }
        }
        tuples = next;
      } else {
        const rightMap = new Map<CellValue, CellValue[][]>();
        for (let i = 0; i < rightRows.length; i++) {
          const r = rightRows[i];
          const k = r[hRightCol];
          if (k === null) continue;
          const b = rightMap.get(k);
          if (b) b.push(r); else rightMap.set(k, [r]);
        }
        const next: RowTuple[] = [];
        for (let i = 0; i < tuples.length; i++) {
          const lt = tuples[i];
          const k = lt[hLeftSrc]?.[hLeftCol] ?? null;
          if (k === null) continue;
          const matches = rightMap.get(k);
          if (!matches) continue;
          for (let m = 0; m < matches.length; m++) {
            const combined = lt.slice();
            combined[rightSrcIdx] = matches[m];
            next.push(combined);
          }
        }
        tuples = next;
      }
    }

    // Apply any WHERE predicate on pre-fact dimension tables
    const start = performance.now();
    const execSubquery: SubqueryExecutor = (q) => this.executeSelect(q, start);
    if (stmt.where) {
      const whereFn = compileTupleExpr(stmt.where, sources, undefined, undefined, execSubquery);
      tuples = tuples.filter((t) => isTruthy(whereFn(t)));
    }

    // Build uniqueLeft hash map on pre-fact tuples for the fact-table equijoin
    const factJoin = stmt.joins[factSrcIdx - 1];
    const fOn = factJoin.on as Extract<Expr, { kind: 'binary' }>;
    const fLCol = fOn.left as Extract<Expr, { kind: 'column' }>;
    const fRCol = fOn.right as Extract<Expr, { kind: 'column' }>;
    const fLRef = resolveColumnRef(fLCol.table, fLCol.name, sources);
    const fRRef = resolveColumnRef(fRCol.table, fRCol.name, sources);
    if (!fLRef || fLRef.kind !== 'source' || !fRRef || fRRef.kind !== 'source') return fail();

    let preKeySrc = -1, preKeyCol = -1, factKeyCol0 = -1;
    if (fRRef.srcIdx === factSrcIdx && activeJoined.has(fLRef.srcIdx)) {
      preKeySrc = fLRef.srcIdx; preKeyCol = fLRef.colIdx; factKeyCol0 = fRRef.colIdx;
    } else if (fLRef.srcIdx === factSrcIdx && activeJoined.has(fRRef.srcIdx)) {
      preKeySrc = fRRef.srcIdx; preKeyCol = fRRef.colIdx; factKeyCol0 = fLRef.colIdx;
    } else {
      return fail();
    }

    const uniqueLeft = new Map<CellValue, RowTuple>();
    for (let i = 0; i < tuples.length; i++) {
      const lt = tuples[i];
      const k = lt[preKeySrc]?.[preKeyCol] ?? null;
      if (k === null) continue;
      if (uniqueLeft.has(k)) return fail(); // Non-unique pre-fact key -> fall back to LazyViewPlan
      uniqueLeft.set(k, lt);
    }

    // Optional post-fact unique dimension join (e.g. Products ON Products.ProductID = [Order Details].ProductID)
    let postDim: StreamingJoinViewPlan['postDim'];
    if (postJoinIndices.length === 1) {
      const pj = postJoinIndices[0];
      const postSrcIdx = pj + 1;
      const pOn = stmt.joins[pj].on as Extract<Expr, { kind: 'binary' }>;
      const pLCol = pOn.left as Extract<Expr, { kind: 'column' }>;
      const pRCol = pOn.right as Extract<Expr, { kind: 'column' }>;
      const pLRef = resolveColumnRef(pLCol.table, pLCol.name, sources);
      const pRRef = resolveColumnRef(pRCol.table, pRCol.name, sources);
      if (!pLRef || pLRef.kind !== 'source' || !pRRef || pRRef.kind !== 'source') return fail();

      let postKeyCol = -1, factKeyCol1 = -1;
      if (pRRef.srcIdx === postSrcIdx && pLRef.srcIdx === factSrcIdx) {
        postKeyCol = pRRef.colIdx; factKeyCol1 = pLRef.colIdx;
      } else if (pLRef.srcIdx === postSrcIdx && pRRef.srcIdx === factSrcIdx) {
        postKeyCol = pLRef.colIdx; factKeyCol1 = pRRef.colIdx;
      } else {
        return fail();
      }

      const postRows = this.readTableRowsForQuery(
        masters[postSrcIdx].name,
        neededColsBySource.get(postSrcIdx) ?? new Set<number>()
      );
      const uniqueRight = new Map<CellValue, CellValue[]>();
      for (let i = 0; i < postRows.length; i++) {
        const r = postRows[i];
        const k = r[postKeyCol];
        if (k === null) continue;
        if (uniqueRight.has(k)) return fail();
        uniqueRight.set(k, r);
      }
      postDim = { srcIdx: postSrcIdx, factKeyCol: factKeyCol1, uniqueRight };
    }

    const factMaster = masters[factSrcIdx];
    const factColInfos = this.getTableColumns(factMaster.name);
    const factColCount = factColInfos.length;
    const factRowidAliasIdx = getRowidAliasIndex(factColInfos);
    const factNeededSet = neededColsBySource.get(factSrcIdx) ?? new Set<number>();
    let factColMask: Uint8Array | undefined;
    let factMaxNeededCol: number | undefined;
    if (factColCount > 0 && factNeededSet.size < factColCount) {
      factColMask = new Uint8Array(factColCount);
      factMaxNeededCol = -1;
      for (const c of factNeededSet) {
        if (c >= 0 && c < factColCount) {
          factColMask[c] = 1;
          if (c > factMaxNeededCol) factMaxNeededCol = c;
        }
      }
    }

    const itemFns = expandedItems.map((item) =>
      compileTupleExpr(item.expr, sources, undefined, undefined, execSubquery)
    );

    // Classify output items for fast pre-matched dimension / streaming fact-table search
    const leftOnlyItemFns: CompiledExprFn[] = [];
    const postDimOnlyItemFns: CompiledExprFn[] = [];
    const factDirectCols: number[] = [];
    const factNumericFns: CompiledExprFn[] = [];
    const factOtherFns: CompiledExprFn[] = [];

    const collectSources = (e: Expr, out: Set<number>): boolean => {
      switch (e.kind) {
        case 'literal':
          return true;
        case 'column': {
          const ref = resolveColumnRef(e.table, e.name, sources);
          if (!ref || ref.kind !== 'source') return false;
          out.add(ref.srcIdx);
          return true;
        }
        case 'unary':
          return collectSources(e.expr, out);
        case 'binary':
          return collectSources(e.left, out) && collectSources(e.right, out);
        case 'between':
          return (
            collectSources(e.expr, out) &&
            collectSources(e.low, out) &&
            collectSources(e.high, out)
          );
        case 'isNull':
          return collectSources(e.expr, out);
        case 'inList':
          return collectSources(e.expr, out) && e.list.every((x) => collectSources(x, out));
        case 'func':
          return e.args.every((a) => collectSources(a, out));
        case 'cast':
          return collectSources(e.expr, out);
        case 'case':
          return (
            (!e.baseExpr || collectSources(e.baseExpr, out)) &&
            e.whens.every((w) => collectSources(w.cond, out) && collectSources(w.then, out)) &&
            (e.elseExpr ? collectSources(e.elseExpr, out) : true)
          );
        default:
          return false;
      }
    };

    const isPureNumericExpr = (e: Expr): boolean => {
      if (e.kind === 'binary') {
        return e.op === '+' || e.op === '-' || e.op === '*' || e.op === '/' || e.op === '%';
      }
      if (e.kind === 'unary') {
        return e.op === '-' || e.op === '+';
      }
      if (e.kind === 'func') {
        const fn = e.name.toUpperCase();
        return fn === 'ROUND' || fn === 'ABS' || fn === 'FLOOR' || fn === 'CEIL' || fn === 'CEILING';
      }
      return false;
    };

    const itemKinds = new Array<'left' | 'post' | 'factCol' | 'other'>(expandedItems.length).fill('other');
    const itemFactCols = new Array<number>(expandedItems.length).fill(-1);

    for (let i = 0; i < expandedItems.length; i++) {
      const expr = expandedItems[i].expr;
      const fn = itemFns[i];
      const used = new Set<number>();
      const resolvedAll = collectSources(expr, used);
      if (!resolvedAll) {
        factOtherFns.push(fn);
        continue;
      }
      const usesFact = used.has(factSrcIdx);
      const usesPost = postDim !== undefined && used.has(postDim.srcIdx);
      if (!usesFact && !usesPost) {
        leftOnlyItemFns.push(fn);
        itemKinds[i] = 'left';
      } else if (!usesFact && usesPost && used.size === 1) {
        postDimOnlyItemFns.push(fn);
        itemKinds[i] = 'post';
      } else if (expr.kind === 'column') {
        const ref = resolveColumnRef(expr.table, expr.name, sources);
        if (ref && ref.kind === 'source' && ref.srcIdx === factSrcIdx) {
          factDirectCols.push(ref.colIdx);
          itemKinds[i] = 'factCol';
          itemFactCols[i] = ref.colIdx;
        } else {
          factOtherFns.push(fn);
        }
      } else if (isPureNumericExpr(expr)) {
        factNumericFns.push(fn);
      } else {
        factOtherFns.push(fn);
      }
    }

    const plan: StreamingJoinViewPlan = {
      columns: expandedItems.map((i) => i.label),
      itemFns,
      itemKinds,
      itemFactCols,
      leftOnlyItemFns,
      postDimOnlyItemFns,
      factDirectCols,
      factNumericFns,
      factOtherFns,
      totalSources,
      factSrcIdx,
      factRootPage: factMaster.rootpage,
      factColCount,
      factRowidAliasIdx,
      factColMask,
      factMaxNeededCol,
      factKeyCol0,
      uniqueLeft,
      postDim,
      totalRows: null,
    };
    this.streamingJoinViewCache.set(key, plan);
    return plan;
  }

  /**
   * Builds or returns a cached lazy view plan (joined tuples + compiled item projection)
   * for non-aggregated, non-distinct, non-ordered views so pagination only projects the
   * visible page (e.g. 100 rows instead of 609,283 x 26 cells!).
   */
  private getOrBuildLazyViewPlan(viewName: string, sql: string): LazyViewPlan | null {
    const key = viewName.toLowerCase();
    const existing = this.lazyViewCache.get(key);
    if (existing) return existing;

    const asMatch = sql.match(/\bAS\s+([\s\S]+)$/i);
    if (!asMatch) return null;
    const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
    const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
    if (!stmt || stmt.kind !== 'select') return null;
    if (
      (stmt.unions && stmt.unions.length > 0) ||
      stmt.distinct ||
      stmt.orderBy.length > 0 ||
      stmt.groupBy.length > 0 ||
      stmt.limit !== undefined ||
      stmt.offset !== undefined
    ) {
      return null;
    }

    const start = performance.now();
    const execSubquery: SubqueryExecutor = (q) => this.executeSelect(q, start);
    const prepared = this.prepareSelectTuples(stmt, execSubquery);
    if (prepared.needsAggregation) return null;

    const itemFns = prepared.expandedItems.map((item) =>
      compileTupleExpr(item.expr, prepared.sources, undefined, undefined, execSubquery)
    );
    const plan: LazyViewPlan = {
      columns: prepared.expandedItems.map((i) => i.label),
      tuples: prepared.tuples,
      itemFns,
    };
    this.lazyViewCache.set(key, plan);
    return plan;
  }

  /**
   * Fast paginated read for uncached tables (B-Tree page slicing) and views (streaming
   * star-join pagination or lazy projection of only the requested [offset, offset + limit) slice).
   */
  readTablePageFast(
    name: string,
    offset: number,
    limit: number,
    needTotalRows = true
  ): { columns: string[]; rows: CellValue[][]; rowIndices: number[]; totalRows: number } | null {
    const key = name.toLowerCase();
    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master) return null;

    if (master.type === 'view') {
      const cachedView = this.viewCache.get(key);
      if (cachedView) {
        const rows = cachedView.rows.slice(offset, offset + limit);
        const rowIndices = new Array<number>(rows.length);
        for (let i = 0; i < rows.length; i++) rowIndices[i] = offset + i;
        return { columns: cachedView.columns, rows, rowIndices, totalRows: cachedView.rows.length };
      }
      if (!master.sql) return null;

      // Ultra-fast streaming paginated star-join path (zero 609k tuple allocations!)
      const streamPlan = this.getOrBuildStreamingJoinViewPlan(master.name, master.sql);
      if (streamPlan) {
        const countTotal = needTotalRows && streamPlan.totalRows === null;
        const { rows: factRows, totalMatched } = scanTableRowsPaginatedJoin(
          this.rawBytes,
          this.header,
          streamPlan.factRootPage,
          streamPlan.factColCount,
          streamPlan.factRowidAliasIdx,
          streamPlan.factKeyCol0,
          streamPlan.uniqueLeft,
          streamPlan.postDim ? streamPlan.postDim.factKeyCol : -1,
          streamPlan.postDim ? streamPlan.postDim.uniqueRight : undefined,
          offset,
          limit,
          countTotal,
          streamPlan.factColMask,
          streamPlan.factMaxNeededCol
        );
        if (countTotal) {
          streamPlan.totalRows = totalMatched;
        }
        const numCols = streamPlan.itemFns.length;
        const rows = new Array<CellValue[]>(factRows.length);
        const rowIndices = new Array<number>(factRows.length);
        const postDim = streamPlan.postDim;
        for (let i = 0; i < factRows.length; i++) {
          const fr = factRows[i];
          const lt = streamPlan.uniqueLeft.get(fr[streamPlan.factKeyCol0])!;
          const t = lt.slice();
          t[streamPlan.factSrcIdx] = fr;
          if (postDim) {
            t[postDim.srcIdx] = postDim.uniqueRight.get(fr[postDim.factKeyCol])!;
          }
          const vals = new Array<CellValue>(numCols);
          for (let c = 0; c < numCols; c++) {
            vals[c] = streamPlan.itemFns[c](t, vals);
          }
          rows[i] = vals;
          rowIndices[i] = offset + i;
        }
        return {
          columns: streamPlan.columns,
          rows,
          rowIndices,
          totalRows: streamPlan.totalRows ?? totalMatched,
        };
      }

      const plan = this.getOrBuildLazyViewPlan(master.name, master.sql);
      if (!plan) return null;
      const totalRows = plan.tuples.length;
      const startIdx = Math.min(Math.max(0, offset), totalRows);
      const endIdx = Math.min(startIdx + limit, totalRows);
      const count = Math.max(0, endIdx - startIdx);
      const numCols = plan.itemFns.length;
      const rows = new Array<CellValue[]>(count);
      const rowIndices = new Array<number>(count);
      for (let i = 0; i < count; i++) {
        const t = plan.tuples[startIdx + i];
        const vals = new Array<CellValue>(numCols);
        for (let c = 0; c < numCols; c++) {
          vals[c] = plan.itemFns[c](t, vals);
        }
        rows[i] = vals;
        rowIndices[i] = startIdx + i;
      }
      return { columns: plan.columns, rows, rowIndices, totalRows };
    }

    if (this.tableCache.has(key)) return null;
    if (master.rootpage <= 0) return null;

    const colInfos = this.getTableColumns(master.name);
    const rowidAliasIdx = getRowidAliasIndex(colInfos);
    const { rows: btreeRows, totalRows } = readTableBTreeSlice(
      this.rawBytes,
      this.header,
      master.rootpage,
      offset,
      limit
    );

    const colNames =
      colInfos.length > 0
        ? colInfos.map((c) => c.name)
        : btreeRows[0]?.values.map((_, i) => `col_${i + 1}`) ?? [];

    const rows: CellValue[][] = btreeRows.map((r) => {
      const vals = colNames.map((_, i) => (i < r.values.length ? r.values[i] : null));
      if (rowidAliasIdx >= 0 && vals[rowidAliasIdx] === null) {
        vals[rowidAliasIdx] = r.rowid;
      }
      return vals;
    });

    const rowIndices = rows.map((_, i) => offset + i);
    return { columns: colNames, rows, rowIndices, totalRows };
  }

  searchTablePageFast(
    name: string,
    searchTerm: string,
    offset: number,
    limit: number
  ): { columns: string[]; rows: CellValue[][]; rowIndices: number[]; totalRows: number } | null {
    const key = name.toLowerCase();
    const queryLower = searchTerm.toLowerCase();
    const canMatchNumber = /^[0-9.+\-e]+$/.test(queryLower);

    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master) return null;

    // Fast path 1: uncached StreamingJoinViewPlan SQL views (e.g. Invoices, Order Details Extended)
    if (master.type === 'view') {
      if (this.viewCache.has(key)) return null;
      if (!master.sql) return null;
      const plan = this.getOrBuildStreamingJoinViewPlan(master.name, master.sql);
      if (!plan) return null;

      const cellMatches = (val: CellValue): boolean => {
        if (val === null) return false;
        if (typeof val === 'number') return canMatchNumber && String(val).includes(queryLower);
        if (typeof val === 'string') return val.toLowerCase().includes(queryLower);
        return false;
      };

      const tmpRow: CellValue[] = [];

      // 1. Pre-match small left-dimension tuples once (e.g. 16k Orders instead of 609k joined rows)
      const matchedLeftKeys = new Set<CellValue>();
      const leftFns = plan.leftOnlyItemFns;
      if (leftFns.length > 0) {
        const leftLen = leftFns.length;
        for (const [k, leftTuple] of plan.uniqueLeft) {
          for (let f = 0; f < leftLen; f++) {
            if (cellMatches(leftFns[f](leftTuple, tmpRow))) {
              matchedLeftKeys.add(k);
              break;
            }
          }
        }
      }

      // 2. Pre-match post-dimension table once (e.g. 77 Products)
      const matchedPostDimKeys = new Set<CellValue>();
      const postDim = plan.postDim;
      const postFns = plan.postDimOnlyItemFns;
      if (postDim && postFns.length > 0) {
        const postTuple: RowTuple = new Array(plan.totalSources).fill(null);
        const postLen = postFns.length;
        for (const [k, postRow] of postDim.uniqueRight) {
          postTuple[postDim.srcIdx] = postRow;
          for (let f = 0; f < postLen; f++) {
            if (cellMatches(postFns[f](postTuple, tmpRow))) {
              matchedPostDimKeys.add(k);
              break;
            }
          }
        }
      }

      // 3. Stream fact table B-Tree directly with single scratch row buffer; materialize only visible page
      const pageRows: CellValue[][] = [];
      const pageRowIndices: number[] = [];
      const endOffset = offset + limit;
      const numCols = plan.itemFns.length;
      const curTuple: RowTuple = new Array(plan.totalSources).fill(null);
      const factDirectCols = plan.factDirectCols;
      const factDirectLen = factDirectCols.length;
      const factNumericFns = plan.factNumericFns;
      const factNumericLen = factNumericFns.length;
      const factOtherFns = plan.factOtherFns;
      const factOtherLen = factOtherFns.length;
      const needEvalFactFns = factOtherLen > 0 || (canMatchNumber && factNumericLen > 0);
      const factKeyCol0 = plan.factKeyCol0;
      const factSrcIdx = plan.factSrcIdx;
      const uniqueLeft = plan.uniqueLeft;

      let viewRowIdx = 0;
      let totalMatched = 0;

      scanTableRowsDirect(
        this.rawBytes,
        this.header,
        plan.factRootPage,
        plan.factColCount,
        plan.factRowidAliasIdx,
        (factRow) => {
          const k0 = factRow[factKeyCol0];
          const leftTuple = uniqueLeft.get(k0);
          if (!leftTuple) return;

          let postRow: CellValue[] | undefined;
          let k1: CellValue = null;
          if (postDim) {
            k1 = factRow[postDim.factKeyCol];
            postRow = postDim.uniqueRight.get(k1);
            if (!postRow) return;
          }

          const curRowIdx = viewRowIdx++;
          let matched =
            matchedLeftKeys.has(k0) || (postDim !== undefined && matchedPostDimKeys.has(k1));

          if (!matched) {
            for (let i = 0; i < factDirectLen; i++) {
              const cell = factRow[factDirectCols[i]];
              if (cell === null) continue;
              if (typeof cell === 'number') {
                if (canMatchNumber && String(cell).includes(queryLower)) {
                  matched = true;
                  break;
                }
              } else if (typeof cell === 'string') {
                if (cell.toLowerCase().includes(queryLower)) {
                  matched = true;
                  break;
                }
              }
            }
          }

          let tupleReady = false;
          if (!matched && needEvalFactFns) {
            for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
            curTuple[factSrcIdx] = factRow;
            if (postDim) curTuple[postDim.srcIdx] = postRow!;
            tupleReady = true;

            for (let f = 0; f < factOtherLen; f++) {
              if (cellMatches(factOtherFns[f](curTuple, tmpRow))) {
                matched = true;
                break;
              }
            }
            if (!matched && canMatchNumber) {
              for (let f = 0; f < factNumericLen; f++) {
                if (cellMatches(factNumericFns[f](curTuple, tmpRow))) {
                  matched = true;
                  break;
                }
              }
            }
          }

          if (matched) {
            const mIdx = totalMatched++;
            if (mIdx >= offset && mIdx < endOffset) {
              if (!tupleReady) {
                for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
                curTuple[factSrcIdx] = factRow;
                if (postDim) curTuple[postDim.srcIdx] = postRow!;
              }
              const vals = new Array<CellValue>(numCols);
              for (let c = 0; c < numCols; c++) {
                vals[c] = plan.itemFns[c](curTuple, vals);
              }
              pageRows.push(vals);
              pageRowIndices.push(curRowIdx);
            }
          }
        },
        plan.factColMask,
        plan.factMaxNeededCol
      );

      return {
        columns: plan.columns,
        rows: pageRows,
        rowIndices: pageRowIndices,
        totalRows: totalMatched,
      };
    }

    // Fast path 2: uncached physical tables
    if (this.tableCache.has(key)) return null;
    if (master.rootpage <= 0) return null;

    const colInfos = this.getTableColumns(master.name);
    if (colInfos.length === 0) return null;
    const rowidAliasIdx = getRowidAliasIndex(colInfos);
    const { rows, rowIndices, totalRows } = searchTableRowsPageDirect(
      this.rawBytes,
      this.header,
      master.rootpage,
      colInfos.length,
      rowidAliasIdx,
      queryLower,
      offset,
      limit
    );
    return {
      columns: colInfos.map((c) => c.name),
      rows,
      rowIndices,
      totalRows,
    };
  }

  sortTablePageFast(
    name: string,
    sortColumn: string,
    sortDirection: 'ASC' | 'DESC',
    offset: number,
    limit: number,
    searchTerm?: string,
    allowIndexOrder = false
  ): { columns: string[]; rows: CellValue[][]; rowIndices: number[]; totalRows: number } | null {
    const key = name.toLowerCase();
    const sortColLower = sortColumn.toLowerCase();
    const desc = sortDirection === 'DESC';
    const hasSearch = searchTerm !== undefined && searchTerm !== '';
    const queryLower = hasSearch ? searchTerm!.toLowerCase() : '';
    const canMatchNumber = hasSearch ? /^[0-9.+\-e]+$/.test(queryLower) : false;

    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master) return null;

    // Fast path 1: uncached StreamingJoinViewPlan SQL views (e.g. Invoices, Order Details Extended)
    if (master.type === 'view') {
      if (this.viewCache.has(key) || !master.sql) return null;
      const plan = this.getOrBuildStreamingJoinViewPlan(master.name, master.sql);
      if (!plan) return null;

      const sortColIdx = plan.columns.findIndex((c) => c.toLowerCase() === sortColLower);
      if (sortColIdx === -1) return null;

      const k = offset + limit;
      if (k <= 0 && !hasSearch) {
        return { columns: plan.columns, rows: [], rowIndices: [], totalRows: plan.totalRows ?? 0 };
      }

      const sortKind = plan.itemKinds[sortColIdx];
      const sortFn = plan.itemFns[sortColIdx];
      const sortFactCol = plan.itemFactCols[sortColIdx];
      const tmpRow: CellValue[] = [];

      const cellMatches = (val: CellValue): boolean => {
        if (val === null) return false;
        if (typeof val === 'number') return canMatchNumber && String(val).includes(queryLower);
        if (typeof val === 'string') return val.toLowerCase().includes(queryLower);
        return false;
      };

      // Optional pre-match of small dimension tables when searching + sorting together
      let matchedLeftKeys: Set<CellValue> | null = null;
      let matchedPostDimKeys: Set<CellValue> | null = null;
      if (hasSearch) {
        matchedLeftKeys = new Set<CellValue>();
        const leftFns = plan.leftOnlyItemFns;
        if (leftFns.length > 0) {
          const leftLen = leftFns.length;
          for (const [lk, leftTuple] of plan.uniqueLeft) {
            for (let f = 0; f < leftLen; f++) {
              if (cellMatches(leftFns[f](leftTuple, tmpRow))) {
                matchedLeftKeys.add(lk);
                break;
              }
            }
          }
        }
        matchedPostDimKeys = new Set<CellValue>();
        const postFns = plan.postDimOnlyItemFns;
        if (plan.postDim && postFns.length > 0) {
          const postTuple: RowTuple = new Array(plan.totalSources).fill(null);
          const postLen = postFns.length;
          for (const [pk, postRow] of plan.postDim.uniqueRight) {
            postTuple[plan.postDim.srcIdx] = postRow;
            for (let f = 0; f < postLen; f++) {
              if (cellMatches(postFns[f](postTuple, tmpRow))) {
                matchedPostDimKeys.add(pk);
                break;
              }
            }
          }
        }
      }

      let leftSortMap: Map<CellValue, CellValue> | null = null;
      if (sortKind === 'left') {
        leftSortMap = new Map<CellValue, CellValue>();
        for (const [lk, leftTuple] of plan.uniqueLeft) {
          leftSortMap.set(lk, sortFn(leftTuple, tmpRow));
        }
      }

      let postSortMap: Map<CellValue, CellValue> | null = null;
      if (sortKind === 'post' && plan.postDim) {
        postSortMap = new Map<CellValue, CellValue>();
        const postTuple: RowTuple = new Array(plan.totalSources).fill(null);
        for (const [pk, postRow] of plan.postDim.uniqueRight) {
          postTuple[plan.postDim.srcIdx] = postRow;
          postSortMap.set(pk, sortFn(postTuple, tmpRow));
        }
      }

      // Bounded size-K max-heap (worst element at index 0)
      const heapCap = Math.max(1, k);
      const heapVals = new Array<CellValue>(heapCap);
      const heapRowids = new Float64Array(heapCap);
      const heapRowIndices = new Int32Array(heapCap);
      let heapSize = 0;
      let viewRowIdx = 0;
      let totalRows = 0;

      const isWorse = (va: CellValue, ia: number, vb: CellValue, ib: number): boolean => {
        if (va !== vb) {
          if (va === null) return desc;
          if (vb === null) return !desc;
          let cmp = 0;
          if (typeof va === 'number' && typeof vb === 'number') {
            cmp = va < vb ? -1 : 1;
          } else if (typeof va === 'string' && typeof vb === 'string') {
            cmp = va < vb ? -1 : 1;
          } else {
            const sa = String(va);
            const sb = String(vb);
            cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
          }
          const ordered = desc ? -cmp : cmp;
          return ordered > 0;
        }
        return ia > ib;
      };

      const siftUp = (idx: number) => {
        const val = heapVals[idx];
        const rid = heapRowids[idx];
        const rIdx = heapRowIndices[idx];
        while (idx > 0) {
          const parent = (idx - 1) >> 1;
          if (isWorse(val, rIdx, heapVals[parent], heapRowIndices[parent])) {
            heapVals[idx] = heapVals[parent];
            heapRowids[idx] = heapRowids[parent];
            heapRowIndices[idx] = heapRowIndices[parent];
            idx = parent;
          } else {
            break;
          }
        }
        heapVals[idx] = val;
        heapRowids[idx] = rid;
        heapRowIndices[idx] = rIdx;
      };

      const siftDown = (idx: number) => {
        const val = heapVals[idx];
        const rid = heapRowids[idx];
        const rIdx = heapRowIndices[idx];
        const half = heapSize >> 1;
        while (idx < half) {
          let child = (idx << 1) + 1;
          const right = child + 1;
          if (
            right < heapSize &&
            isWorse(heapVals[right], heapRowIndices[right], heapVals[child], heapRowIndices[child])
          ) {
            child = right;
          }
          if (isWorse(heapVals[child], heapRowIndices[child], val, rIdx)) {
            heapVals[idx] = heapVals[child];
            heapRowids[idx] = heapRowids[child];
            heapRowIndices[idx] = heapRowIndices[child];
            idx = child;
          } else {
            break;
          }
        }
        heapVals[idx] = val;
        heapRowids[idx] = rid;
        heapRowIndices[idx] = rIdx;
      };

      const curTuple: RowTuple = new Array(plan.totalSources).fill(null);
      const uniqueLeft = plan.uniqueLeft;
      const postDim = plan.postDim;
      const factKeyCol0 = plan.factKeyCol0;
      const factSrcIdx = plan.factSrcIdx;
      const factDirectCols = plan.factDirectCols;
      const factDirectLen = factDirectCols.length;
      const factNumericFns = plan.factNumericFns;
      const factNumericLen = factNumericFns.length;
      const factOtherFns = plan.factOtherFns;
      const factOtherLen = factOtherFns.length;
      const needEvalFactFns = factOtherLen > 0 || (canMatchNumber && factNumericLen > 0);

      // Narrow fact column mask when NOT searching and sorting by a left/post/single-fact column
      let scanColMask = plan.factColMask;
      let scanMaxNeeded = plan.factMaxNeededCol;
      if (!hasSearch && (sortKind === 'left' || sortKind === 'post' || sortKind === 'factCol')) {
        const m = new Uint8Array(plan.factColCount);
        m[factKeyCol0] = 1;
        let mx = factKeyCol0;
        if (postDim) {
          m[postDim.factKeyCol] = 1;
          if (postDim.factKeyCol > mx) mx = postDim.factKeyCol;
        }
        if (sortKind === 'factCol' && sortFactCol >= 0) {
          m[sortFactCol] = 1;
          if (sortFactCol > mx) mx = sortFactCol;
        }
        scanColMask = m;
        scanMaxNeeded = mx;
      }

      scanTableRowsDirect(
        this.rawBytes,
        this.header,
        plan.factRootPage,
        plan.factColCount,
        plan.factRowidAliasIdx,
        (factRow, rowid) => {
          const k0 = factRow[factKeyCol0];
          const leftTuple = uniqueLeft.get(k0);
          if (!leftTuple) return;
          let postRow: CellValue[] | undefined;
          let k1: CellValue = null;
          if (postDim) {
            k1 = factRow[postDim.factKeyCol];
            postRow = postDim.uniqueRight.get(k1);
            if (!postRow) return;
          }

          const rIdx = viewRowIdx++;
          let tupleReady = false;

          if (hasSearch) {
            let matched =
              matchedLeftKeys!.has(k0) || (postDim !== undefined && matchedPostDimKeys!.has(k1));
            if (!matched) {
              for (let i = 0; i < factDirectLen; i++) {
                const cell = factRow[factDirectCols[i]];
                if (cell === null) continue;
                if (typeof cell === 'number') {
                  if (canMatchNumber && String(cell).includes(queryLower)) {
                    matched = true;
                    break;
                  }
                } else if (typeof cell === 'string') {
                  if (cell.toLowerCase().includes(queryLower)) {
                    matched = true;
                    break;
                  }
                }
              }
            }
            if (!matched && needEvalFactFns) {
              for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
              curTuple[factSrcIdx] = factRow;
              if (postDim) curTuple[postDim.srcIdx] = postRow!;
              tupleReady = true;
              for (let f = 0; f < factOtherLen; f++) {
                if (cellMatches(factOtherFns[f](curTuple, tmpRow))) {
                  matched = true;
                  break;
                }
              }
              if (!matched && canMatchNumber) {
                for (let f = 0; f < factNumericLen; f++) {
                  if (cellMatches(factNumericFns[f](curTuple, tmpRow))) {
                    matched = true;
                    break;
                  }
                }
              }
            }
            if (!matched) return;
          }

          totalRows++;
          if (k <= 0) return;

          let val: CellValue;
          if (leftSortMap !== null) {
            val = leftSortMap.get(k0) ?? null;
          } else if (postSortMap !== null) {
            val = postSortMap.get(k1) ?? null;
          } else if (sortKind === 'factCol') {
            val = factRow[sortFactCol];
          } else {
            if (!tupleReady) {
              for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
              curTuple[factSrcIdx] = factRow;
              if (postDim) curTuple[postDim.srcIdx] = postRow!;
            }
            val = sortFn(curTuple, tmpRow);
          }

          if (heapSize < k) {
            heapVals[heapSize] = val;
            heapRowids[heapSize] = rowid;
            heapRowIndices[heapSize] = rIdx;
            siftUp(heapSize++);
          } else if (isWorse(heapVals[0], heapRowIndices[0], val, rIdx)) {
            heapVals[0] = val;
            heapRowids[0] = rowid;
            heapRowIndices[0] = rIdx;
            siftDown(0);
          }
        },
        scanColMask,
        scanMaxNeeded
      );

      if (!hasSearch) {
        plan.totalRows = totalRows;
      }

      const order = new Array<number>(heapSize);
      for (let i = 0; i < heapSize; i++) order[i] = i;
      order.sort((a, b) => {
        const va = heapVals[a];
        const vb = heapVals[b];
        if (va !== vb) {
          if (va === null) return desc ? 1 : -1;
          if (vb === null) return desc ? -1 : 1;
          let cmp = 0;
          if (typeof va === 'number' && typeof vb === 'number') {
            cmp = va < vb ? -1 : 1;
          } else if (typeof va === 'string' && typeof vb === 'string') {
            cmp = va < vb ? -1 : 1;
          } else {
            const sa = String(va);
            const sb = String(vb);
            cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
          }
          return desc ? -cmp : cmp;
        }
        return heapRowIndices[a] - heapRowIndices[b];
      });

      const end = Math.min(offset + limit, heapSize);
      const count = Math.max(0, end - offset);
      const rows = new Array<CellValue[]>(count);
      const rowIndices = new Array<number>(count);
      const numCols = plan.itemFns.length;

      for (let i = 0; i < count; i++) {
        const slot = order[offset + i];
        rowIndices[i] = heapRowIndices[slot];
        const factRow = findRowByRowid(
          this.rawBytes,
          this.header,
          plan.factRootPage,
          heapRowids[slot],
          plan.factColCount,
          plan.factRowidAliasIdx,
          plan.factColMask,
          plan.factMaxNeededCol
        );
        if (!factRow) {
          rows[i] = new Array<CellValue>(numCols).fill(null);
          continue;
        }
        const leftTuple = uniqueLeft.get(factRow[factKeyCol0])!;
        for (let s = 0; s < leftTuple.length; s++) curTuple[s] = leftTuple[s];
        curTuple[factSrcIdx] = factRow;
        if (postDim) curTuple[postDim.srcIdx] = postDim.uniqueRight.get(factRow[postDim.factKeyCol])!;

        const vals = new Array<CellValue>(numCols);
        for (let c = 0; c < numCols; c++) {
          vals[c] = plan.itemFns[c](curTuple, vals);
        }
        rows[i] = vals;
      }

      return { columns: plan.columns, rows, rowIndices, totalRows };
    }

    // Fast path 2: uncached physical tables
    if (this.tableCache.has(key)) return null;
    if (master.rootpage <= 0) return null;

    const colInfos = this.getTableColumns(master.name);
    if (colInfos.length === 0) return null;
    const colNames = colInfos.map((c) => c.name);
    const sortColIdx = colNames.findIndex((c) => c.toLowerCase() === sortColLower);
    if (sortColIdx === -1) return null;

    const rowidAliasIdx = getRowidAliasIndex(colInfos);

    // O(log N + K) B-Tree ordered slice when sorting by PK rowid (ASC/DESC) without search
    if (!hasSearch && sortColIdx === rowidAliasIdx) {
      const totalRows = this.getCachedRowCount(master.name, master.rootpage);
      if (!desc) {
        const { rows: btreeRows } = readTableBTreeSlice(
          this.rawBytes,
          this.header,
          master.rootpage,
          offset,
          limit
        );
        const rows = btreeRows.map((r) => {
          const vals = colNames.map((_, i) => (i < r.values.length ? r.values[i] : null));
          if (rowidAliasIdx >= 0 && vals[rowidAliasIdx] === null) vals[rowidAliasIdx] = r.rowid;
          return vals;
        });
        const rowIndices = rows.map((_, i) => offset + i);
        return { columns: colNames, rows, rowIndices, totalRows };
      } else {
        const rows = readTableBTreeSliceReverse(
          this.rawBytes,
          this.header,
          master.rootpage,
          colInfos.length,
          rowidAliasIdx,
          offset,
          limit
        );
        const rowIndices = rows.map((_, i) => totalRows - 1 - (offset + i));
        return { columns: colNames, rows, rowIndices, totalRows };
      }
    }

    // O(log N + K) Secondary Index ordered slice for SQL ORDER BY indexed_col [ASC|DESC] LIMIT K
    if (!hasSearch && allowIndexOrder) {
      const idxRoot = this.getIndexRootPage(master.name, colNames[sortColIdx]);
      if (idxRoot !== null) {
        const rowids = readIndexBTreeSlice(
          this.rawBytes,
          this.header,
          idxRoot,
          desc,
          offset,
          limit
        );
        if (rowids !== null) {
          const rows: CellValue[][] = [];
          const rowIndices: number[] = [];
          for (let i = 0; i < rowids.length; i++) {
            const row = findRowByRowid(
              this.rawBytes,
              this.header,
              master.rootpage,
              rowids[i],
              colInfos.length,
              rowidAliasIdx
            );
            if (row !== null) {
              rows.push(row);
              rowIndices.push(offset + i);
            }
          }
          const totalRows = this.getCachedRowCount(master.name, master.rootpage);
          return { columns: colNames, rows, rowIndices, totalRows };
        }
      }
    }

    const { rows, rowIndices, totalRows } = sortTableRowsPageDirect(
      this.rawBytes,
      this.header,
      master.rootpage,
      colInfos.length,
      rowidAliasIdx,
      sortColIdx,
      desc,
      offset,
      limit,
      hasSearch ? queryLower : undefined
    );
    return {
      columns: colNames,
      rows,
      rowIndices,
      totalRows,
    };
  }

  readTableData(name: string): TableData {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached;

    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return {
        columns: ['type', 'name', 'tbl_name', 'rootpage', 'sql'],
        rows: this.masterRows.map((r) => [r.type, r.name, r.tbl_name, r.rootpage, r.sql]),
      };
    }

    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master) {
      throw new Error(`No such table or view: "${name}"`);
    }

    if (master.type === 'view') {
      const cachedView = this.viewCache.get(key);
      if (cachedView) return cachedView;
      if (!master.sql) {
        throw new Error(`View "${name}" has no SQL definition.`);
      }
      const asMatch = master.sql.match(/\bAS\s+([\s\S]+)$/i);
      if (!asMatch) {
        throw new Error(`Could not parse view SQL for "${name}".`);
      }
      const results = this.exec(asMatch[1]);
      const first = results[0];
      const viewData: TableData = {
        columns: first?.columns ?? [],
        rows: first?.values ?? [],
      };
      this.viewCache.set(key, viewData);
      return viewData;
    }

    const colInfos = this.getTableColumns(master.name);
    const rowidAliasIdx = getRowidAliasIndex(colInfos);
    const rows: CellValue[][] =
      master.rootpage > 0
        ? readTableRowsDirect(this.rawBytes, this.header, master.rootpage, colInfos.length, rowidAliasIdx)
        : [];

    const colNames =
      colInfos.length > 0
        ? colInfos.map((c) => c.name)
        : rows[0]?.map((_, i) => `col_${i + 1}`) ?? [];

    const tableData: TableData = { columns: colNames, rows };
    this.tableCache.set(key, tableData);
    this.projectedTableCache.delete(key);
    return tableData;
  }

  /**
   * Reads a table's rows for a SELECT query with B-Tree projection pushdown:
   * if the full table isn't cached yet and only a subset of columns is referenced,
   * decodes only those columns directly from the B-Tree and caches the projected rows.
   */
  private readTableRowsForQuery(name: string, neededCols?: Set<number>): CellValue[][] {
    const key = name.toLowerCase();
    const cached = this.tableCache.get(key);
    if (cached) return cached.rows;

    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return this.readTableData(name).rows;
    }

    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master || master.type !== 'table' || master.rootpage <= 0) {
      return this.readTableData(name).rows;
    }

    const colInfos = this.getTableColumns(master.name);
    const colCount = colInfos.length;
    if (!neededCols || colCount === 0 || neededCols.size >= colCount) {
      return this.readTableData(name).rows;
    }

    const projCached = this.projectedTableCache.get(key);
    if (projCached) {
      let allCovered = true;
      for (const c of neededCols) {
        if (c >= projCached.colMask.length || projCached.colMask[c] === 0) {
          allCovered = false;
          break;
        }
      }
      if (allCovered) return projCached.rows;
    }

    const colMask = new Uint8Array(colCount);
    let maxNeededCol = -1;
    for (const c of neededCols) {
      if (c >= 0 && c < colCount) {
        colMask[c] = 1;
        if (c > maxNeededCol) maxNeededCol = c;
      }
    }

    const rowidAliasIdx = getRowidAliasIndex(colInfos);
    const rows = readTableRowsDirect(
      this.rawBytes,
      this.header,
      master.rootpage,
      colCount,
      rowidAliasIdx,
      colMask,
      maxNeededCol
    );
    this.projectedTableCache.set(key, { colMask, rows });
    return rows;
  }

  private ensureMutableTable(tableName: string): { master: MasterRow; data: TableData; cols: ColumnInfo[] } {
    const key = tableName.toLowerCase();
    const master = this.masterRows.find((r) => r.type === 'table' && r.name.toLowerCase() === key);
    if (!master) {
      throw new Error(`Table "${tableName}" does not exist (views are read-only).`);
    }
    const data = this.readTableData(master.name);
    const cols = this.getTableColumns(master.name);
    return { master, data, cols };
  }

  // --------------------------------------------------------------------------
  // Direct UI Mutation APIs
  // --------------------------------------------------------------------------

  updateCell(tableName: string, rowIndex: number, colIndex: number, newValue: CellValue): void {
    const { data } = this.ensureMutableTable(tableName);
    if (rowIndex < 0 || rowIndex >= data.rows.length) {
      throw new Error(`Row index ${rowIndex} out of range.`);
    }
    if (colIndex < 0 || colIndex >= data.columns.length) {
      throw new Error(`Column index ${colIndex} out of range.`);
    }
    data.rows[rowIndex][colIndex] = newValue;
    this.isDirty = true;
  }

  insertRow(tableName: string, values: CellValue[]): void {
    const { data, cols } = this.ensureMutableTable(tableName);
    const rowidIdx = getRowidAliasIndex(cols);

    const row: CellValue[] = cols.map((col, idx) => {
      const val = idx < values.length ? values[idx] : undefined;
      if (val !== undefined) return val;
      return parseDefaultLiteral(col.dflt_value);
    });

    // Auto-increment INTEGER PRIMARY KEY when null
    if (rowidIdx >= 0 && (row[rowidIdx] === null || row[rowidIdx] === undefined)) {
      let maxId = 0;
      for (const existing of data.rows) {
        const v = existing[rowidIdx];
        if (typeof v === 'number' && v > maxId) maxId = v;
      }
      row[rowidIdx] = maxId + 1;
    }

    data.rows.push(row);
    this.isDirty = true;
  }

  deleteRow(tableName: string, rowIndex: number): void {
    const { data } = this.ensureMutableTable(tableName);
    if (rowIndex < 0 || rowIndex >= data.rows.length) {
      throw new Error(`Row index ${rowIndex} out of range.`);
    }
    data.rows.splice(rowIndex, 1);
    this.isDirty = true;
  }

  createTable(name: string, drafts: NewColumnDraft[]): void {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Table name cannot be empty.');
    if (drafts.length === 0) throw new Error('A table must have at least one column.');

    const key = trimmed.toLowerCase();
    if (this.masterRows.some((r) => r.name.toLowerCase() === key)) {
      throw new Error(`A table or object named "${trimmed}" already exists.`);
    }

    const colDefs = drafts.map(formatColumnDefSql).join(',\n  ');
    const sql = `CREATE TABLE ${quoteIdent(trimmed)} (\n  ${colDefs}\n)`;
    this.registerCreatedTable(trimmed, sql);
  }

  private registerCreatedTable(name: string, sql: string): void {
    const key = name.toLowerCase();
    const cols = parseCreateTableColumns(sql);
    if (cols.length === 0) {
      throw new Error('Could not parse any columns from CREATE TABLE statement.');
    }

    this.masterRows.push({
      type: 'table',
      name,
      tbl_name: name,
      rootpage: 0,
      sql,
    });
    this.columnsCache.set(key, cols);
    this.tableCache.set(key, {
      columns: cols.map((c) => c.name),
      rows: [],
    });
    this.isDirty = true;
  }

  addColumn(tableName: string, draft: NewColumnDraft): void {
    const colDefSql = formatColumnDefSql(draft);
    this.addColumnFromSql(tableName, colDefSql);
  }

  private addColumnFromSql(tableName: string, colDefSql: string): void {
    const { master, data, cols } = this.ensureMutableTable(tableName);
    const parsed = parseCreateTableColumns(`CREATE TABLE __tmp (${colDefSql})`);
    if (parsed.length === 0) {
      throw new Error(`Invalid column definition: "${colDefSql}"`);
    }
    const newCol = parsed[0];
    if (cols.some((c) => c.name.toLowerCase() === newCol.name.toLowerCase())) {
      throw new Error(`Column "${newCol.name}" already exists on "${master.name}".`);
    }

    newCol.cid = cols.length;
    const defaultVal = parseDefaultLiteral(newCol.dflt_value);

    // Update DDL sql
    if (master.sql) {
      const closeIdx = master.sql.lastIndexOf(')');
      if (closeIdx !== -1) {
        master.sql =
          master.sql.slice(0, closeIdx).trimEnd() + `,\n  ${colDefSql}\n)`;
      }
    }

    cols.push(newCol);
    data.columns.push(newCol.name);
    for (const row of data.rows) {
      row.push(defaultVal);
    }

    this.isDirty = true;
  }

  dropTable(tableName: string): void {
    const key = tableName.toLowerCase();
    const idx = this.masterRows.findIndex(
      (r) => r.type === 'table' && r.name.toLowerCase() === key
    );
    if (idx === -1) {
      throw new Error(`No such table: "${tableName}"`);
    }
    this.masterRows.splice(idx, 1);
    this.tableCache.delete(key);
    this.columnsCache.delete(key);
    this.isDirty = true;
  }

  private validateSelectSql(selectSql: string): string {
    const cleaned = selectSql.trim().replace(/;+\s*$/, '');
    if (!cleaned) {
      throw new Error('View SQL query cannot be empty.');
    }
    const tokens = tokenize(cleaned);
    const parser = new SqlParser(tokens, cleaned);
    const stmt = parser.parseSingle();
    if (!stmt || stmt.kind !== 'select') {
      throw new Error('A view definition must be a valid SELECT statement.');
    }
    return cleaned;
  }

  createView(name: string, selectSql: string): void {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('View name cannot be empty.');
    const key = trimmed.toLowerCase();
    if (this.masterRows.some((r) => r.name.toLowerCase() === key)) {
      throw new Error(`A table or view named "${trimmed}" already exists.`);
    }
    const cleanSelect = this.validateSelectSql(selectSql);
    const sql = `CREATE VIEW ${quoteIdent(trimmed)} AS\n${cleanSelect}`;
    this.masterRows.push({
      type: 'view',
      name: trimmed,
      tbl_name: trimmed,
      rootpage: 0,
      sql,
    });
    this.columnsCache.delete(key);
    this.isDirty = true;
  }

  updateView(oldName: string, newName: string, selectSql: string): void {
    const oldKey = oldName.toLowerCase();
    const master = this.masterRows.find(
      (r) => r.type === 'view' && r.name.toLowerCase() === oldKey
    );
    if (!master) {
      throw new Error(`No such view: "${oldName}"`);
    }
    const trimmedNew = newName.trim();
    if (!trimmedNew) throw new Error('View name cannot be empty.');
    const newKey = trimmedNew.toLowerCase();
    if (
      newKey !== oldKey &&
      this.masterRows.some((r) => r.name.toLowerCase() === newKey)
    ) {
      throw new Error(`A table or view named "${trimmedNew}" already exists.`);
    }
    const cleanSelect = this.validateSelectSql(selectSql);
    master.name = trimmedNew;
    master.tbl_name = trimmedNew;
    master.sql = `CREATE VIEW ${quoteIdent(trimmedNew)} AS\n${cleanSelect}`;
    this.columnsCache.delete(oldKey);
    this.columnsCache.delete(newKey);
    this.isDirty = true;
  }

  dropView(viewName: string): void {
    const key = viewName.toLowerCase();
    const idx = this.masterRows.findIndex(
      (r) => r.type === 'view' && r.name.toLowerCase() === key
    );
    if (idx === -1) {
      throw new Error(`No such view: "${viewName}"`);
    }
    this.masterRows.splice(idx, 1);
    this.columnsCache.delete(key);
    this.isDirty = true;
  }

  // --------------------------------------------------------------------------
  // SQL Execution (Read + Write)
  // --------------------------------------------------------------------------

  exec(sql: string): QueryResult[] {
    const rawParts = splitSqlStatements(sql);
    const results: QueryResult[] = [];

    for (const part of rawParts) {
      const start = performance.now();
      const tokens = tokenize(part);
      const parser = new SqlParser(tokens, part);
      const stmt = parser.parseSingle();
      if (!stmt) continue;

      switch (stmt.kind) {
        case 'pragma':
          results.push(this.executePragma(stmt, start));
          break;
        case 'select':
          results.push(this.executeSelect(stmt, start));
          break;
        case 'insert':
          results.push(this.executeInsert(stmt, start));
          break;
        case 'update':
          results.push(this.executeUpdate(stmt, start));
          break;
        case 'delete':
          results.push(this.executeDelete(stmt, start));
          break;
        case 'begin':
          if (this.txBaseSnapshot) {
            throw new Error('cannot start a transaction within a transaction');
          }
          this.txBaseSnapshot = this.takeSnapshot();
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'commit':
          this.txBaseSnapshot = null;
          this.savepoints = [];
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'rollback':
          if (stmt.savepoint) {
            const spName = stmt.savepoint.toLowerCase();
            let idx = -1;
            for (let i = this.savepoints.length - 1; i >= 0; i--) {
              if (this.savepoints[i].name === spName) {
                idx = i;
                break;
              }
            }
            if (idx === -1) throw new Error(`no such savepoint: ${stmt.savepoint}`);
            this.restoreSnapshot(this.savepoints[idx].snapshot);
            // SQLite keeps the savepoint active after ROLLBACK TO SAVEPOINT
            this.savepoints = this.savepoints.slice(0, idx + 1);
            this.savepoints[idx] = { name: spName, snapshot: this.takeSnapshot() };
          } else {
            if (this.txBaseSnapshot) {
              this.restoreSnapshot(this.txBaseSnapshot);
            }
            this.txBaseSnapshot = null;
            this.savepoints = [];
          }
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'savepoint':
          this.savepoints.push({ name: stmt.name.toLowerCase(), snapshot: this.takeSnapshot() });
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'release': {
          const spName = stmt.name.toLowerCase();
          let idx = -1;
          for (let i = this.savepoints.length - 1; i >= 0; i--) {
            if (this.savepoints[i].name === spName) {
              idx = i;
              break;
            }
          }
          if (idx === -1) throw new Error(`no such savepoint: ${stmt.name}`);
          this.savepoints = this.savepoints.slice(0, idx);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        }
        case 'createTable':
          results.push(this.executeCreateTable(stmt, start));
          break;
        case 'dropTable':
          results.push(this.executeDropTable(stmt, start));
          break;
        case 'createView':
          results.push(this.executeCreateView(stmt, start));
          break;
        case 'dropView':
          results.push(this.executeDropView(stmt, start));
          break;
        case 'alterAddColumn':
          this.addColumnFromSql(stmt.table, stmt.columnDefSql);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'alterRenameTable':
          this.renameTable(stmt.table, stmt.newName);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'alterRenameColumn':
          this.renameColumn(stmt.table, stmt.oldCol, stmt.newCol);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'alterDropColumn':
          this.dropColumn(stmt.table, stmt.column);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'createIndex':
          this.executeCreateIndex(stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'dropIndex':
          this.executeDropIndex(stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'createTrigger':
          this.executeCreateTrigger(stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'dropTrigger':
          this.executeDropTrigger(stmt);
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'vacuum':
          this.exportBytes();
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
        case 'reindex':
        case 'analyze':
          this.tableIndexMap = null;
          results.push({ columns: [], values: [], executionTimeMs: performance.now() - start, rowsAffected: 0 });
          break;
      }
    }

    return results;
  }

  private executeInsert(stmt: InsertStatement, start: number): QueryResult {
    const { data, cols } = this.ensureMutableTable(stmt.table);
    const execSubquery: SubqueryExecutor = (q, outer) => this.executeSelect(q, start, outer);
    const rowidIdx = getRowidAliasIndex(cols);
    const tblKey = stmt.table.toLowerCase();

    // Materialize input value rows (either from SELECT, DEFAULT VALUES, or VALUES)
    let rawValueRows: CellValue[][];
    if (stmt.select) {
      const selRes = this.executeSelect(stmt.select, start);
      rawValueRows = selRes.values;
    } else if (stmt.defaultValues) {
      rawValueRows = [[]];
    } else {
      rawValueRows = stmt.rows.map((exprRow) =>
        exprRow.map((e) => evalExpr(e, {}, undefined, execSubquery))
      );
    }

    // Non-generated column indices for positional INSERT
    const nonGenColIndices: number[] = [];
    cols.forEach((c, idx) => {
      if (c.generatedExpr === undefined) nonGenColIndices.push(idx);
    });

    const stmtSnap = this.takeSnapshot();
    let inserted = 0;
    const returnedRows: CellValue[][] = [];

    try {
      for (const rawVals of rawValueRows) {
        const row: CellValue[] = cols.map((c) => parseDefaultLiteral(c.dflt_value));
        if (stmt.defaultValues) {
          // keep defaults
        } else if (stmt.columns) {
          if (stmt.columns.length !== rawVals.length) {
            throw new Error(
              `Column count (${stmt.columns.length}) does not match value count (${rawVals.length}).`
            );
          }
          stmt.columns.forEach((colName, i) => {
            const colIdx = cols.findIndex((c) => c.name.toLowerCase() === colName.toLowerCase());
            if (colIdx === -1) {
              throw new Error(`No such column "${colName}" in table "${stmt.table}".`);
            }
            row[colIdx] = coerceValueByAffinity(rawVals[i], cols[colIdx].type);
          });
        } else {
          for (let i = 0; i < rawVals.length; i++) {
            const targetIdx = i < nonGenColIndices.length ? nonGenColIndices[i] : i;
            if (targetIdx < cols.length) {
              row[targetIdx] = coerceValueByAffinity(rawVals[i], cols[targetIdx].type);
            }
          }
        }

        // Auto-increment INTEGER PRIMARY KEY when null
        if (rowidIdx >= 0 && (row[rowidIdx] === null || row[rowidIdx] === undefined)) {
          let maxId = this.autoIncSeq.get(tblKey) ?? 0;
          for (const existing of data.rows) {
            const v = existing[rowidIdx];
            if (typeof v === 'number' && v > maxId) maxId = v;
          }
          row[rowidIdx] = maxId + 1;
        }
        if (rowidIdx >= 0 && typeof row[rowidIdx] === 'number') {
          const curSeq = this.autoIncSeq.get(tblKey) ?? 0;
          if ((row[rowidIdx] as number) > curSeq) {
            this.autoIncSeq.set(tblKey, row[rowidIdx] as number);
          }
        }

        this.computeGeneratedColumns(cols, row, execSubquery);

        const conflict = this.findUniqueOrPkConflict(stmt.table, cols, data, row);
        if (conflict) {
          if (stmt.orAction === 'IGNORE') {
            continue;
          }
          if (stmt.orAction === 'REPLACE') {
            // Remove all conflicting rows (could conflict on PK and another UNIQUE)
            const toRemove = new Set<number>();
            let c: ReturnType<CustomSqliteDatabase['findUniqueOrPkConflict']> = conflict;
            while (c) {
              toRemove.add(c.conflictRowIdx);
              const nextConflict = this.findUniqueOrPkConflict(stmt.table, cols, data, row, toRemove);
              c = nextConflict;
            }
            const sortedIdx = Array.from(toRemove).sort((a, b) => b - a);
            for (const ri of sortedIdx) {
              const oldRow = data.rows[ri];
              this.enforceParentDeleteFk(stmt.table, cols, oldRow);
              data.rows.splice(ri, 1);
            }
            this.validateNonUniqueConstraints(stmt.table, cols, row, execSubquery);
            data.rows.push(row);
            inserted++;
            returnedRows.push(row.slice());
            continue;
          }
          if (stmt.onConflict) {
            const targetCols = stmt.onConflict.targetCols;
            const targetMatches =
              !targetCols ||
              targetCols.length === 0 ||
              (targetCols.length === conflict.columns.length &&
                targetCols.every((tc) => conflict.columns.some((cc) => cc.toLowerCase() === tc.toLowerCase())));
            if (targetMatches) {
              if (stmt.onConflict.action === 'NOTHING') {
                continue;
              }
              if (stmt.onConflict.action === 'UPDATE' && stmt.onConflict.assignments) {
                const existingRow = data.rows[conflict.conflictRowIdx];
                const scope: RowScope = {};
                const alias = stmt.table.toLowerCase();
                cols.forEach((c, i) => {
                  const cn = c.name.toLowerCase();
                  scope[cn] = existingRow[i];
                  scope[`${alias}.${cn}`] = existingRow[i];
                  scope[`excluded.${cn}`] = row[i];
                });
                if (!stmt.onConflict.where || isTruthy(evalExpr(stmt.onConflict.where, scope, undefined, execSubquery))) {
                  const updatedRow = existingRow.slice();
                  for (const assign of stmt.onConflict.assignments) {
                    const colIdx = cols.findIndex((c) => c.name.toLowerCase() === assign.column.toLowerCase());
                    if (colIdx === -1) {
                      throw new Error(`No such column "${assign.column}" in table "${stmt.table}".`);
                    }
                    updatedRow[colIdx] = coerceValueByAffinity(
                      evalExpr(assign.value, scope, undefined, execSubquery),
                      cols[colIdx].type
                    );
                  }
                  this.computeGeneratedColumns(cols, updatedRow, execSubquery);
                  const updConflict = this.findUniqueOrPkConflict(
                    stmt.table,
                    cols,
                    data,
                    updatedRow,
                    new Set([conflict.conflictRowIdx])
                  );
                  if (updConflict) {
                    throw new Error(`UNIQUE constraint failed: ${stmt.table}.${updConflict.columns.join(', ')}`);
                  }
                  this.validateNonUniqueConstraints(stmt.table, cols, updatedRow, execSubquery);
                  data.rows[conflict.conflictRowIdx] = updatedRow;
                  inserted++;
                  returnedRows.push(updatedRow.slice());
                }
                continue;
              }
            }
          }
          throw new Error(
            `${conflict.kind === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} constraint failed: ${stmt.table}.${conflict.columns.join(', ')}`
          );
        }

        this.fireTriggers('BEFORE', 'INSERT', stmt.table, cols, null, row);
        this.validateNonUniqueConstraints(stmt.table, cols, row, execSubquery);
        data.rows.push(row);
        if (rowidIdx >= 0 && typeof row[rowidIdx] === 'number') {
          this.lastInsertRowid = row[rowidIdx] as number;
        } else {
          this.lastInsertRowid = data.rows.length;
        }
        this.fireTriggers('AFTER', 'INSERT', stmt.table, cols, null, row);
        inserted++;
        returnedRows.push(row.slice());
      }
    } catch (err) {
      this.restoreSnapshot(stmtSnap);
      throw err;
    }

    if (inserted > 0) this.isDirty = true;

    if (stmt.returning && stmt.returning.length > 0) {
      const ret = this.evalReturning(stmt.returning, cols, returnedRows, stmt.table, execSubquery);
      return {
        columns: ret.columns,
        values: ret.values,
        executionTimeMs: performance.now() - start,
        rowsAffected: inserted,
      };
    }

    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: inserted,
    };
  }

  private executeUpdate(stmt: UpdateStatement, start: number): QueryResult {
    const { data, cols } = this.ensureMutableTable(stmt.table);
    const execSubquery: SubqueryExecutor = (q, outer) => this.executeSelect(q, start, outer);
    const targetAlias = (stmt.alias ?? stmt.table).toLowerCase();
    const targetTableLower = stmt.table.toLowerCase();

    // Collect candidate (rowIdx, scope) matches
    let matches: { rowIdx: number; scope: RowScope }[] = [];

    if (stmt.from) {
      // Build FROM (+ optional joins) rows via executeSelect
      const fromSelect: SelectStatement = {
        kind: 'select',
        distinct: false,
        items: [{ expr: { kind: 'star' } }],
        from: stmt.from,
        joins: stmt.joins ?? [],
        groupBy: [],
        orderBy: [],
      };
      const fromRes = this.executeSelect(fromSelect, start);
      const fromAlias = (stmt.from.alias ?? stmt.from.name).toLowerCase();
      // Build column names per source for qualified access
      const fromSources: { alias: string; tableName: string; cols: string[] }[] = [
        {
          alias: fromAlias,
          tableName: stmt.from.name.toLowerCase(),
          cols: stmt.from.subquery ? fromRes.columns : this.getSourceColumnNames(stmt.from.name),
        },
      ];
      for (const j of stmt.joins ?? []) {
        fromSources.push({
          alias: (j.table.alias ?? j.table.name).toLowerCase(),
          tableName: j.table.name.toLowerCase(),
          cols: this.getSourceColumnNames(j.table.name),
        });
      }

      const matchedTargetRows = new Set<number>();
      for (let ri = 0; ri < data.rows.length; ri++) {
        const row = data.rows[ri];
        for (const fRow of fromRes.values) {
          const scope: RowScope = {};
          let offset = 0;
          for (const fs of fromSources) {
            for (let ci = 0; ci < fs.cols.length && offset + ci < fRow.length; ci++) {
              const cn = fs.cols[ci].toLowerCase();
              const val = fRow[offset + ci];
              if (!(cn in scope)) scope[cn] = val;
              scope[`${fs.alias}.${cn}`] = val;
              scope[`${fs.tableName}.${cn}`] = val;
            }
            offset += fs.cols.length;
          }
          cols.forEach((c, i) => {
            const cn = c.name.toLowerCase();
            scope[cn] = row[i];
            scope[`${targetAlias}.${cn}`] = row[i];
            scope[`${targetTableLower}.${cn}`] = row[i];
          });
          if (!stmt.where || isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))) {
            if (!matchedTargetRows.has(ri)) {
              matchedTargetRows.add(ri);
              matches.push({ rowIdx: ri, scope });
            }
          }
        }
      }
    } else {
      for (let ri = 0; ri < data.rows.length; ri++) {
        const row = data.rows[ri];
        const scope: RowScope = {};
        cols.forEach((c, i) => {
          const cn = c.name.toLowerCase();
          scope[cn] = row[i];
          scope[`${targetAlias}.${cn}`] = row[i];
          scope[`${targetTableLower}.${cn}`] = row[i];
        });
        if (!stmt.where || isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))) {
          matches.push({ rowIdx: ri, scope });
        }
      }
    }

    // Apply ORDER BY / LIMIT / OFFSET if present
    if (stmt.orderBy && stmt.orderBy.length > 0) {
      const ordSpecs = stmt.orderBy;
      matches.sort((a, b) => {
        for (const ord of ordSpecs) {
          const va = evalExpr(ord.expr, a.scope, undefined, execSubquery);
          const vb = evalExpr(ord.expr, b.scope, undefined, execSubquery);
          const col = (ord.collation ?? (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName;
          const cmp = compareValues(va, vb, col);
          if (cmp !== 0) return ord.direction === 'DESC' ? -cmp : cmp;
        }
        return 0;
      });
    }
    if (stmt.limit !== undefined) {
      const off = stmt.offset ?? 0;
      matches = matches.slice(off, off + stmt.limit);
    }

    const stmtSnap = this.takeSnapshot();
    let updated = 0;
    const returnedRows: CellValue[][] = [];

    try {
      for (const m of matches) {
        const oldRow = data.rows[m.rowIdx].slice();
        const newRow = oldRow.slice();
        for (const assign of stmt.assignments) {
          const colIdx = cols.findIndex((c) => c.name.toLowerCase() === assign.column.toLowerCase());
          if (colIdx === -1) {
            throw new Error(`No such column "${assign.column}" in table "${stmt.table}".`);
          }
          newRow[colIdx] = coerceValueByAffinity(
            evalExpr(assign.value, m.scope, undefined, execSubquery),
            cols[colIdx].type
          );
        }
        this.computeGeneratedColumns(cols, newRow, execSubquery);

        const conflict = this.findUniqueOrPkConflict(stmt.table, cols, data, newRow, new Set([m.rowIdx]));
        if (conflict) {
          if (stmt.orAction === 'IGNORE') continue;
          throw new Error(
            `${conflict.kind === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} constraint failed: ${stmt.table}.${conflict.columns.join(', ')}`
          );
        }
        this.fireTriggers('BEFORE', 'UPDATE', stmt.table, cols, oldRow, newRow);
        this.validateNonUniqueConstraints(stmt.table, cols, newRow, execSubquery);
        data.rows[m.rowIdx] = newRow;
        this.enforceParentUpdateFk(stmt.table, cols, oldRow, newRow);
        this.fireTriggers('AFTER', 'UPDATE', stmt.table, cols, oldRow, newRow);
        updated++;
        returnedRows.push(newRow.slice());
      }
    } catch (err) {
      this.restoreSnapshot(stmtSnap);
      throw err;
    }

    if (updated > 0) this.isDirty = true;

    if (stmt.returning && stmt.returning.length > 0) {
      const ret = this.evalReturning(stmt.returning, cols, returnedRows, stmt.table, execSubquery);
      return {
        columns: ret.columns,
        values: ret.values,
        executionTimeMs: performance.now() - start,
        rowsAffected: updated,
      };
    }

    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: updated,
    };
  }

  private executeDelete(stmt: DeleteStatement, start: number): QueryResult {
    const { data, cols } = this.ensureMutableTable(stmt.table);
    const execSubquery: SubqueryExecutor = (q, outer) => this.executeSelect(q, start, outer);
    const targetAlias = (stmt.alias ?? stmt.table).toLowerCase();
    const targetTableLower = stmt.table.toLowerCase();

    let matches: { rowIdx: number; scope: RowScope }[] = [];
    for (let ri = 0; ri < data.rows.length; ri++) {
      const row = data.rows[ri];
      const scope: RowScope = {};
      cols.forEach((c, i) => {
        const cn = c.name.toLowerCase();
        scope[cn] = row[i];
        scope[`${targetAlias}.${cn}`] = row[i];
        scope[`${targetTableLower}.${cn}`] = row[i];
      });
      if (!stmt.where || isTruthy(evalExpr(stmt.where, scope, undefined, execSubquery))) {
        matches.push({ rowIdx: ri, scope });
      }
    }

    if (stmt.orderBy && stmt.orderBy.length > 0) {
      const ordSpecs = stmt.orderBy;
      matches.sort((a, b) => {
        for (const ord of ordSpecs) {
          const va = evalExpr(ord.expr, a.scope, undefined, execSubquery);
          const vb = evalExpr(ord.expr, b.scope, undefined, execSubquery);
          const col = (ord.collation ?? (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName;
          const cmp = compareValues(va, vb, col);
          if (cmp !== 0) return ord.direction === 'DESC' ? -cmp : cmp;
        }
        return 0;
      });
    }
    if (stmt.limit !== undefined) {
      const off = stmt.offset ?? 0;
      matches = matches.slice(off, off + stmt.limit);
    }

    const stmtSnap = this.takeSnapshot();
    const returnedRows: CellValue[][] = [];
    const deleteSet = new Set(matches.map((m) => m.rowIdx));

    try {
      const deletedRows = matches.map((m) => data.rows[m.rowIdx].slice());
      // Remove rows in reverse index order
      const sortedDesc = Array.from(deleteSet).sort((a, b) => b - a);
      for (const ri of sortedDesc) {
        data.rows.splice(ri, 1);
      }
      for (const oldRow of deletedRows) {
        this.fireTriggers('BEFORE', 'DELETE', stmt.table, cols, oldRow, null);
        this.enforceParentDeleteFk(stmt.table, cols, oldRow);
        this.fireTriggers('AFTER', 'DELETE', stmt.table, cols, oldRow, null);
        returnedRows.push(oldRow);
      }
    } catch (err) {
      this.restoreSnapshot(stmtSnap);
      throw err;
    }

    const deleted = matches.length;
    if (deleted > 0) this.isDirty = true;

    if (stmt.returning && stmt.returning.length > 0) {
      const ret = this.evalReturning(stmt.returning, cols, returnedRows, stmt.table, execSubquery);
      return {
        columns: ret.columns,
        values: ret.values,
        executionTimeMs: performance.now() - start,
        rowsAffected: deleted,
      };
    }

    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: deleted,
    };
  }

  private executeCreateTable(stmt: CreateTableStatement, start: number): QueryResult {
    const exists = this.masterRows.some(
      (r) => r.name.toLowerCase() === stmt.table.toLowerCase()
    );
    if (exists) {
      if (!stmt.ifNotExists) {
        throw new Error(`Table "${stmt.table}" already exists.`);
      }
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
        rowsAffected: 0,
      };
    }

    this.registerCreatedTable(stmt.table, stmt.rawSql);
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  private executeDropTable(stmt: DropTableStatement, start: number): QueryResult {
    const exists = this.masterRows.some(
      (r) => r.type === 'table' && r.name.toLowerCase() === stmt.table.toLowerCase()
    );
    if (!exists) {
      if (!stmt.ifExists) {
        throw new Error(`No such table: "${stmt.table}"`);
      }
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
        rowsAffected: 0,
      };
    }

    this.dropTable(stmt.table);
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  private executeCreateView(stmt: CreateViewStatement, start: number): QueryResult {
    const exists = this.masterRows.some(
      (r) => r.name.toLowerCase() === stmt.view.toLowerCase()
    );
    if (exists) {
      if (!stmt.ifNotExists) {
        throw new Error(`View or object "${stmt.view}" already exists.`);
      }
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
        rowsAffected: 0,
      };
    }

    this.masterRows.push({
      type: 'view',
      name: stmt.view,
      tbl_name: stmt.view,
      rootpage: 0,
      sql: stmt.rawSql,
    });
    this.columnsCache.delete(stmt.view.toLowerCase());
    this.isDirty = true;
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  private executeDropView(stmt: DropViewStatement, start: number): QueryResult {
    const exists = this.masterRows.some(
      (r) => r.type === 'view' && r.name.toLowerCase() === stmt.view.toLowerCase()
    );
    if (!exists) {
      if (!stmt.ifExists) {
        throw new Error(`No such view: "${stmt.view}"`);
      }
      return {
        columns: [],
        values: [],
        executionTimeMs: performance.now() - start,
        rowsAffected: 0,
      };
    }

    this.dropView(stmt.view);
    return {
      columns: [],
      values: [],
      executionTimeMs: performance.now() - start,
      rowsAffected: 0,
    };
  }

  private executePragma(stmt: PragmaStatement, start: number): QueryResult {
    if (stmt.name === 'foreign_keys') {
      const rawVal = stmt.value ?? stmt.arg;
      if (rawVal !== undefined) {
        const u = rawVal.toUpperCase();
        if (u === '1' || u === 'ON' || u === 'TRUE' || u === 'YES') {
          this.foreignKeysEnabled = true;
        } else if (u === '0' || u === 'OFF' || u === 'FALSE' || u === 'NO') {
          this.foreignKeysEnabled = false;
        }
        return {
          columns: [],
          values: [],
          executionTimeMs: performance.now() - start,
        };
      }
      return {
        columns: ['foreign_keys'],
        values: [[this.foreignKeysEnabled ? 1 : 0]],
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'table_info' && stmt.arg) {
      const cols = this.getTableColumns(stmt.arg);
      return {
        columns: ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'],
        values: cols.map((c) => [
          c.cid,
          c.name,
          c.type,
          c.notnull ? 1 : 0,
          c.dflt_value,
          c.pk ? 1 : 0,
        ]),
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'table_list') {
      const items = this.masterRows.filter((r) => r.type === 'table' || r.type === 'view');
      return {
        columns: ['schema', 'name', 'type', 'ncol'],
        values: items.map((r) => ['main', r.name, r.type, this.getTableColumns(r.name).length]),
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'index_list' && stmt.arg) {
      const tblKey = stmt.arg.toLowerCase();
      const idxs = this.masterRows.filter(
        (r) => r.type === 'index' && r.tbl_name.toLowerCase() === tblKey
      );
      return {
        columns: ['seq', 'name', 'unique', 'origin', 'partial'],
        values: idxs.map((r, seq) => {
          const isUnique = r.sql ? /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(r.sql) : false;
          const isPartial = r.sql ? /\bWHERE\b/i.test(r.sql) : false;
          return [seq, r.name, isUnique ? 1 : 0, r.sql ? 'c' : 'u', isPartial ? 1 : 0];
        }),
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'index_info' && stmt.arg) {
      const idxKey = stmt.arg.toLowerCase();
      const idxRow = this.masterRows.find(
        (r) => r.type === 'index' && r.name.toLowerCase() === idxKey
      );
      if (!idxRow || !idxRow.sql) {
        return { columns: ['seqno', 'cid', 'name'], values: [], executionTimeMs: performance.now() - start };
      }
      const parsed = this.parseIndexSql(idxRow.sql);
      const tblCols = this.getTableColumns(idxRow.tbl_name);
      return {
        columns: ['seqno', 'cid', 'name'],
        values: parsed.columns.map((colName, seqno) => {
          const cid = tblCols.findIndex((c) => c.name.toLowerCase() === colName.toLowerCase());
          return [seqno, cid, cid >= 0 ? tblCols[cid].name : colName];
        }),
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'foreign_key_list' && stmt.arg) {
      const constraints = this.getTableConstraints(stmt.arg);
      const rows: CellValue[][] = [];
      constraints.foreignKeys.forEach((fk, fkId) => {
        const parentCols = fk.refColumns && fk.refColumns.length > 0
          ? fk.refColumns
          : this.getTableConstraints(fk.refTable).primaryKey;
        fk.columns.forEach((fromCol, seq) => {
          rows.push([
            fkId,
            seq,
            fk.refTable,
            fromCol,
            parentCols[seq] ?? null,
            fk.onUpdate,
            fk.onDelete,
            'NONE',
          ]);
        });
      });
      return {
        columns: ['id', 'seq', 'table', 'from', 'to', 'on_update', 'on_delete', 'match'],
        values: rows,
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'user_version') {
      const rawVal = stmt.value ?? stmt.arg;
      if (rawVal !== undefined) {
        this.userVersion = Math.trunc(Number(rawVal)) || 0;
        return { columns: [], values: [], executionTimeMs: performance.now() - start };
      }
      return {
        columns: ['user_version'],
        values: [[this.userVersion]],
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'application_id') {
      const rawVal = stmt.value ?? stmt.arg;
      if (rawVal !== undefined) {
        this.applicationId = Math.trunc(Number(rawVal)) || 0;
        return { columns: [], values: [], executionTimeMs: performance.now() - start };
      }
      return {
        columns: ['application_id'],
        values: [[this.applicationId]],
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'page_size') {
      return {
        columns: ['page_size'],
        values: [[this.header.pageSize || 4096]],
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'page_count') {
      const ps = this.header.pageSize || 4096;
      const pc = Math.max(1, Math.ceil(this.rawBytes.length / ps));
      return {
        columns: ['page_count'],
        values: [[pc]],
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'integrity_check') {
      return {
        columns: ['integrity_check'],
        values: [['ok']],
        executionTimeMs: performance.now() - start,
      };
    }

    if (stmt.name === 'header') {
      return {
        columns: ['property', 'value'],
        values: Object.entries(this.header).map(([k, v]) => [k, v]),
        executionTimeMs: performance.now() - start,
      };
    }

    throw new Error(`Unsupported PRAGMA "${stmt.name}". Supported: table_info, table_list, header, foreign_keys, index_list, index_info, foreign_key_list, user_version, application_id, page_size, page_count, integrity_check.`);
  }

  private getSourceColumnNames(name: string): string[] {
    const cte = this.getActiveCte(name);
    if (cte) return cte.columns;
    const key = name.toLowerCase();
    if (key === 'sqlite_master' || key === 'sqlite_schema') {
      return ['type', 'name', 'tbl_name', 'rootpage', 'sql'];
    }
    const master = this.masterRows.find(
      (r) => (r.type === 'table' || r.type === 'view') && r.name.toLowerCase() === key
    );
    if (!master) {
      throw new Error(`No such table or view: "${name}"`);
    }
    if (master.type === 'table') {
      const cols = this.getTableColumns(master.name);
      if (cols.length > 0) return cols.map((c) => c.name);
    }
    if (master.type === 'view') {
      return this.getViewColumnNames(master.name, master.sql);
    }
    return this.readTableData(master.name).columns;
  }

  private getSourceColumnCollations(name: string): (CollationName | undefined)[] {
    const key = name.toLowerCase();
    if (key === 'sqlite_master' || key === 'sqlite_schema') return [];
    const master = this.masterRows.find(
      (r) => r.type === 'table' && r.name.toLowerCase() === key
    );
    if (!master) return [];
    return this.getTableColumns(master.name).map((c) => c.collation);
  }

  private executeSelect(stmt: SelectStatement, start: number, outerScope?: RowScope): QueryResult {
    if (stmt.ctes && stmt.ctes.defs.length > 0) {
      const cteMap = new Map<string, { columns: string[]; rows: CellValue[][] }>();
      this.cteStack.push(cteMap);
      try {
        for (const def of stmt.ctes.defs) {
          const cteKey = def.name.toLowerCase();
          const compounds = def.query.compounds ?? (def.query.unions?.map((u) => ({ op: (u.all ? 'UNION ALL' : 'UNION') as CompoundOp, query: u.query })));
          if (stmt.ctes.recursive && compounds && compounds.length > 0 && (compounds[0].op === 'UNION' || compounds[0].op === 'UNION ALL')) {
            const isAll = compounds[0].op === 'UNION ALL';
            const baseRes = this.executeSelectCore(def.query, start, true, undefined, outerScope);
            const cols = def.columns ? def.columns.slice() : baseRes.columns;
            const rowKey = (r: CellValue[]) =>
              r.map((v) => (v === null ? 'N' : v instanceof Uint8Array ? 'B:' + bytesToHex(v) : typeof v + ':' + String(v))).join('\0');
            const allRows: CellValue[][] = [];
            const seen = isAll ? null : new Set<string>();
            let working: CellValue[][] = [];
            for (const r of baseRes.values) {
              if (seen) {
                const k = rowKey(r);
                if (seen.has(k)) continue;
                seen.add(k);
              }
              allRows.push(r);
              working.push(r);
            }
            const recQuery = compounds[0].query;
            let iter = 0;
            while (working.length > 0 && iter < 100000) {
              iter++;
              cteMap.set(cteKey, { columns: cols, rows: working });
              const stepRes = this.executeSelectCore(recQuery, start, true, undefined, outerScope);
              const nextWorking: CellValue[][] = [];
              for (const r of stepRes.values) {
                if (seen) {
                  const k = rowKey(r);
                  if (seen.has(k)) continue;
                  seen.add(k);
                }
                allRows.push(r);
                nextWorking.push(r);
              }
              working = nextWorking;
            }
            let finalRows = allRows;
            if (def.query.orderBy.length > 0 || def.query.limit !== undefined || def.query.offset !== undefined) {
              // Apply outer ORDER BY / LIMIT on recursive CTE if present
              const colMap = new Map<string, number>();
              cols.forEach((c, i) => colMap.set(c.toLowerCase(), i));
              if (def.query.orderBy.length > 0) {
                const ordSpecs = def.query.orderBy.map((ord) => {
                  let colIdx = -1;
                  if (ord.expr.kind === 'column') colIdx = colMap.get(ord.expr.name.toLowerCase()) ?? -1;
                  else if (ord.expr.kind === 'literal' && typeof ord.expr.value === 'number') colIdx = Math.floor(ord.expr.value) - 1;
                  return { colIdx, direction: ord.direction, collation: (ord.collation ?? (ord.nocase ? 'NOCASE' : 'BINARY')) as CollationName };
                });
                finalRows.sort((a, b) => {
                  for (const spec of ordSpecs) {
                    if (spec.colIdx < 0 || spec.colIdx >= cols.length) continue;
                    const cmp = compareValues(a[spec.colIdx], b[spec.colIdx], spec.collation);
                    if (cmp !== 0) return spec.direction === 'DESC' ? -cmp : cmp;
                  }
                  return 0;
                });
              }
              const off = def.query.offset ?? 0;
              if (def.query.limit !== undefined) finalRows = finalRows.slice(off, off + def.query.limit);
              else if (off > 0) finalRows = finalRows.slice(off);
            }
            cteMap.set(cteKey, { columns: cols, rows: finalRows });
          } else {
            const res = this.executeSelect(def.query, start, outerScope);
            const cols = def.columns ? def.columns.slice() : res.columns;
            cteMap.set(cteKey, { columns: cols, rows: res.values });
          }
        }
        const mainStmt: SelectStatement = { ...stmt, ctes: undefined };
        return this.executeSelect(mainStmt, start, outerScope);
      } finally {
        this.cteStack.pop();
      }
    }

    if ((stmt.compounds && stmt.compounds.length > 0) || (stmt.unions && stmt.unions.length > 0)) {
      return this.executeCompoundSelect(stmt, start, outerScope);
    }
    return this.executeSelectCore(stmt, start, false, undefined, outerScope);
  }

  private executeCompoundSelect(stmt: SelectStatement, start: number, outerScope?: RowScope): QueryResult {
    const baseRes = this.executeSelectCore(stmt, start, true, undefined, outerScope);
    const columns = baseRes.columns;
    let rows: CellValue[][] = baseRes.values.slice();

    const rowKey = (r: CellValue[]): string =>
      r.map((v) => (v === null ? 'N' : v instanceof Uint8Array ? 'B:' + bytesToHex(v) : typeof v + ':' + String(v))).join('\0');

    const branches =
      stmt.compounds ??
      (stmt.unions ?? []).map((u) => ({ op: (u.all ? 'UNION ALL' : 'UNION') as CompoundOp, query: u.query }));

    for (const branch of branches) {
      const branchRes = this.executeSelectCore(branch.query, start, true, undefined, outerScope);
      if (branch.op === 'UNION ALL') {
        for (let i = 0; i < branchRes.values.length; i++) {
          rows.push(branchRes.values[i]);
        }
      } else if (branch.op === 'UNION') {
        const seen = new Set<string>();
        const deduped: CellValue[][] = [];
        for (let i = 0; i < rows.length; i++) {
          const k = rowKey(rows[i]);
          if (!seen.has(k)) {
            seen.add(k);
            deduped.push(rows[i]);
          }
        }
        for (let i = 0; i < branchRes.values.length; i++) {
          const k = rowKey(branchRes.values[i]);
          if (!seen.has(k)) {
            seen.add(k);
            deduped.push(branchRes.values[i]);
          }
        }
        rows = deduped;
      } else if (branch.op === 'INTERSECT') {
        const rightSet = new Set<string>();
        for (let i = 0; i < branchRes.values.length; i++) {
          rightSet.add(rowKey(branchRes.values[i]));
        }
        const seen = new Set<string>();
        const intersected: CellValue[][] = [];
        for (let i = 0; i < rows.length; i++) {
          const k = rowKey(rows[i]);
          if (rightSet.has(k) && !seen.has(k)) {
            seen.add(k);
            intersected.push(rows[i]);
          }
        }
        rows = intersected;
      } else if (branch.op === 'EXCEPT') {
        const rightSet = new Set<string>();
        for (let i = 0; i < branchRes.values.length; i++) {
          rightSet.add(rowKey(branchRes.values[i]));
        }
        const seen = new Set<string>();
        const excepted: CellValue[][] = [];
        for (let i = 0; i < rows.length; i++) {
          const k = rowKey(rows[i]);
          if (!rightSet.has(k) && !seen.has(k)) {
            seen.add(k);
            excepted.push(rows[i]);
          }
        }
        rows = excepted;
      }
    }

    if (stmt.orderBy.length > 0) {
      const colMap = new Map<string, number>();
      columns.forEach((c, i) => colMap.set(c.toLowerCase(), i));
      const ordSpecs = stmt.orderBy.map((ord) => {
        let colIdx = -1;
        if (ord.expr.kind === 'column') {
          colIdx = colMap.get(ord.expr.name.toLowerCase()) ?? -1;
        } else if (ord.expr.kind === 'literal' && typeof ord.expr.value === 'number') {
          colIdx = Math.floor(ord.expr.value) - 1;
        }
        return { colIdx, direction: ord.direction, collation: ord.collation ?? (ord.nocase ? 'NOCASE' : 'BINARY') as CollationName };
      });
      rows.sort((a, b) => {
        for (let i = 0; i < ordSpecs.length; i++) {
          const spec = ordSpecs[i];
          if (spec.colIdx < 0 || spec.colIdx >= columns.length) continue;
          const cmp = compareValues(a[spec.colIdx], b[spec.colIdx], spec.collation);
          if (cmp !== 0) return spec.direction === 'DESC' ? -cmp : cmp;
        }
        return 0;
      });
    }

    const offset = stmt.offset ?? 0;
    if (stmt.limit !== undefined) {
      rows = rows.slice(offset, offset + stmt.limit);
    } else if (offset > 0) {
      rows = rows.slice(offset);
    }

    return {
      columns,
      values: rows,
      executionTimeMs: performance.now() - start,
    };
  }

  /**
   * Executes a non-aggregated, non-distinct, non-union view with pushed-down semi-join
   * key filters applied directly to its underlying INNER JOIN table(s) before joining
   * or evaluating computed expressions (e.g. ExtendedPrice). Returns null if the view
   * cannot be safely filtered (or if no filter column maps to an inner base column).
   * Does NOT populate viewCache since the result is a filtered subset.
   */
  private readViewFiltered(
    viewName: string,
    keyFilters: { colIdx: number; colName: string; allowedKeys: Set<CellValue> }[],
    execSubquery: SubqueryExecutor,
    neededColIndices?: Set<number>
  ): CellValue[][] | null {
    const key = viewName.toLowerCase();
    // If the full view is already materialized in cache, let the caller filter it inline
    if (this.viewCache.has(key)) return null;

    const master = this.masterRows.find(
      (r) => r.type === 'view' && r.name.toLowerCase() === key
    );
    if (!master || !master.sql) return null;

    const asMatch = master.sql.match(/\bAS\s+([\s\S]+)$/i);
    if (!asMatch) return null;
    const selectSql = asMatch[1].trim().replace(/;+\s*$/, '');
    const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
    if (!stmt || stmt.kind !== 'select' || !stmt.from) return null;
    if (
      (stmt.unions && stmt.unions.length > 0) ||
      stmt.distinct ||
      stmt.limit !== undefined ||
      stmt.offset !== undefined
    ) {
      return null;
    }

    // Build view sources & expanded output items to map filtered view columns to base columns
    const viewSources: CompiledSource[] = [];
    const viewTableRefs: { name: string; alias: string; isInner: boolean }[] = [];
    const baseAlias = (stmt.from.alias ?? stmt.from.name).toLowerCase();
    viewTableRefs.push({ name: stmt.from.name, alias: baseAlias, isInner: true });
    const baseCols = this.getSourceColumnNames(stmt.from.name);
    const baseColMap = new Map<string, number>();
    baseCols.forEach((c, i) => baseColMap.set(c.toLowerCase(), i));
    viewSources.push({ alias: baseAlias, tableName: stmt.from.name, columns: baseCols, colMap: baseColMap });

    for (const join of stmt.joins) {
      const rightAlias = (join.table.alias ?? join.table.name).toLowerCase();
      viewTableRefs.push({ name: join.table.name, alias: rightAlias, isInner: join.type === 'INNER' });
      const rightCols = this.getSourceColumnNames(join.table.name);
      const rColMap = new Map<string, number>();
      rightCols.forEach((c, i) => rColMap.set(c.toLowerCase(), i));
      viewSources.push({ alias: rightAlias, tableName: join.table.name, columns: rightCols, colMap: rColMap });
    }

    let viewHasAgg = stmt.groupBy.length > 0;
    const viewExpandedItems: { expr: Expr; label: string }[] = [];
    for (let i = 0; i < stmt.items.length; i++) {
      const item = stmt.items[i];
      if (item.expr.kind === 'star') {
        const targetAlias = item.expr.table?.toLowerCase();
        const matching = targetAlias
          ? viewSources.filter((s) => s.alias === targetAlias)
          : viewSources;
        for (const src of matching) {
          for (const col of src.columns) {
            viewExpandedItems.push({
              expr: { kind: 'column', table: src.alias, name: col },
              label: col,
            });
          }
        }
      } else {
        if (hasAggregate(item.expr)) viewHasAgg = true;
        viewExpandedItems.push({
          expr: item.expr,
          label: item.alias ?? defaultColumnLabel(item.expr, i),
        });
      }
    }

    // Global ungrouped aggregate (e.g. SELECT SUM(x) FROM T): cannot push row filter past it!
    if (viewHasAgg && stmt.groupBy.length === 0) return null;

    // For GROUP BY views, collect resolved GROUP BY columns (only GROUP BY keys can be safely pushed)
    const groupByColKeys = new Set<string>();
    if (viewHasAgg) {
      for (const g of stmt.groupBy) {
        if (g.kind === 'column') {
          const gRef = resolveColumnRef(g.table, g.name, viewSources);
          if (gRef && gRef.kind === 'source') {
            groupByColKeys.add(`${gRef.srcIdx}:${gRef.colIdx}`);
          }
        }
      }
    }

    // Map each pushed key filter on a view output column -> underlying INNER source column
    const innerExternalFilters = new Map<
      number,
      { colIdx: number; colName: string; allowedKeys: Set<CellValue> }[]
    >();
    for (let f = 0; f < keyFilters.length; f++) {
      const kf = keyFilters[f];
      const targetColLower = kf.colName.toLowerCase();
      const matchedItem = viewExpandedItems.find((it) => it.label.toLowerCase() === targetColLower);
      if (!matchedItem || matchedItem.expr.kind !== 'column') continue;
      const ref = resolveColumnRef(matchedItem.expr.table, matchedItem.expr.name, viewSources);
      if (!ref || ref.kind !== 'source') continue;
      if (!viewTableRefs[ref.srcIdx]?.isInner) continue;
      if (viewHasAgg && !groupByColKeys.has(`${ref.srcIdx}:${ref.colIdx}`)) continue;
      const list = innerExternalFilters.get(ref.srcIdx);
      const entry = {
        colIdx: ref.colIdx,
        colName: viewSources[ref.srcIdx].columns[ref.colIdx],
        allowedKeys: kf.allowedKeys,
      };
      if (list) list.push(entry);
      else innerExternalFilters.set(ref.srcIdx, [entry]);
    }

    if (innerExternalFilters.size === 0) return null;

    if (viewHasAgg) {
      return this.executeSelectCore(stmt, performance.now(), true, innerExternalFilters).values;
    }

    const prepared = this.prepareSelectTuples(stmt, execSubquery, innerExternalFilters, neededColIndices);
    if (prepared.needsAggregation) return null;

    const numItems = prepared.expandedItems.length;
    const activeCols: number[] = [];
    const activeFns: CompiledExprFn[] = [];
    for (let c = 0; c < numItems; c++) {
      if (!neededColIndices || neededColIndices.has(c)) {
        activeCols.push(c);
        activeFns.push(
          compileTupleExpr(prepared.expandedItems[c].expr, prepared.sources, undefined, undefined, execSubquery)
        );
      }
    }
    const activeLen = activeCols.length;
    const outRows = new Array<CellValue[]>(prepared.tuples.length);
    for (let i = 0; i < prepared.tuples.length; i++) {
      const t = prepared.tuples[i];
      const vals = new Array<CellValue>(numItems);
      for (let a = 0; a < activeLen; a++) {
        const colIdx = activeCols[a];
        vals[colIdx] = activeFns[a](t, vals);
      }
      outRows[i] = vals;
    }
    return outRows;
  }

  private prepareSelectTuples(
    stmt: SelectStatement,
    execSubquery: SubqueryExecutor,
    externalKeyFilters?: Map<
      number,
      { colIdx: number; colName: string; allowedKeys: Set<CellValue> }[]
    >,
    projectedOutputIndices?: Set<number>,
    outerScope?: RowScope
  ): {
    sources: CompiledSource[];
    expandedItems: { expr: Expr; label: string }[];
    needsAggregation: boolean;
    tuples: RowTuple[];
    singleTableRows?: CellValue[][];
    streamSingleTable?: (onRow: (row: CellValue[]) => void) => void;
  } {
    const sources: CompiledSource[] = [];
    const tableRefs: { name: string; alias: string; isInner: boolean }[] = [];
    const prefilteredRows = new Map<number, CellValue[][]>();
    const hasOuterRightOrFull = stmt.joins.some((j) => j.type === 'RIGHT' || j.type === 'FULL');

    const loadTableRefSource = (ref: TableRef, isInner: boolean): void => {
      const alias = (ref.alias ?? ref.name).toLowerCase();
      const srcIdx = sources.length;
      if (ref.subquery) {
        const subRes = execSubquery(ref.subquery, outerScope);
        const cols = ref.columnAliases ? ref.columnAliases.slice() : subRes.columns.slice();
        const colMap = new Map<string, number>();
        cols.forEach((c, i) => colMap.set(c.toLowerCase(), i));
        tableRefs.push({ name: ref.name, alias, isInner });
        sources.push({ alias, tableName: ref.name, columns: cols, colMap });
        prefilteredRows.set(srcIdx, subRes.values);
        return;
      }
      const cte = this.getActiveCte(ref.name);
      if (cte) {
        const cols = ref.columnAliases ? ref.columnAliases.slice() : cte.columns.slice();
        const colMap = new Map<string, number>();
        cols.forEach((c, i) => colMap.set(c.toLowerCase(), i));
        tableRefs.push({ name: ref.name, alias, isInner });
        sources.push({ alias, tableName: ref.name, columns: cols, colMap });
        prefilteredRows.set(srcIdx, cte.rows);
        return;
      }
      tableRefs.push({ name: ref.name, alias, isInner });
      const cols = this.getSourceColumnNames(ref.name);
      const collations = this.getSourceColumnCollations(ref.name);
      const colMap = new Map<string, number>();
      cols.forEach((c, i) => colMap.set(c.toLowerCase(), i));
      sources.push({ alias, tableName: ref.name, columns: cols, colMap, collations });
    };

    const joinOnExprs: (Expr | undefined)[] = stmt.joins.map((j) => j.on);
    const hiddenRightCols = new Map<number, Set<string>>();
    const coalescedLeftCols = new Map<string, Expr>();

    if (stmt.from) {
      loadTableRefSource(stmt.from, !hasOuterRightOrFull);

      for (let jIdx = 0; jIdx < stmt.joins.length; jIdx++) {
        const join = stmt.joins[jIdx];
        const rightSrcIdx = jIdx + 1;
        const isInner = !hasOuterRightOrFull && (join.type === 'INNER' || join.type === 'CROSS');
        loadTableRefSource(join.table, isInner);

        let effectiveUsing = join.using;
        if (join.natural) {
          const priorCols = new Set<string>();
          for (let p = 0; p < rightSrcIdx; p++) {
            for (const c of sources[p].columns) priorCols.add(c.toLowerCase());
          }
          effectiveUsing = sources[rightSrcIdx].columns.filter((c) => priorCols.has(c.toLowerCase()));
        }

        if (effectiveUsing && effectiveUsing.length > 0) {
          const onConjuncts: Expr[] = [];
          let hidden = hiddenRightCols.get(rightSrcIdx);
          if (!hidden) {
            hidden = new Set<string>();
            hiddenRightCols.set(rightSrcIdx, hidden);
          }
          for (const colName of effectiveUsing) {
            const colLower = colName.toLowerCase();
            let leftSrc: CompiledSource | undefined;
            for (let p = 0; p < rightSrcIdx; p++) {
              if (sources[p].colMap.has(colLower)) {
                leftSrc = sources[p];
                break;
              }
            }
            if (!leftSrc) {
              throw new Error(`cannot join using column ${colName} - column not present in both tables`);
            }
            const rightSrc = sources[rightSrcIdx];
            if (!rightSrc.colMap.has(colLower)) {
              throw new Error(`cannot join using column ${colName} - column not present in both tables`);
            }
            const lExpr: Expr = { kind: 'column', table: leftSrc.alias, name: colName };
            const rExpr: Expr = { kind: 'column', table: rightSrc.alias, name: colName };
            onConjuncts.push({ kind: 'binary', op: '=', left: lExpr, right: rExpr });
            hidden.add(colLower);
            if (join.type === 'RIGHT' || join.type === 'FULL') {
              coalescedLeftCols.set(`${leftSrc.alias}.${colLower}`, {
                kind: 'func',
                name: 'COALESCE',
                args: [lExpr, rExpr],
              });
            }
          }
          if (onConjuncts.length > 0) {
            let combined = onConjuncts[0];
            for (let k = 1; k < onConjuncts.length; k++) {
              combined = { kind: 'binary', op: 'AND', left: combined, right: onConjuncts[k] };
            }
            joinOnExprs[jIdx] = combined;
          }
        }
      }
    }

    // Expand SELECT * items early so column labels are known even on empty short-circuit
    const expandedItems: { expr: Expr; label: string }[] = [];
    for (let i = 0; i < stmt.items.length; i++) {
      const item = stmt.items[i];
      if (item.expr.kind === 'star') {
        const targetAlias = item.expr.table?.toLowerCase();
        const matchingSources = targetAlias
          ? sources.filter((s) => s.alias === targetAlias)
          : sources;
        for (let sIdx = 0; sIdx < sources.length; sIdx++) {
          const src = sources[sIdx];
          if (!matchingSources.includes(src)) continue;
          const hidden = targetAlias ? undefined : hiddenRightCols.get(sIdx);
          for (const col of src.columns) {
            const colLower = col.toLowerCase();
            if (hidden && hidden.has(colLower)) continue;
            const coalesced = coalescedLeftCols.get(`${src.alias}.${colLower}`);
            expandedItems.push({
              expr: coalesced ?? { kind: 'column', table: src.alias, name: col },
              label: col,
            });
          }
        }
      } else {
        expandedItems.push({
          expr: item.expr,
          label: item.alias ?? defaultColumnLabel(item.expr, i),
        });
      }
    }

    const needsAggregation =
      stmt.groupBy.length > 0 || expandedItems.some((item) => hasAggregate(item.expr));

    // Split WHERE into top-level AND conjuncts for single-table predicate pushdown
    const pushedPredicates = new Map<number, Expr[]>();
    const residualWhere: Expr[] = [];
    if (stmt.where) {
      for (const conjunct of splitAndConjuncts(stmt.where)) {
        const refs = collectExprSources(conjunct, sources);
        if (refs.size === 1) {
          const [srcIdx] = refs;
          if (srcIdx >= 0 && tableRefs[srcIdx]?.isInner) {
            const list = pushedPredicates.get(srcIdx);
            if (list) list.push(conjunct);
            else pushedPredicates.set(srcIdx, [conjunct]);
            continue;
          }
        }
        residualWhere.push(conjunct);
      }
    }

    // Pre-filter INNER JOIN base tables FIRST, then derive semi-join key filters so
    // views with pushed WHERE predicates (e.g. Order Subtotals WHERE Subtotal > 2500)
    // can receive pushed join keys BEFORE materializing!
    const prefilteredSelective = new Set<number>();
    let shortCircuitEmpty = false;
    const isViewSource = (srcIdx: number): boolean => {
      if (prefilteredRows.has(srcIdx)) return false;
      const nameLower = tableRefs[srcIdx].name.toLowerCase();
      return this.masterRows.some((r) => r.type === 'view' && r.name.toLowerCase() === nameLower);
    };
    const deferredViewPredicates: [number, Expr[]][] = [];
    const applySingleSourcePredicates = (srcIdx: number, rawRows: CellValue[][], exprs: Expr[]): CellValue[][] => {
      const singleSrc = [sources[srcIdx]];
      const predFns = exprs.map((e) => compileTupleExpr(e, singleSrc, undefined, undefined, execSubquery, outerScope));
      const filtered: CellValue[][] = [];
      const tmpTuple: RowTuple = [null];
      for (let i = 0; i < rawRows.length; i++) {
        tmpTuple[0] = rawRows[i];
        let pass = true;
        for (let p = 0; p < predFns.length; p++) {
          if (!isTruthy(predFns[p](tmpTuple))) {
            pass = false;
            break;
          }
        }
        if (pass) filtered.push(rawRows[i]);
      }
      return filtered;
    };

    // Collect referenced columns per source BEFORE loading any tables so B-Tree
    // projection pushdown skips decoding unused columns on both direct and filtered reads.
    const neededColsBySource = new Map<number, Set<number>>();
    const collectUsedCols = (expr: Expr) => {
      switch (expr.kind) {
        case 'column': {
          const ref = resolveColumnRef(expr.table, expr.name, sources);
          if (ref && ref.kind === 'source') {
            let s = neededColsBySource.get(ref.srcIdx);
            if (!s) {
              s = new Set<number>();
              neededColsBySource.set(ref.srcIdx, s);
            }
            s.add(ref.colIdx);
          }
          break;
        }
        case 'unary':
        case 'isNull':
        case 'cast':
          collectUsedCols(expr.expr);
          break;
        case 'inSubquery':
          collectUsedCols(expr.expr);
          collectSubqueryCols(expr.query, sources, (ref) => {
            let s = neededColsBySource.get(ref.srcIdx);
            if (!s) {
              s = new Set<number>();
              neededColsBySource.set(ref.srcIdx, s);
            }
            s.add(ref.colIdx);
          });
          break;
        case 'subquery':
        case 'exists':
          collectSubqueryCols(expr.query, sources, (ref) => {
            let s = neededColsBySource.get(ref.srcIdx);
            if (!s) {
              s = new Set<number>();
              neededColsBySource.set(ref.srcIdx, s);
            }
            s.add(ref.colIdx);
          });
          break;
        case 'binary':
          collectUsedCols(expr.left);
          collectUsedCols(expr.right);
          if (expr.escape) collectUsedCols(expr.escape);
          break;
        case 'between':
          collectUsedCols(expr.expr);
          collectUsedCols(expr.low);
          collectUsedCols(expr.high);
          break;
        case 'inList':
          collectUsedCols(expr.expr);
          for (const it of expr.list) collectUsedCols(it);
          break;
        case 'case':
          if (expr.baseExpr) collectUsedCols(expr.baseExpr);
          for (const w of expr.whens) {
            collectUsedCols(w.cond);
            collectUsedCols(w.then);
          }
          if (expr.elseExpr) collectUsedCols(expr.elseExpr);
          break;
        case 'rowValue':
          for (const it of expr.items) collectUsedCols(it);
          break;
        case 'collate':
          collectUsedCols(expr.expr);
          break;
        case 'func':
          for (const a of expr.args) collectUsedCols(a);
          if (expr.filter) collectUsedCols(expr.filter);
          if (expr.over) {
            for (const p of expr.over.partitionBy) collectUsedCols(p);
            for (const o of expr.over.orderBy) collectUsedCols(o.expr);
          }
          break;
      }
    };
    for (let i = 0; i < expandedItems.length; i++) {
      if (!projectedOutputIndices || projectedOutputIndices.has(i)) {
        collectUsedCols(expandedItems[i].expr);
      }
    }
    for (const jOn of joinOnExprs) if (jOn) collectUsedCols(jOn);
    if (stmt.where) collectUsedCols(stmt.where);
    for (const g of stmt.groupBy) collectUsedCols(g);
    if (stmt.having) collectUsedCols(stmt.having);
    if (stmt.windows) {
      for (const w of stmt.windows.values()) {
        for (const p of w.partitionBy) collectUsedCols(p);
        for (const o of w.orderBy) collectUsedCols(o.expr);
      }
    }
    for (const o of stmt.orderBy) collectUsedCols(o.expr);
    if (externalKeyFilters) {
      for (const [srcIdx, list] of externalKeyFilters.entries()) {
        let s = neededColsBySource.get(srcIdx);
        if (!s) {
          s = new Set<number>();
          neededColsBySource.set(srcIdx, s);
        }
        for (let f = 0; f < list.length; f++) s.add(list[f].colIdx);
      }
    }

    // Helper: extract single-column literal equality (col = lit) or IN (lit1, ...) for B-Tree pushdown
    const extractLiteralFilter = (
      srcIdx: number,
      exprs: Expr[]
    ): { colIdx: number; lookupSet: Set<CellValue>; allNonNegInts: boolean; intKeys: number[] } | null => {
      const singleSrc = [sources[srcIdx]];
      for (let i = 0; i < exprs.length; i++) {
        const e = exprs[i];
        let colExpr: Extract<Expr, { kind: 'column' }> | null = null;
        let literals: CellValue[] | null = null;
        if (e.kind === 'binary' && e.op === '=') {
          if (e.left.kind === 'column' && isConstantExpr(e.right)) {
            colExpr = e.left;
            const v = evalExpr(e.right, {}, undefined, execSubquery);
            if (v !== null) literals = [v];
          } else if (e.right.kind === 'column' && isConstantExpr(e.left)) {
            colExpr = e.right;
            const v = evalExpr(e.left, {}, undefined, execSubquery);
            if (v !== null) literals = [v];
          }
        } else if (e.kind === 'inList' && !e.negated && e.expr.kind === 'column' && e.list.length > 0) {
          if (e.list.every(isConstantExpr)) {
            colExpr = e.expr;
            literals = [];
            for (let k = 0; k < e.list.length; k++) {
              const v = evalExpr(e.list[k], {}, undefined, execSubquery);
              if (v !== null) literals.push(v);
            }
          }
        }
        if (!colExpr || !literals || literals.length === 0) continue;
        const ref = resolveColumnRef(colExpr.table, colExpr.name, singleSrc);
        if (!ref || ref.kind !== 'source') continue;
        const lookupSet = new Set<CellValue>();
        const intKeySet = new Set<number>();
        let allNonNegInts = true;
        for (let k = 0; k < literals.length; k++) {
          const v = literals[k];
          lookupSet.add(v);
          if (typeof v === 'number') {
            lookupSet.add(String(v));
            if (v >= 0 && Number.isSafeInteger(v)) intKeySet.add(v);
            else allNonNegInts = false;
          } else if (typeof v === 'string') {
            const trimmed = v.trim();
            if (trimmed !== '' && !Number.isNaN(Number(trimmed))) {
              const num = Number(trimmed);
              lookupSet.add(num);
              if (num >= 0 && Number.isSafeInteger(num)) intKeySet.add(num);
              else allNonNegInts = false;
            } else {
              allNonNegInts = false;
            }
          } else {
            allNonNegInts = false;
          }
        }
        const intKeys = allNonNegInts ? Array.from(intKeySet).sort((a, b) => a - b) : [];
        return { colIdx: ref.colIdx, lookupSet, allNonNegInts, intKeys };
      }
      return null;
    };

    // Fused B-Tree Scan -> Single-Table GROUP BY / Aggregate / DISTINCT:
    // For an uncached physical table with no JOINs, stream rows directly from B-Tree bytes
    // using a single reusable scratch buffer (zero per-row JS array allocations).
    if (stmt.from && stmt.joins.length === 0 && (needsAggregation || stmt.distinct) && !prefilteredRows.has(0)) {
      const baseName = tableRefs[0].name;
      const baseKey = baseName.toLowerCase();
      if (!this.tableCache.has(baseKey) && !this.projectedTableCache.has(baseKey)) {
        const master = this.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === baseKey
        );
        if (master && master.rootpage > 0) {
          const colInfos = this.getTableColumns(master.name);
          const colCount = colInfos.length;
          const rowidAliasIdx = getRowidAliasIndex(colInfos);
          const neededSet = neededColsBySource.get(0) ?? new Set<number>();
          let colMask: Uint8Array | undefined;
          let maxNeededCol: number | undefined;
          if (colCount > 0 && neededSet.size < colCount) {
            colMask = new Uint8Array(colCount);
            maxNeededCol = -1;
            for (const c of neededSet) {
              if (c >= 0 && c < colCount) {
                colMask[c] = 1;
                if (c > maxNeededCol) maxNeededCol = c;
              }
            }
          }
          const extFilters = externalKeyFilters?.get(0);
          let primaryFilter: { colIdx: number; allowedKeys: Set<CellValue> } | undefined =
            extFilters && extFilters.length > 0 ? extFilters[0] : undefined;
          const extraFilters = extFilters && extFilters.length > 1 ? extFilters.slice(1) : undefined;
          if (!primaryFilter && stmt.where) {
            const litFlt = extractLiteralFilter(0, splitAndConjuncts(stmt.where));
            if (litFlt) {
              primaryFilter = { colIdx: litFlt.colIdx, allowedKeys: litFlt.lookupSet };
            }
          }
          const whereFn = stmt.where
            ? compileTupleExpr(stmt.where, sources, undefined, undefined, execSubquery, outerScope)
            : null;

          const streamSingleTable = (onRow: (row: CellValue[]) => void) => {
            const tmpTuple: RowTuple = [null];
            scanTableRowsDirect(
              this.rawBytes,
              this.header,
              master.rootpage,
              colCount,
              rowidAliasIdx,
              (row) => {
                if (extraFilters) {
                  for (let f = 0; f < extraFilters.length; f++) {
                    if (!extraFilters[f].allowedKeys.has(row[extraFilters[f].colIdx])) return;
                  }
                }
                if (whereFn) {
                  tmpTuple[0] = row;
                  if (!isTruthy(whereFn(tmpTuple))) return;
                }
                onRow(row);
              },
              colMask,
              maxNeededCol,
              primaryFilter ? primaryFilter.colIdx : -1,
              primaryFilter ? primaryFilter.allowedKeys : undefined
            );
          };

          return { sources, expandedItems, needsAggregation, tuples: [], streamSingleTable };
        }
      }
    }

    for (const [srcIdx, exprs] of pushedPredicates.entries()) {
      if (prefilteredRows.has(srcIdx)) {
        const existingRows = prefilteredRows.get(srcIdx)!;
        const filtered = applySingleSourcePredicates(srcIdx, existingRows, exprs);
        prefilteredRows.set(srcIdx, filtered);
        if (filtered.length < existingRows.length * 0.5) {
          prefilteredSelective.add(srcIdx);
        }
        if (filtered.length === 0) {
          shortCircuitEmpty = true;
          break;
        }
        continue;
      }
      if (isViewSource(srcIdx)) {
        deferredViewPredicates.push([srcIdx, exprs]);
        continue;
      }
      const srcName = tableRefs[srcIdx].name;
      const srcKey = srcName.toLowerCase();
      const neededSet = neededColsBySource.get(srcIdx) ?? new Set<number>();

      // Fast B-Tree point lookup (INTEGER PRIMARY KEY) or binary pre-filter for uncached physical tables
      let rawRows: CellValue[][] | null = null;
      let totalSourceRows = 0;
      if (!this.tableCache.has(srcKey) && !this.projectedTableCache.has(srcKey)) {
        const master = this.masterRows.find(
          (r) => r.type === 'table' && r.name.toLowerCase() === srcKey
        );
        if (master && master.rootpage > 0) {
          const litFlt = extractLiteralFilter(srcIdx, exprs);
          if (litFlt) {
            const colInfos = this.getTableColumns(master.name);
            const colCount = colInfos.length;
            const rowidAliasIdx = getRowidAliasIndex(colInfos);
            let colMask: Uint8Array | undefined;
            let maxNeededCol: number | undefined;
            if (colCount > 0 && neededSet.size < colCount) {
              colMask = new Uint8Array(colCount);
              maxNeededCol = -1;
              for (const c of neededSet) {
                if (c >= 0 && c < colCount) {
                  colMask[c] = 1;
                  if (c > maxNeededCol) maxNeededCol = c;
                }
              }
            }
            if (
              litFlt.colIdx === rowidAliasIdx &&
              litFlt.allNonNegInts &&
              litFlt.intKeys.length > 0 &&
              litFlt.intKeys.length <= 64
            ) {
              const found: CellValue[][] = [];
              for (let k = 0; k < litFlt.intKeys.length; k++) {
                const row = findRowByRowid(
                  this.rawBytes,
                  this.header,
                  master.rootpage,
                  litFlt.intKeys[k],
                  colCount,
                  rowidAliasIdx,
                  colMask,
                  maxNeededCol
                );
                if (row !== null) found.push(row);
              }
              rawRows = found;
              totalSourceRows = this.getCachedRowCount(master.name, master.rootpage);
            } else {
              let indexedRows: CellValue[][] | null = null;
              if (litFlt.lookupSet.size > 0 && litFlt.lookupSet.size <= 64) {
                const colName = sources[srcIdx].columns[litFlt.colIdx];
                const idxRoot = colName ? this.getIndexRootPage(master.name, colName) : null;
                if (idxRoot !== null) {
                  const rowidSet = new Set<number>();
                  let overflowed = false;
                  for (const keyVal of litFlt.lookupSet) {
                    const ids = findRowidsByIndexKey(
                      this.rawBytes,
                      this.header,
                      idxRoot,
                      keyVal,
                      5000
                    );
                    if (ids === null) {
                      overflowed = true;
                      break;
                    }
                    for (let j = 0; j < ids.length; j++) {
                      rowidSet.add(ids[j]);
                    }
                    if (rowidSet.size > 5000) {
                      overflowed = true;
                      break;
                    }
                  }
                  if (!overflowed) {
                    const sortedIds = Array.from(rowidSet).sort((a, b) => a - b);
                    const found: CellValue[][] = [];
                    for (let j = 0; j < sortedIds.length; j++) {
                      const row = findRowByRowid(
                        this.rawBytes,
                        this.header,
                        master.rootpage,
                        sortedIds[j],
                        colCount,
                        rowidAliasIdx,
                        colMask,
                        maxNeededCol
                      );
                      if (row !== null) found.push(row);
                    }
                    indexedRows = found;
                  }
                }
              }
              if (indexedRows !== null) {
                rawRows = indexedRows;
                totalSourceRows = this.getCachedRowCount(master.name, master.rootpage);
              } else {
                rawRows = readTableRowsFiltered(
                  this.rawBytes,
                  this.header,
                  master.rootpage,
                  colCount,
                  rowidAliasIdx,
                  litFlt.colIdx,
                  litFlt.lookupSet,
                  colMask,
                  maxNeededCol
                );
                totalSourceRows = this.getCachedRowCount(master.name, master.rootpage);
              }
            }
          } else {
            // Try B-Tree range scan (>, >=, <, <=, BETWEEN) on rowid PK or secondary index
            const singleSrc = [sources[srcIdx]];
            const rangeMap = new Map<
              number,
              { minVal: CellValue | null; minInc: boolean; maxVal: CellValue | null; maxInc: boolean }
            >();
            const updateBound = (
              colIdx: number,
              isMin: boolean,
              val: CellValue,
              inc: boolean
            ) => {
              if (val === null) return;
              let entry = rangeMap.get(colIdx);
              if (!entry) {
                entry = { minVal: null, minInc: true, maxVal: null, maxInc: true };
                rangeMap.set(colIdx, entry);
              }
              if (isMin) {
                if (
                  entry.minVal === null ||
                  compareValues(val, entry.minVal) > 0 ||
                  (compareValues(val, entry.minVal) === 0 && !inc)
                ) {
                  entry.minVal = val;
                  entry.minInc = inc;
                }
              } else {
                if (
                  entry.maxVal === null ||
                  compareValues(val, entry.maxVal) < 0 ||
                  (compareValues(val, entry.maxVal) === 0 && !inc)
                ) {
                  entry.maxVal = val;
                  entry.maxInc = inc;
                }
              }
            };

            for (let i = 0; i < exprs.length; i++) {
              const e = exprs[i];
              if (
                e.kind === 'between' &&
                !e.negated &&
                e.expr.kind === 'column' &&
                isConstantExpr(e.low) &&
                isConstantExpr(e.high)
              ) {
                const ref = resolveColumnRef(e.expr.table, e.expr.name, singleSrc);
                if (ref && ref.kind === 'source') {
                  const lo = evalExpr(e.low, {}, undefined, execSubquery);
                  const hi = evalExpr(e.high, {}, undefined, execSubquery);
                  if (lo !== null) updateBound(ref.colIdx, true, lo, true);
                  if (hi !== null) updateBound(ref.colIdx, false, hi, true);
                }
              } else if (
                e.kind === 'binary' &&
                (e.op === '>' || e.op === '>=' || e.op === '<' || e.op === '<=')
              ) {
                if (e.left.kind === 'column' && isConstantExpr(e.right)) {
                  const ref = resolveColumnRef(e.left.table, e.left.name, singleSrc);
                  if (ref && ref.kind === 'source') {
                    const v = evalExpr(e.right, {}, undefined, execSubquery);
                    if (v !== null) {
                      updateBound(
                        ref.colIdx,
                        e.op === '>' || e.op === '>=',
                        v,
                        e.op === '>=' || e.op === '<='
                      );
                    }
                  }
                } else if (e.right.kind === 'column' && isConstantExpr(e.left)) {
                  const ref = resolveColumnRef(e.right.table, e.right.name, singleSrc);
                  if (ref && ref.kind === 'source') {
                    const v = evalExpr(e.left, {}, undefined, execSubquery);
                    if (v !== null) {
                      // Flip operator: v < col => col > v, v <= col => col >= v, etc.
                      updateBound(
                        ref.colIdx,
                        e.op === '<' || e.op === '<=',
                        v,
                        e.op === '<=' || e.op === '>='
                      );
                    }
                  }
                }
              }
            }

            if (rangeMap.size > 0) {
              const colInfos = this.getTableColumns(master.name);
              const colCount = colInfos.length;
              const rowidAliasIdx = getRowidAliasIndex(colInfos);
              let colMask: Uint8Array | undefined;
              let maxNeededCol: number | undefined;
              if (colCount > 0 && neededSet.size < colCount) {
                colMask = new Uint8Array(colCount);
                maxNeededCol = -1;
                for (const c of neededSet) {
                  if (c >= 0 && c < colCount) {
                    colMask[c] = 1;
                    if (c > maxNeededCol) maxNeededCol = c;
                  }
                }
              }

              const pkRange = rowidAliasIdx >= 0 ? rangeMap.get(rowidAliasIdx) : undefined;
              if (
                pkRange &&
                (pkRange.minVal === null || typeof pkRange.minVal === 'number') &&
                (pkRange.maxVal === null || typeof pkRange.maxVal === 'number')
              ) {
                let minRid: number | null = null;
                let maxRid: number | null = null;
                if (typeof pkRange.minVal === 'number') {
                  minRid = pkRange.minInc
                    ? Math.ceil(pkRange.minVal)
                    : Math.floor(pkRange.minVal) + 1;
                  if (minRid < 0) minRid = 0;
                }
                if (typeof pkRange.maxVal === 'number') {
                  maxRid = pkRange.maxInc
                    ? Math.floor(pkRange.maxVal)
                    : Math.ceil(pkRange.maxVal) - 1;
                }
                const rangeRows = findRowsByRowidRange(
                  this.rawBytes,
                  this.header,
                  master.rootpage,
                  minRid,
                  maxRid,
                  colCount,
                  rowidAliasIdx,
                  colMask,
                  maxNeededCol,
                  10000
                );
                if (rangeRows !== null) {
                  rawRows = rangeRows;
                  totalSourceRows = this.getCachedRowCount(master.name, master.rootpage);
                }
              }

              if (rawRows === null) {
                for (const [rColIdx, rBounds] of rangeMap) {
                  const colName = sources[srcIdx].columns[rColIdx];
                  const idxRoot = colName ? this.getIndexRootPage(master.name, colName) : null;
                  if (idxRoot === null) continue;
                  const ids = findRowidsByIndexRange(
                    this.rawBytes,
                    this.header,
                    idxRoot,
                    rBounds.minVal,
                    rBounds.minInc,
                    rBounds.maxVal,
                    rBounds.maxInc,
                    5000
                  );
                  if (ids !== null) {
                    const uniqueIds = Array.from(new Set(ids)).sort((a, b) => a - b);
                    const found: CellValue[][] = [];
                    for (let j = 0; j < uniqueIds.length; j++) {
                      const row = findRowByRowid(
                        this.rawBytes,
                        this.header,
                        master.rootpage,
                        uniqueIds[j],
                        colCount,
                        rowidAliasIdx,
                        colMask,
                        maxNeededCol
                      );
                      if (row !== null) found.push(row);
                    }
                    rawRows = found;
                    totalSourceRows = this.getCachedRowCount(master.name, master.rootpage);
                    break;
                  }
                }
              }
            }
          }
        }
      }

      if (rawRows === null) {
        rawRows = this.readTableRowsForQuery(srcName, neededSet);
        totalSourceRows = rawRows.length;
      }
      const filtered = applySingleSourcePredicates(srcIdx, rawRows, exprs);
      prefilteredRows.set(srcIdx, filtered);
      if (filtered.length < totalSourceRows * 0.5) {
        prefilteredSelective.add(srcIdx);
      }
      if (filtered.length === 0) {
        shortCircuitEmpty = true;
        break;
      }
    }

    // Derive semi-join key filters from selective (<50%) prefiltered INNER JOIN tables across equijoins.
    // Skipping non-selective filters (e.g. ShippedDate IS NOT NULL matching 99.9% of rows) avoids
    // pointless hash-set probes over 600k rows and preserves full viewCache reuse.
    const sourceKeyFilters = new Map<
      number,
      { colIdx: number; colName: string; allowedKeys: Set<CellValue> }[]
    >();
    if (externalKeyFilters) {
      for (const [srcIdx, list] of externalKeyFilters.entries()) {
        sourceKeyFilters.set(srcIdx, list.slice());
      }
    }

    if (!shortCircuitEmpty && prefilteredSelective.size > 0) {
      for (let j = 0; j < stmt.joins.length; j++) {
        const join = stmt.joins[j];
        const jOn = joinOnExprs[j];
        if (join.type !== 'INNER' || !jOn) continue;
        if (jOn.kind !== 'binary' || jOn.op !== '=') continue;
        const { left, right } = jOn;
        if (left.kind !== 'column' || right.kind !== 'column') continue;
        const rightSrcIdx = j + 1;
        const prefixSources = sources.slice(0, rightSrcIdx + 1);
        const leftRef = resolveColumnRef(left.table, left.name, prefixSources);
        const rightRef = resolveColumnRef(right.table, right.name, prefixSources);
        if (!leftRef || leftRef.kind !== 'source' || !rightRef || rightRef.kind !== 'source') continue;

        let filteredSide: { srcIdx: number; colIdx: number } | null = null;
        let targetSide: { srcIdx: number; colIdx: number } | null = null;
        if (
          prefilteredSelective.has(leftRef.srcIdx) &&
          !prefilteredRows.has(rightRef.srcIdx) &&
          tableRefs[leftRef.srcIdx]?.isInner &&
          tableRefs[rightRef.srcIdx]?.isInner
        ) {
          filteredSide = leftRef;
          targetSide = rightRef;
        } else if (
          prefilteredSelective.has(rightRef.srcIdx) &&
          !prefilteredRows.has(leftRef.srcIdx) &&
          tableRefs[rightRef.srcIdx]?.isInner &&
          tableRefs[leftRef.srcIdx]?.isInner
        ) {
          filteredSide = rightRef;
          targetSide = leftRef;
        }

        if (filteredSide && targetSide) {
          const fRows = prefilteredRows.get(filteredSide.srcIdx)!;
          const allowedKeys = new Set<CellValue>();
          const fCol = filteredSide.colIdx;
          for (let i = 0; i < fRows.length; i++) {
            const k = fRows[i][fCol];
            if (k !== null) allowedKeys.add(k);
          }
          if (allowedKeys.size === 0) {
            shortCircuitEmpty = true;
            break;
          }
          const entry = {
            colIdx: targetSide.colIdx,
            colName: sources[targetSide.srcIdx].columns[targetSide.colIdx],
            allowedKeys,
          };
          const list = sourceKeyFilters.get(targetSide.srcIdx);
          if (list) list.push(entry);
          else sourceKeyFilters.set(targetSide.srcIdx, [entry]);
        }
      }
    }

    // Now evaluate deferred view predicates, passing pushed semi-join key filters AND
    // single-source literal equality/IN filters into readViewFiltered!
    if (!shortCircuitEmpty && deferredViewPredicates.length > 0) {
      for (const [srcIdx, exprs] of deferredViewPredicates) {
        const existingFilters = sourceKeyFilters.get(srcIdx);
        const litFlt = extractLiteralFilter(srcIdx, exprs);
        let combinedFilters = existingFilters ? existingFilters.slice() : [];
        if (litFlt && litFlt.lookupSet.size > 0 && litFlt.lookupSet.size <= 256) {
          combinedFilters.push({
            colIdx: litFlt.colIdx,
            colName: sources[srcIdx].columns[litFlt.colIdx],
            allowedKeys: litFlt.lookupSet,
          });
        }
        let rawRows: CellValue[][] | null = null;
        if (combinedFilters.length > 0) {
          rawRows = this.readViewFiltered(tableRefs[srcIdx].name, combinedFilters, execSubquery);
        }
        if (rawRows === null) {
          rawRows = this.readTableData(tableRefs[srcIdx].name).rows;
        }
        const filtered = applySingleSourcePredicates(srcIdx, rawRows, exprs);
        prefilteredRows.set(srcIdx, filtered);
        if (filtered.length === 0) {
          shortCircuitEmpty = true;
          break;
        }
      }
    }

    const loadSourceRows = (
      srcIdx: number
    ): {
      rows: CellValue[][];
      inlineFilters?: { colIdx: number; colName: string; allowedKeys: Set<CellValue> }[];
    } => {
      const pre = prefilteredRows.get(srcIdx);
      if (pre) return { rows: pre };
      const neededSet = neededColsBySource.get(srcIdx) ?? new Set<number>();
      const filters = sourceKeyFilters.get(srcIdx);
      if (filters && filters.length > 0) {
        const srcName = tableRefs[srcIdx].name;
        const srcKey = srcName.toLowerCase();
        const viewFiltered = this.readViewFiltered(
          srcName,
          filters,
          execSubquery,
          neededSet
        );
        if (viewFiltered !== null) {
          return { rows: viewFiltered };
        }
        // If this is an uncached physical table, probe PK / secondary index when selective,
        // otherwise filter directly while decoding B-Tree bytes!
        if (!this.tableCache.has(srcKey)) {
          const master = this.masterRows.find(
            (r) => r.type === 'table' && r.name.toLowerCase() === srcKey
          );
          if (master && master.rootpage > 0) {
            const colInfos = this.getTableColumns(master.name);
            const colCount = colInfos.length;
            const rowidAliasIdx = getRowidAliasIndex(colInfos);
            let colMask: Uint8Array | undefined;
            let maxNeededCol: number | undefined;
            if (colCount > 0 && neededSet.size < colCount) {
              colMask = new Uint8Array(colCount);
              maxNeededCol = -1;
              for (const c of neededSet) {
                if (c >= 0 && c < colCount) {
                  colMask[c] = 1;
                  if (c > maxNeededCol) maxNeededCol = c;
                }
              }
            }
            const f0 = filters[0];
            let rows: CellValue[][] | null = null;
            if (f0.allowedKeys.size > 0 && f0.allowedKeys.size <= 64) {
              if (f0.colIdx === rowidAliasIdx) {
                const intKeys = new Set<number>();
                let allInts = true;
                for (const v of f0.allowedKeys) {
                  if (typeof v === 'number' && v >= 0 && Number.isSafeInteger(v)) {
                    intKeys.add(v);
                  } else if (typeof v === 'string') {
                    const n = Number(v);
                    if (v.trim() !== '' && n >= 0 && Number.isSafeInteger(n)) intKeys.add(n);
                    else { allInts = false; break; }
                  } else {
                    allInts = false;
                    break;
                  }
                }
                if (allInts && intKeys.size > 0) {
                  const found: CellValue[][] = [];
                  for (const k of Array.from(intKeys).sort((a, b) => a - b)) {
                    const r = findRowByRowid(
                      this.rawBytes,
                      this.header,
                      master.rootpage,
                      k,
                      colCount,
                      rowidAliasIdx,
                      colMask,
                      maxNeededCol
                    );
                    if (r !== null) found.push(r);
                  }
                  rows = found;
                }
              } else {
                const idxRoot = this.getIndexRootPage(master.name, f0.colName);
                if (idxRoot !== null) {
                  const rowidSet = new Set<number>();
                  let overflowed = false;
                  for (const v of f0.allowedKeys) {
                    const ids = findRowidsByIndexKey(this.rawBytes, this.header, idxRoot, v, 5000);
                    if (ids === null) { overflowed = true; break; }
                    for (let j = 0; j < ids.length; j++) rowidSet.add(ids[j]);
                    if (rowidSet.size > 5000) { overflowed = true; break; }
                  }
                  if (!overflowed) {
                    const found: CellValue[][] = [];
                    for (const rid of Array.from(rowidSet).sort((a, b) => a - b)) {
                      const r = findRowByRowid(
                        this.rawBytes,
                        this.header,
                        master.rootpage,
                        rid,
                        colCount,
                        rowidAliasIdx,
                        colMask,
                        maxNeededCol
                      );
                      if (r !== null) found.push(r);
                    }
                    rows = found;
                  }
                }
              }
            }
            if (rows === null) {
              rows = readTableRowsFiltered(
                this.rawBytes,
                this.header,
                master.rootpage,
                colCount,
                rowidAliasIdx,
                f0.colIdx,
                f0.allowedKeys,
                colMask,
                maxNeededCol
              );
            }
            return {
              rows,
              inlineFilters: filters.length > 1 ? filters.slice(1) : undefined,
            };
          }
        }
      }
      return {
        rows: this.readTableRowsForQuery(tableRefs[srcIdx].name, neededSet),
        inlineFilters: filters && filters.length > 0 ? filters : undefined,
      };
    };

    // Build joined RowTuples (zero JS object allocations!)
    let tuples: RowTuple[] = [];
    if (!stmt.from) {
      tuples = [[]];
    } else if (!shortCircuitEmpty) {
      const baseLoaded = loadSourceRows(0);
      let baseRows = baseLoaded.rows;
      if (baseLoaded.inlineFilters) {
        const flt = baseLoaded.inlineFilters;
        const filteredBase: CellValue[][] = [];
        if (flt.length === 1) {
          const c0 = flt[0].colIdx;
          const s0 = flt[0].allowedKeys;
          for (let i = 0; i < baseRows.length; i++) {
            if (s0.has(baseRows[i][c0])) filteredBase.push(baseRows[i]);
          }
        } else {
          for (let i = 0; i < baseRows.length; i++) {
            const r = baseRows[i];
            let ok = true;
            for (let f = 0; f < flt.length; f++) {
              if (!flt[f].allowedKeys.has(r[flt[f].colIdx])) {
                ok = false;
                break;
              }
            }
            if (ok) filteredBase.push(r);
          }
        }
        baseRows = filteredBase;
      }
      // Single-table aggregation fast path: skip wrapping 600k rows into 1-element RowTuple arrays!
      if (stmt.joins.length === 0 && needsAggregation) {
        let rowsOut = baseRows;
        if (residualWhere.length > 0 && rowsOut.length > 0) {
          const predFns = residualWhere.map((e) => compileTupleExpr(e, sources, undefined, undefined, execSubquery, outerScope));
          const filtered: CellValue[][] = [];
          const tmpTuple: RowTuple = [null];
          for (let i = 0; i < rowsOut.length; i++) {
            tmpTuple[0] = rowsOut[i];
            let pass = true;
            for (let p = 0; p < predFns.length; p++) {
              if (!isTruthy(predFns[p](tmpTuple))) {
                pass = false;
                break;
              }
            }
            if (pass) filtered.push(rowsOut[i]);
          }
          rowsOut = filtered;
        }
        return { sources, expandedItems, needsAggregation, tuples: [], singleTableRows: rowsOut };
      }

      const totalSources = sources.length;
      tuples = new Array<RowTuple>(baseRows.length);
      for (let i = 0; i < baseRows.length; i++) {
        const t = new Array<CellValue[] | null>(totalSources);
        t[0] = baseRows[i];
        tuples[i] = t;
      }

      // Order joins within contiguous INNER JOIN runs so tiny tables whose ON only
      // depends on already-joined sources (e.g. Shippers on Orders.ShipVia) execute
      // BEFORE huge tables (e.g. Order Details with 609k rows).
      const estimateTableSize = (srcIdx: number): number => {
        const pre = prefilteredRows.get(srcIdx);
        if (pre) return pre.length;
        const name = tableRefs[srcIdx].name;
        const key = name.toLowerCase();
        const cached = this.tableCache.get(key);
        if (cached) return cached.rows.length;
        const master = this.masterRows.find((r) => r.type === 'table' && r.name.toLowerCase() === key);
        if (master && master.rootpage > 0) {
          return this.getCachedRowCount(master.name, master.rootpage);
        }
        return 1_000_000;
      };

      const joinOrder: number[] = [];
      const joinedSet = new Set<number>([0]);
      let runStart = 0;
      while (runStart < stmt.joins.length) {
        if (stmt.joins[runStart].type !== 'INNER') {
          joinOrder.push(runStart);
          joinedSet.add(runStart + 1);
          runStart++;
          continue;
        }
        let runEnd = runStart;
        while (runEnd < stmt.joins.length && stmt.joins[runEnd].type === 'INNER') runEnd++;
        if (runEnd - runStart === 1) {
          joinOrder.push(runStart);
          joinedSet.add(runStart + 1);
        } else {
          const remaining: number[] = [];
          for (let k = runStart; k < runEnd; k++) remaining.push(k);
          while (remaining.length > 0) {
            let bestPos = 0;
            let bestSize = Infinity;
            for (let idx = 0; idx < remaining.length; idx++) {
              const jIdx = remaining[idx];
              const rSrc = jIdx + 1;
              const onExpr = joinOnExprs[jIdx];
              let ready = true;
              if (onExpr) {
                const refs = collectExprSources(onExpr, sources);
                for (const s of refs) {
                  if (s !== rSrc && !joinedSet.has(s)) {
                    ready = false;
                    break;
                  }
                }
              }
              if (!ready) continue;
              const est = estimateTableSize(rSrc);
              if (est < bestSize) {
                bestSize = est;
                bestPos = idx;
              }
            }
            const chosen = remaining.splice(bestPos, 1)[0];
            joinOrder.push(chosen);
            joinedSet.add(chosen + 1);
          }
        }
        runStart = runEnd;
      }

      const activeJoined = new Set<number>([0]);
      for (let ordIdx = 0; ordIdx < joinOrder.length; ordIdx++) {
        const j = joinOrder[ordIdx];
        if (tuples.length === 0 && (stmt.joins[j].type === 'INNER' || stmt.joins[j].type === 'CROSS')) break;
        const join = stmt.joins[j];
        const rightSrcIdx = j + 1;

        // Detect equijoin (leftCol = rightCol) BEFORE loading right rows so we can
        // fuse B-Tree scanning directly into the hash-join probe for uncached large tables!
        let hashLeftSrcIdx = -1;
        let hashLeftColIdx = -1;
        let hashRightColIdx = -1;
        const effectiveOn = joinOnExprs[j];
        if (effectiveOn && effectiveOn.kind === 'binary' && effectiveOn.op === '=') {
          const { left, right } = effectiveOn;
          if (left.kind === 'column' && right.kind === 'column') {
            const leftRef = resolveColumnRef(left.table, left.name, sources);
            const rightRef = resolveColumnRef(right.table, right.name, sources);
            if (leftRef?.kind === 'source' && rightRef?.kind === 'source') {
              if (rightRef.srcIdx === rightSrcIdx && activeJoined.has(leftRef.srcIdx)) {
                hashLeftSrcIdx = leftRef.srcIdx;
                hashLeftColIdx = leftRef.colIdx;
                hashRightColIdx = rightRef.colIdx;
              } else if (leftRef.srcIdx === rightSrcIdx && activeJoined.has(rightRef.srcIdx)) {
                hashLeftSrcIdx = rightRef.srcIdx;
                hashLeftColIdx = rightRef.colIdx;
                hashRightColIdx = leftRef.colIdx;
              }
            }
          }
        }
        activeJoined.add(rightSrcIdx);

        // Fused B-Tree Scan -> Hash-Join Probe for uncached physical right tables:
        // Build hash table on smaller left side, then stream right B-Tree rows directly into
        // the probe — skipping non-matching rows before decoding remaining columns and
        // avoiding the intermediate rightRows array allocation!
        if (
          join.type === 'INNER' &&
          hashRightColIdx !== -1 &&
          hashLeftSrcIdx !== -1 &&
          !prefilteredRows.has(rightSrcIdx)
        ) {
          const rightName = tableRefs[rightSrcIdx].name;
          const rightKey = rightName.toLowerCase();
          if (!this.tableCache.has(rightKey) && !this.projectedTableCache.has(rightKey)) {
            const rightMaster = this.masterRows.find(
              (r) => r.type === 'table' && r.name.toLowerCase() === rightKey
            );
            if (
              rightMaster &&
              rightMaster.rootpage > 0 &&
              tuples.length <= this.getCachedRowCount(rightMaster.name, rightMaster.rootpage)
            ) {
              const uniqueLeft = new Map<CellValue, RowTuple>();
              let multiLeft: Map<CellValue, RowTuple[]> | null = null;
              for (let i = 0; i < tuples.length; i++) {
                const lt = tuples[i];
                const lrow = lt[hashLeftSrcIdx];
                const k = lrow !== null ? lrow[hashLeftColIdx] : null;
                if (k === null) continue;
                if (multiLeft !== null) {
                  const bucket = multiLeft.get(k);
                  if (bucket) bucket.push(lt);
                  else {
                    const prev = uniqueLeft.get(k);
                    if (prev !== undefined) multiLeft.set(k, [prev, lt]);
                    else uniqueLeft.set(k, lt);
                  }
                } else {
                  const prev = uniqueLeft.get(k);
                  if (prev !== undefined) {
                    multiLeft = new Map<CellValue, RowTuple[]>();
                    multiLeft.set(k, [prev, lt]);
                  } else {
                    uniqueLeft.set(k, lt);
                  }
                }
              }

              const colInfos = this.getTableColumns(rightMaster.name);
              const colCount = colInfos.length;
              const rowidAliasIdx = getRowidAliasIndex(colInfos);
              const neededSet = neededColsBySource.get(rightSrcIdx) ?? new Set<number>();
              let colMask: Uint8Array | undefined;
              let maxNeededCol: number | undefined;
              if (colCount > 0 && neededSet.size < colCount) {
                colMask = new Uint8Array(colCount);
                maxNeededCol = -1;
                for (const c of neededSet) {
                  if (c >= 0 && c < colCount) {
                    colMask[c] = 1;
                    if (c > maxNeededCol) maxNeededCol = c;
                  }
                }
              }

              const estRight = this.getCachedRowCount(rightMaster.name, rightMaster.rootpage);
              const srcFilters = sourceKeyFilters.get(rightSrcIdx);
              const useSrcFilter = srcFilters !== undefined && srcFilters.length > 0;
              const primaryFCol = useSrcFilter ? srcFilters[0].colIdx : -1;
              const primaryFSet: { has(v: CellValue): boolean } | undefined = useSrcFilter
                ? srcFilters[0].allowedKeys
                : undefined;
              const extraFilters =
                useSrcFilter && srcFilters.length > 1 ? srcFilters.slice(1) : undefined;
              const allocateFresh = !useSrcFilter;

              // Index Nested-Loop Join: when left side has <= 256 distinct keys and right table
              // has a PK or secondary index on hashRightColIdx, probe the B-Tree directly instead
              // of scanning all 609k right rows!
              let indexJoinedTuples: RowTuple[] | null = null;
              if (uniqueLeft.size > 0 && uniqueLeft.size <= 256) {
                const isPkJoin = hashRightColIdx === rowidAliasIdx;
                const rightColName = sources[rightSrcIdx].columns[hashRightColIdx];
                const idxRoot = !isPkJoin && rightColName
                  ? this.getIndexRootPage(rightMaster.name, rightColName)
                  : null;

                if (isPkJoin || idxRoot !== null) {
                  const matchedRightRows: CellValue[][] = [];
                  let abortedIdx = false;

                  if (isPkJoin) {
                    for (const k of uniqueLeft.keys()) {
                      if (typeof k !== 'number' || k < 0 || !Number.isSafeInteger(k)) {
                        abortedIdx = true;
                        break;
                      }
                      const r = findRowByRowid(
                        this.rawBytes,
                        this.header,
                        rightMaster.rootpage,
                        k,
                        colCount,
                        rowidAliasIdx,
                        colMask,
                        maxNeededCol
                      );
                      if (r !== null) matchedRightRows.push(r);
                    }
                  } else if (idxRoot !== null) {
                    const rowidSet = new Set<number>();
                    for (const k of uniqueLeft.keys()) {
                      const ids = findRowidsByIndexKey(
                        this.rawBytes,
                        this.header,
                        idxRoot,
                        k,
                        10000
                      );
                      if (ids === null) {
                        abortedIdx = true;
                        break;
                      }
                      for (let idx = 0; idx < ids.length; idx++) {
                        rowidSet.add(ids[idx]);
                      }
                      if (rowidSet.size > 10000) {
                        abortedIdx = true;
                        break;
                      }
                    }
                    if (!abortedIdx) {
                      const sortedIds = Array.from(rowidSet).sort((a, b) => a - b);
                      for (let idx = 0; idx < sortedIds.length; idx++) {
                        const r = findRowByRowid(
                          this.rawBytes,
                          this.header,
                          rightMaster.rootpage,
                          sortedIds[idx],
                          colCount,
                          rowidAliasIdx,
                          colMask,
                          maxNeededCol
                        );
                        if (r !== null) matchedRightRows.push(r);
                      }
                    }
                  }

                  if (!abortedIdx) {
                    indexJoinedTuples = [];
                    for (let ri = 0; ri < matchedRightRows.length; ri++) {
                      const r = matchedRightRows[ri];
                      if (primaryFSet && !primaryFSet.has(r[primaryFCol])) continue;
                      if (extraFilters) {
                        let ok = true;
                        for (let f = 0; f < extraFilters.length; f++) {
                          if (!extraFilters[f].allowedKeys.has(r[extraFilters[f].colIdx])) {
                            ok = false;
                            break;
                          }
                        }
                        if (!ok) continue;
                      }
                      const k = r[hashRightColIdx];
                      if (k === null) continue;
                      if (multiLeft !== null) {
                        const matches = multiLeft.get(k);
                        if (matches !== undefined) {
                          for (let m = 0; m < matches.length; m++) {
                            const combined = matches[m].slice();
                            combined[rightSrcIdx] = r;
                            indexJoinedTuples.push(combined);
                          }
                          continue;
                        }
                      }
                      const lt = uniqueLeft.get(k);
                      if (lt !== undefined) {
                        const combined = lt.slice();
                        combined[rightSrcIdx] = r;
                        indexJoinedTuples.push(combined);
                      }
                    }
                  }
                }
              }

              if (indexJoinedTuples !== null) {
                tuples = indexJoinedTuples;
                continue;
              }

              let streamedTuples: RowTuple[];
              if (multiLeft === null) {
                streamedTuples = allocateFresh ? new Array<RowTuple>(estRight) : [];
                let writeIdx = 0;
                scanTableRowsDirect(
                  this.rawBytes,
                  this.header,
                  rightMaster.rootpage,
                  colCount,
                  rowidAliasIdx,
                  (rowBuf) => {
                    if (extraFilters) {
                      for (let f = 0; f < extraFilters.length; f++) {
                        if (!extraFilters[f].allowedKeys.has(rowBuf[extraFilters[f].colIdx])) return;
                      }
                    }
                    const k = rowBuf[hashRightColIdx];
                    if (k === null) return;
                    const lt = uniqueLeft.get(k);
                    if (lt === undefined) return;
                    const r = allocateFresh ? rowBuf : rowBuf.slice();
                    let combined: RowTuple;
                    if (totalSources === 2) {
                      combined = [lt[0], r];
                    } else if (totalSources === 3) {
                      combined = [lt[0], lt[1], lt[2]];
                      combined[rightSrcIdx] = r;
                    } else if (totalSources === 4) {
                      combined = [lt[0], lt[1], lt[2], lt[3]];
                      combined[rightSrcIdx] = r;
                    } else if (totalSources === 6) {
                      combined = [lt[0], lt[1], lt[2], lt[3], lt[4], lt[5]];
                      combined[rightSrcIdx] = r;
                    } else {
                      combined = lt.slice();
                      combined[rightSrcIdx] = r;
                    }
                    if (allocateFresh) streamedTuples[writeIdx++] = combined;
                    else streamedTuples.push(combined);
                  },
                  colMask,
                  maxNeededCol,
                  primaryFCol,
                  primaryFSet,
                  allocateFresh
                );
                if (allocateFresh) streamedTuples.length = writeIdx;
              } else {
                streamedTuples = [];
                const mLeft = multiLeft;
                scanTableRowsDirect(
                  this.rawBytes,
                  this.header,
                  rightMaster.rootpage,
                  colCount,
                  rowidAliasIdx,
                  (rowBuf) => {
                    if (extraFilters) {
                      for (let f = 0; f < extraFilters.length; f++) {
                        if (!extraFilters[f].allowedKeys.has(rowBuf[extraFilters[f].colIdx])) return;
                      }
                    }
                    const k = rowBuf[hashRightColIdx];
                    if (k === null) return;
                    const matches = mLeft.get(k);
                    if (matches !== undefined) {
                      const r = allocateFresh ? rowBuf : rowBuf.slice();
                      for (let m = 0; m < matches.length; m++) {
                        const combined = matches[m].slice();
                        combined[rightSrcIdx] = r;
                        streamedTuples.push(combined);
                      }
                    } else {
                      const lt = uniqueLeft.get(k);
                      if (lt !== undefined) {
                        const r = allocateFresh ? rowBuf : rowBuf.slice();
                        const combined = lt.slice();
                        combined[rightSrcIdx] = r;
                        streamedTuples.push(combined);
                      }
                    }
                  },
                  colMask,
                  maxNeededCol,
                  primaryFCol,
                  primaryFSet,
                  allocateFresh
                );
              }

              tuples = streamedTuples;
              if (tuples.length === 0) break;
              continue;
            }
          }
        }

        const rightLoaded = loadSourceRows(rightSrcIdx);
        const rightRows = rightLoaded.rows;
        const rightInlineFilters = rightLoaded.inlineFilters;
        const rFltLen = rightInlineFilters ? rightInlineFilters.length : 0;
        const rFlt0Col = rFltLen === 1 ? rightInlineFilters![0].colIdx : -1;
        const rFlt0Set = rFltLen === 1 ? rightInlineFilters![0].allowedKeys : null;

        let nextTuples: RowTuple[] = [];

        if ((join.type === 'INNER' || join.type === 'LEFT') && hashRightColIdx !== -1 && hashLeftSrcIdx !== -1) {
          if (join.type === 'INNER' && tuples.length <= rightRows.length) {
            // Smaller-side hash build with unique-key fast path (no 1-element bucket wrappers!)
            const uniqueLeft = new Map<CellValue, RowTuple>();
            let multiLeft: Map<CellValue, RowTuple[]> | null = null;
            for (let i = 0; i < tuples.length; i++) {
              const lt = tuples[i];
              const lrow = lt[hashLeftSrcIdx];
              const k = lrow !== null ? lrow[hashLeftColIdx] : null;
              if (k === null) continue;
              if (multiLeft !== null) {
                const bucket = multiLeft.get(k);
                if (bucket) bucket.push(lt);
                else {
                  const prev = uniqueLeft.get(k);
                  if (prev !== undefined) multiLeft.set(k, [prev, lt]);
                  else uniqueLeft.set(k, lt);
                }
              } else {
                const prev = uniqueLeft.get(k);
                if (prev !== undefined) {
                  multiLeft = new Map<CellValue, RowTuple[]>();
                  multiLeft.set(k, [prev, lt]);
                } else {
                  uniqueLeft.set(k, lt);
                }
              }
            }
            if (multiLeft === null) {
              nextTuples = new Array<RowTuple>(rightRows.length);
              let writeIdx = 0;
              for (let i = 0; i < rightRows.length; i++) {
                const r = rightRows[i];
                if (rFlt0Set !== null) {
                  if (!rFlt0Set.has(r[rFlt0Col])) continue;
                } else if (rFltLen > 1) {
                  let ok = true;
                  for (let f = 0; f < rFltLen; f++) {
                    if (!rightInlineFilters![f].allowedKeys.has(r[rightInlineFilters![f].colIdx])) {
                      ok = false;
                      break;
                    }
                  }
                  if (!ok) continue;
                }
                const k = r[hashRightColIdx];
                if (k === null) continue;
                const lt = uniqueLeft.get(k);
                if (lt !== undefined) {
                  let combined: RowTuple;
                  if (totalSources === 2) {
                    combined = [lt[0], r];
                  } else if (totalSources === 3) {
                    combined = [lt[0], lt[1], lt[2]];
                    combined[rightSrcIdx] = r;
                  } else if (totalSources === 4) {
                    combined = [lt[0], lt[1], lt[2], lt[3]];
                    combined[rightSrcIdx] = r;
                  } else if (totalSources === 6) {
                    combined = [lt[0], lt[1], lt[2], lt[3], lt[4], lt[5]];
                    combined[rightSrcIdx] = r;
                  } else {
                    combined = lt.slice();
                    combined[rightSrcIdx] = r;
                  }
                  nextTuples[writeIdx++] = combined;
                }
              }
              nextTuples.length = writeIdx;
            } else {
              for (let i = 0; i < rightRows.length; i++) {
                const r = rightRows[i];
                if (rFlt0Set !== null) {
                  if (!rFlt0Set.has(r[rFlt0Col])) continue;
                } else if (rFltLen > 1) {
                  let ok = true;
                  for (let f = 0; f < rFltLen; f++) {
                    if (!rightInlineFilters![f].allowedKeys.has(r[rightInlineFilters![f].colIdx])) {
                      ok = false;
                      break;
                    }
                  }
                  if (!ok) continue;
                }
                const k = r[hashRightColIdx];
                if (k === null) continue;
                const matches = multiLeft.get(k);
                if (matches !== undefined) {
                  for (let m = 0; m < matches.length; m++) {
                    const combined = matches[m].slice();
                    combined[rightSrcIdx] = r;
                    nextTuples.push(combined);
                  }
                } else {
                  const lt = uniqueLeft.get(k);
                  if (lt !== undefined) {
                    const combined = lt.slice();
                    combined[rightSrcIdx] = r;
                    nextTuples.push(combined);
                  }
                }
              }
            }
          } else {
            // Build hash map on rightRows with unique-key fast path + in-place fixed-slot write!
            const uniqueRight = new Map<CellValue, CellValue[]>();
            let multiRight: Map<CellValue, CellValue[][]> | null = null;
            for (let i = 0; i < rightRows.length; i++) {
              const r = rightRows[i];
              if (rFlt0Set !== null) {
                if (!rFlt0Set.has(r[rFlt0Col])) continue;
              } else if (rFltLen > 1) {
                let ok = true;
                for (let f = 0; f < rFltLen; f++) {
                  if (!rightInlineFilters![f].allowedKeys.has(r[rightInlineFilters![f].colIdx])) {
                    ok = false;
                    break;
                  }
                }
                if (!ok) continue;
              }
              const k = r[hashRightColIdx];
              if (k === null) continue;
              if (multiRight !== null) {
                const bucket = multiRight.get(k);
                if (bucket) bucket.push(r);
                else {
                  const prev = uniqueRight.get(k);
                  if (prev !== undefined) multiRight.set(k, [prev, r]);
                  else uniqueRight.set(k, r);
                }
              } else {
                const prev = uniqueRight.get(k);
                if (prev !== undefined) {
                  multiRight = new Map<CellValue, CellValue[][]>();
                  multiRight.set(k, [prev, r]);
                } else {
                  uniqueRight.set(k, r);
                }
              }
            }
            if (multiRight === null) {
              // 100% unique right keys (FK -> PK): mutate lt[rightSrcIdx] in-place with zero array resizing!
              let writeIdx = 0;
              for (let i = 0; i < tuples.length; i++) {
                const lt = tuples[i];
                const lrow = lt[hashLeftSrcIdx];
                const lk = lrow !== null ? lrow[hashLeftColIdx] : null;
                const match = lk !== null ? uniqueRight.get(lk) : undefined;
                if (match !== undefined) {
                  lt[rightSrcIdx] = match;
                  tuples[writeIdx++] = lt;
                } else if (join.type === 'LEFT') {
                  lt[rightSrcIdx] = null;
                  tuples[writeIdx++] = lt;
                }
              }
              tuples.length = writeIdx;
              nextTuples = tuples;
            } else {
              for (let i = 0; i < tuples.length; i++) {
                const lt = tuples[i];
                const lrow = lt[hashLeftSrcIdx];
                const lk = lrow !== null ? lrow[hashLeftColIdx] : null;
                if (lk !== null) {
                  const matches = multiRight.get(lk);
                  if (matches !== undefined) {
                    for (let m = 0; m < matches.length; m++) {
                      const combined = lt.slice();
                      combined[rightSrcIdx] = matches[m];
                      nextTuples.push(combined);
                    }
                    continue;
                  }
                  const single = uniqueRight.get(lk);
                  if (single !== undefined) {
                    lt[rightSrcIdx] = single;
                    nextTuples.push(lt);
                    continue;
                  }
                }
                if (join.type === 'LEFT') {
                  lt[rightSrcIdx] = null;
                  nextTuples.push(lt);
                }
              }
            }
          }
        } else if (join.type === 'RIGHT' || join.type === 'FULL') {
          const effectiveOn = joinOnExprs[j];
          const onFn = effectiveOn ? compileTupleExpr(effectiveOn, sources, undefined, undefined, execSubquery, outerScope) : null;
          const filteredRightRows: CellValue[][] = [];
          for (let rIdx = 0; rIdx < rightRows.length; rIdx++) {
            const r = rightRows[rIdx];
            if (rFlt0Set !== null) {
              if (!rFlt0Set.has(r[rFlt0Col])) continue;
            } else if (rFltLen > 1) {
              let ok = true;
              for (let f = 0; f < rFltLen; f++) {
                if (!rightInlineFilters![f].allowedKeys.has(r[rightInlineFilters![f].colIdx])) {
                  ok = false;
                  break;
                }
              }
              if (!ok) continue;
            }
            filteredRightRows.push(r);
          }
          const matchedRight = new Uint8Array(filteredRightRows.length);
          for (let i = 0; i < tuples.length; i++) {
            const lt = tuples[i];
            let matchedAny = false;
            for (let rIdx = 0; rIdx < filteredRightRows.length; rIdx++) {
              const candidate = lt.slice();
              candidate[rightSrcIdx] = filteredRightRows[rIdx];
              if (!onFn || isTruthy(onFn(candidate))) {
                matchedAny = true;
                matchedRight[rIdx] = 1;
                nextTuples.push(candidate);
              }
            }
            if (!matchedAny && join.type === 'FULL') {
              const combined = lt.slice();
              combined[rightSrcIdx] = null;
              nextTuples.push(combined);
            }
          }
          for (let rIdx = 0; rIdx < filteredRightRows.length; rIdx++) {
            if (matchedRight[rIdx] === 0) {
              const combined = new Array<CellValue[] | null>(totalSources).fill(null);
              combined[rightSrcIdx] = filteredRightRows[rIdx];
              nextTuples.push(combined);
            }
          }
        } else {
          // Non-equijoin fallback using compiled ON predicate
          const effectiveOn = joinOnExprs[j];
          const onFn = effectiveOn ? compileTupleExpr(effectiveOn, sources, undefined, undefined, execSubquery, outerScope) : null;
          for (let i = 0; i < tuples.length; i++) {
            const lt = tuples[i];
            let matchedAny = false;
            for (let rIdx = 0; rIdx < rightRows.length; rIdx++) {
              const r = rightRows[rIdx];
              if (rFlt0Set !== null) {
                if (!rFlt0Set.has(r[rFlt0Col])) continue;
              } else if (rFltLen > 1) {
                let ok = true;
                for (let f = 0; f < rFltLen; f++) {
                  if (!rightInlineFilters![f].allowedKeys.has(r[rightInlineFilters![f].colIdx])) {
                    ok = false;
                    break;
                  }
                }
                if (!ok) continue;
              }
              const candidate = lt.slice();
              candidate[rightSrcIdx] = r;
              if (!onFn || isTruthy(onFn(candidate))) {
                matchedAny = true;
                nextTuples.push(candidate);
              }
            }
            if (!matchedAny && join.type === 'LEFT') {
              const combined = lt.slice();
              combined[rightSrcIdx] = null;
              nextTuples.push(combined);
            }
          }
        }

        tuples = nextTuples;
        if (tuples.length === 0 && (join.type === 'INNER' || join.type === 'CROSS')) break;
      }

      // Evaluate any residual multi-table / OR WHERE predicates
      if (residualWhere.length > 0 && tuples.length > 0) {
        const predFns = residualWhere.map((e) => compileTupleExpr(e, sources, undefined, undefined, execSubquery, outerScope));
        const filtered: RowTuple[] = [];
        for (let i = 0; i < tuples.length; i++) {
          const t = tuples[i];
          let pass = true;
          for (let p = 0; p < predFns.length; p++) {
            if (!isTruthy(predFns[p](t))) {
              pass = false;
              break;
            }
          }
          if (pass) filtered.push(t);
        }
        tuples = filtered;
      }
    }

    return { sources, expandedItems, needsAggregation, tuples };
  }

  private executeSelectCore(
    stmt: SelectStatement,
    start: number,
    skipOrderAndLimit: boolean,
    externalKeyFilters?: Map<
      number,
      { colIdx: number; colName: string; allowedKeys: Set<CellValue> }[]
    >,
    outerScope?: RowScope
  ): QueryResult {
    const execSubqueryTop: SubqueryExecutor = (q, nextOuterScope) =>
      this.executeSelect(q, start, nextOuterScope ?? outerScope);

    // Handle standalone VALUES (...), (...)
    if (stmt.valuesRows) {
      const numCols = stmt.valuesRows[0]?.length ?? 0;
      const columns = Array.from({ length: numCols }, (_, i) => `column${i + 1}`);
      let rows = stmt.valuesRows.map((rowExprs) =>
        rowExprs.map((e) => evalExpr(e, outerScope ?? {}, undefined, execSubqueryTop))
      );
      if (!skipOrderAndLimit && stmt.orderBy.length > 0) {
        const colMap = new Map<string, number>();
        columns.forEach((c, i) => colMap.set(c.toLowerCase(), i));
        const ordSpecs = stmt.orderBy.map((ord) => {
          let colIdx = -1;
          if (ord.expr.kind === 'column') colIdx = colMap.get(ord.expr.name.toLowerCase()) ?? -1;
          else if (ord.expr.kind === 'literal' && typeof ord.expr.value === 'number') colIdx = Math.floor(ord.expr.value) - 1;
          return { colIdx, direction: ord.direction, collation: ord.collation ?? (ord.nocase ? 'NOCASE' : 'BINARY') as CollationName };
        });
        rows.sort((a, b) => {
          for (const spec of ordSpecs) {
            if (spec.colIdx < 0 || spec.colIdx >= columns.length) continue;
            const cmp = compareValues(a[spec.colIdx], b[spec.colIdx], spec.collation);
            if (cmp !== 0) return spec.direction === 'DESC' ? -cmp : cmp;
          }
          return 0;
        });
      }
      if (!skipOrderAndLimit) {
        const offset = stmt.offset ?? 0;
        if (stmt.limit !== undefined) rows = rows.slice(offset, offset + stmt.limit);
        else if (offset > 0) rows = rows.slice(offset);
      }
      return { columns, values: rows, executionTimeMs: performance.now() - start };
    }

    const fromIsPhysical =
      Boolean(stmt.from) &&
      !stmt.from!.subquery &&
      !this.getActiveCte(stmt.from!.name);
    const hasWinInStmt =
      stmt.items.some((it) => hasWindowFunc(it.expr)) ||
      stmt.orderBy.some((o) => hasWindowFunc(o.expr));

    // Fast path for SELECT * FROM <table_or_view> LIMIT N [OFFSET M]
    if (
      !skipOrderAndLimit &&
      !externalKeyFilters &&
      fromIsPhysical &&
      !hasWinInStmt &&
      stmt.from &&
      stmt.joins.length === 0 &&
      !stmt.where &&
      stmt.groupBy.length === 0 &&
      stmt.orderBy.length === 0 &&
      !stmt.distinct &&
      stmt.limit !== undefined &&
      stmt.items.length === 1 &&
      stmt.items[0].expr.kind === 'star'
    ) {
      const fast = this.readTablePageFast(stmt.from.name, stmt.offset ?? 0, stmt.limit, false);
      if (fast) {
        return {
          columns: fast.columns,
          values: fast.rows,
          executionTimeMs: performance.now() - start,
        };
      }
    }

    // Fast path for SELECT * / <cols> FROM <table_or_view> [WHERE ...] ORDER BY <col> [ASC|DESC] LIMIT N [OFFSET M]
    if (
      !skipOrderAndLimit &&
      !externalKeyFilters &&
      fromIsPhysical &&
      !hasWinInStmt &&
      stmt.from &&
      stmt.joins.length === 0 &&
      stmt.groupBy.length === 0 &&
      !stmt.distinct &&
      stmt.limit !== undefined &&
      stmt.orderBy.length === 1 &&
      !stmt.orderBy[0].nocase &&
      !stmt.orderBy[0].collation &&
      stmt.orderBy[0].expr.kind === 'column' &&
      !this.getTableColumns(stmt.from.name).some(
        (c) => c.name.toLowerCase() === (stmt.orderBy[0].expr as Extract<Expr, { kind: 'column' }>).name.toLowerCase() && c.collation && c.collation !== 'BINARY'
      )
    ) {
      const offset = stmt.offset ?? 0;
      const limit = stmt.limit;
      if (offset >= 0 && limit >= 0 && offset + limit <= 2000) {
        const isStar = stmt.items.length === 1 && stmt.items[0].expr.kind === 'star';
        const allPlainCols =
          !isStar &&
          stmt.items.length > 0 &&
          stmt.items.every((it) => it.expr.kind === 'column');
        if (isStar || allPlainCols) {
          const orderColName = stmt.orderBy[0].expr.name;
          let fastSort: { columns: string[]; rows: CellValue[][] } | null = null;
          if (!stmt.where) {
            fastSort = this.sortTablePageFast(
              stmt.from.name,
              orderColName,
              stmt.orderBy[0].direction,
              offset,
              limit,
              undefined,
              true
            );
          } else {
            const tblKey = stmt.from.name.toLowerCase();
            if (!this.tableCache.has(tblKey)) {
              const master = this.masterRows.find(
                (r) => r.type === 'table' && r.name.toLowerCase() === tblKey
              );
              if (master && master.rootpage > 0) {
                const colInfos = this.getTableColumns(master.name);
                const colNames = colInfos.map((c) => c.name);
                const sortColIdx = colNames.findIndex(
                  (c) => c.toLowerCase() === orderColName.toLowerCase()
                );
                if (colInfos.length > 0 && sortColIdx >= 0) {
                  const colMap = new Map<string, number>();
                  colNames.forEach((c, idx) => colMap.set(c.toLowerCase(), idx));
                  const singleSrc: CompiledSource[] = [
                    {
                      tableName: master.name,
                      alias: (stmt.from.alias ?? master.name).toLowerCase(),
                      columns: colNames,
                      colMap,
                    },
                  ];
                  const whereFn = compileTupleExpr(
                    stmt.where,
                    singleSrc,
                    undefined,
                    undefined,
                    (q, nextOuterScope) => this.executeSelect(q, start, nextOuterScope ?? outerScope),
                    outerScope
                  );
                  const neededCols = new Set<number>([sortColIdx]);
                  const collectWhereCols = (e: Expr) => {
                    switch (e.kind) {
                      case 'column': {
                        const ref = resolveColumnRef(e.table, e.name, singleSrc);
                        if (ref && ref.kind === 'source') neededCols.add(ref.colIdx);
                        break;
                      }
                      case 'unary':
                      case 'isNull':
                      case 'cast':
                        collectWhereCols(e.expr);
                        break;
                      case 'inSubquery':
                        collectWhereCols(e.expr);
                        collectSubqueryCols(e.query, singleSrc, (c) => neededCols.add(c.colIdx));
                        break;
                      case 'subquery':
                      case 'exists':
                        collectSubqueryCols(e.query, singleSrc, (c) => neededCols.add(c.colIdx));
                        break;
                      case 'binary':
                        collectWhereCols(e.left);
                        collectWhereCols(e.right);
                        if (e.escape) collectWhereCols(e.escape);
                        break;
                      case 'between':
                        collectWhereCols(e.expr);
                        collectWhereCols(e.low);
                        collectWhereCols(e.high);
                        break;
                      case 'inList':
                        collectWhereCols(e.expr);
                        e.list.forEach(collectWhereCols);
                        break;
                      case 'rowValue':
                        e.items.forEach(collectWhereCols);
                        break;
                      case 'collate':
                        collectWhereCols(e.expr);
                        break;
                      case 'func':
                        e.args.forEach(collectWhereCols);
                        break;
                      case 'case':
                        if (e.baseExpr) collectWhereCols(e.baseExpr);
                        e.whens.forEach((w) => {
                          collectWhereCols(w.cond);
                          collectWhereCols(w.then);
                        });
                        if (e.elseExpr) collectWhereCols(e.elseExpr);
                        break;
                    }
                  };
                  collectWhereCols(stmt.where);

                  let filterColMask: Uint8Array | undefined;
                  let filterMaxCol: number | undefined;
                  if (neededCols.size < colInfos.length) {
                    filterColMask = new Uint8Array(colInfos.length);
                    filterMaxCol = -1;
                    for (const c of neededCols) {
                      if (c >= 0 && c < colInfos.length) {
                        filterColMask[c] = 1;
                        if (c > filterMaxCol) filterMaxCol = c;
                      }
                    }
                  }

                  const tmpTuple: RowTuple = [null];
                  const rowidAliasIdx = getRowidAliasIndex(colInfos);
                  const { rows } = sortTableRowsPageDirect(
                    this.rawBytes,
                    this.header,
                    master.rootpage,
                    colInfos.length,
                    rowidAliasIdx,
                    sortColIdx,
                    stmt.orderBy[0].direction === 'DESC',
                    offset,
                    limit,
                    undefined,
                    (row) => {
                      tmpTuple[0] = row;
                      return isTruthy(whereFn(tmpTuple));
                    },
                    filterColMask,
                    filterMaxCol
                  );
                  fastSort = { columns: colNames, rows };
                }
              }
            }
          }
          if (fastSort) {
            if (isStar) {
              return {
                columns: fastSort.columns,
                values: fastSort.rows,
                executionTimeMs: performance.now() - start,
              };
            }
            const colIndexMap = new Map<string, number>();
            fastSort.columns.forEach((c, idx) => colIndexMap.set(c.toLowerCase(), idx));
            const projIndices: number[] = [];
            const projLabels: string[] = [];
            let allResolved = true;
            for (let i = 0; i < stmt.items.length; i++) {
              const it = stmt.items[i];
              const colExpr = it.expr as Extract<Expr, { kind: 'column' }>;
              const cIdx = colIndexMap.get(colExpr.name.toLowerCase());
              if (cIdx === undefined) {
                allResolved = false;
                break;
              }
              projIndices.push(cIdx);
              projLabels.push(it.alias ?? fastSort.columns[cIdx]);
            }
            if (allResolved) {
              const projRows = fastSort.rows.map((r) => projIndices.map((ci) => r[ci]));
              return {
                columns: projLabels,
                values: projRows,
                executionTimeMs: performance.now() - start,
              };
            }
          }
        }
      }
    }

    // Fast path for SELECT COUNT(*), MIN(indexed_col), MAX(indexed_col) FROM <table> (O(log N) B-Tree)
    if (
      !externalKeyFilters &&
      stmt.from &&
      stmt.joins.length === 0 &&
      !stmt.where &&
      stmt.groupBy.length === 0 &&
      !stmt.having &&
      stmt.items.length >= 1
    ) {
      const key = stmt.from.name.toLowerCase();
      const master = this.masterRows.find(
        (r) => r.type === 'table' && r.name.toLowerCase() === key
      );
      if (master && master.rootpage > 0) {
        const colInfos = this.getTableColumns(master.name);
        const rowidAliasIdx = getRowidAliasIndex(colInfos);
        const fastVals: CellValue[] = [];
        const fastCols: string[] = [];
        let allFast = true;

        for (let i = 0; i < stmt.items.length; i++) {
          const item = stmt.items[i];
          const expr = item.expr;
          if (expr.kind !== 'func' || expr.distinct) {
            allFast = false;
            break;
          }
          if (
            expr.name === 'COUNT' &&
            (expr.args.length === 0 ||
              expr.args[0].kind === 'star' ||
              (expr.args[0].kind === 'literal' && expr.args[0].value !== null))
          ) {
            fastVals.push(this.getCachedRowCount(master.name, master.rootpage));
            fastCols.push(item.alias ?? defaultColumnLabel(expr, i));
          } else if (
            (expr.name === 'MIN' || expr.name === 'MAX') &&
            expr.args.length === 1 &&
            expr.args[0].kind === 'column' &&
            !this.tableCache.has(key)
          ) {
            const colName = expr.args[0].name;
            const colInfo = colInfos.find((c) => c.name.toLowerCase() === colName.toLowerCase());
            if (!colInfo) {
              allFast = false;
              break;
            }
            const isMax = expr.name === 'MAX';
            let extremeVal: CellValue | undefined;
            if (colInfo.cid === rowidAliasIdx) {
              extremeVal = findTableRowidExtreme(
                this.rawBytes,
                this.header,
                master.rootpage,
                isMax
              );
            } else {
              const idxRoot = this.getIndexRootPage(master.name, colInfo.name);
              if (idxRoot !== null) {
                extremeVal = findIndexKeyExtreme(this.rawBytes, this.header, idxRoot, isMax);
              }
            }
            if (extremeVal === undefined) {
              allFast = false;
              break;
            }
            fastVals.push(extremeVal);
            fastCols.push(item.alias ?? defaultColumnLabel(expr, i));
          } else {
            allFast = false;
            break;
          }
        }

        if (allFast) {
          const offset = skipOrderAndLimit ? 0 : (stmt.offset ?? 0);
          const limit = skipOrderAndLimit ? undefined : stmt.limit;
          const empty = offset >= 1 || (limit !== undefined && limit <= 0);
          return {
            columns: fastCols,
            values: empty ? [] : [fastVals],
            executionTimeMs: performance.now() - start,
          };
        }
      }
    }

    const execSubquery: SubqueryExecutor = (q, nextOuterScope) =>
      this.executeSelect(q, start, nextOuterScope ?? outerScope);
    const { sources, expandedItems, needsAggregation, tuples, singleTableRows, streamSingleTable } = this.prepareSelectTuples(
      stmt,
      execSubquery,
      externalKeyFilters,
      undefined,
      outerScope
    );

    const outputAliases = new Map<string, number>();
    expandedItems.forEach((item, i) => {
      outputAliases.set(item.label.toLowerCase(), i);
    });

    const winNodes: WinExprNode[] = [];
    for (const item of expandedItems) collectWinNodes(item.expr, winNodes);
    for (const ord of stmt.orderBy) collectWinNodes(ord.expr, winNodes);
    const hasWindows = winNodes.length > 0;
    const winSlotMap = hasWindows ? new Map<WinExprNode, number>() : undefined;
    if (winSlotMap) {
      winNodes.forEach((node, idx) => winSlotMap.set(node, idx));
    }

    interface ProjectedEntry {
      values: CellValue[];
      tuple: RowTuple;
      aggVals?: CellValue[];
      winVals?: CellValue[];
    }

    let projected: ProjectedEntry[] = [];

    if (needsAggregation) {
      // Collect all aggregate nodes across SELECT items, HAVING, and ORDER BY
      const aggNodes: AggExprNode[] = [];
      for (const item of expandedItems) collectAggNodes(item.expr, aggNodes);
      if (stmt.having) collectAggNodes(stmt.having, aggNodes);
      for (const ord of stmt.orderBy) collectAggNodes(ord.expr, aggNodes);

      const aggSlotMap = new Map<AggExprNode, number>();
      aggNodes.forEach((node, idx) => aggSlotMap.set(node, idx));

      const aggArgFns = aggNodes.map((node) =>
        node.args.length === 0 || node.args[0].kind === 'star'
          ? null
          : compileTupleExpr(node.args[0], sources, undefined, undefined, execSubquery, outerScope)
      );
      const aggSepFns = aggNodes.map((node) =>
        node.name === 'GROUP_CONCAT' && node.args.length >= 2
          ? compileTupleExpr(node.args[1], sources, undefined, undefined, execSubquery, outerScope)
          : null
      );
      const aggFilterFns = aggNodes.map((node) =>
        node.filter
          ? compileTupleExpr(node.filter, sources, undefined, undefined, execSubquery, outerScope)
          : null
      );

      interface AggState {
        count: number;
        sum: number;
        hasVal: boolean;
        min: CellValue;
        max: CellValue;
        distinctSet?: Set<string>;
        parts?: string[];
        sep?: string;
      }

      const createAggStates = (): AggState[] =>
        aggNodes.map((node) => ({
          count: 0,
          sum: 0,
          hasVal: false,
          min: null,
          max: null,
          distinctSet: node.distinct ? new Set<string>() : undefined,
          parts: node.name === 'GROUP_CONCAT' ? [] : undefined,
        }));

      const updateAggStates = (states: AggState[], tuple: RowTuple) => {
        for (let a = 0; a < aggNodes.length; a++) {
          const fltFn = aggFilterFns[a];
          if (fltFn && !isTruthy(fltFn(tuple))) continue;
          const node = aggNodes[a];
          const st = states[a];
          const argFn = aggArgFns[a];
          if (node.name === 'COUNT' && argFn === null) {
            st.count++;
            continue;
          }
          const v = argFn ? argFn(tuple) : null;
          if (v === null) continue;
          if (st.distinctSet) {
            const key = String(v);
            if (st.distinctSet.has(key)) continue;
            st.distinctSet.add(key);
          }
          st.count++;
          if (node.name === 'SUM' || node.name === 'AVG' || node.name === 'TOTAL') {
            st.sum += Number(v);
            st.hasVal = true;
          } else if (node.name === 'MIN') {
            if (!st.hasVal || compareValues(v, st.min) < 0) {
              st.min = v;
              st.hasVal = true;
            }
          } else if (node.name === 'MAX') {
            if (!st.hasVal || compareValues(v, st.max) > 0) {
              st.max = v;
              st.hasVal = true;
            }
          } else if (node.name === 'GROUP_CONCAT') {
            const sepVal = aggSepFns[a] ? aggSepFns[a]!(tuple) : ',';
            if (sepVal !== null) {
              st.sep = String(sepVal);
              st.parts!.push(String(v));
              st.hasVal = true;
            }
          }
        }
      };

      const finalizeAggStates = (states: AggState[]): CellValue[] =>
        aggNodes.map((node, a) => {
          const st = states[a];
          if (node.name === 'COUNT') return st.count;
          if (node.name === 'TOTAL') return st.hasVal ? st.sum : 0;
          if (node.name === 'GROUP_CONCAT') {
            return st.parts && st.parts.length > 0 ? st.parts.join(st.sep ?? ',') : null;
          }
          if (!st.hasVal) return null;
          if (node.name === 'SUM') return st.sum;
          if (node.name === 'AVG') return st.sum / st.count;
          if (node.name === 'MIN') return st.min;
          if (node.name === 'MAX') return st.max;
          return null;
        });

      interface GroupBucket {
        repTuple: RowTuple;
        states: AggState[];
      }

      // Fast specialized single-SUM updater (avoids inner loop, string compares, and distinctSet checks)
      const isFastSingleSum =
        aggNodes.length === 1 && aggNodes[0].name === 'SUM' && !aggNodes[0].distinct;
      const fastSumArgFn = isFastSingleSum ? aggArgFns[0] : null;
      let fastSumSrcIdx = -1;
      let fastSumColIdx = -1;
      let fastSumRowFn: RowNumFn | null = null;
      if (isFastSingleSum && aggNodes[0].args[0]) {
        const arg0 = aggNodes[0].args[0];
        if (arg0.kind === 'column') {
          const ref = resolveColumnRef(arg0.table, arg0.name, sources);
          if (ref && ref.kind === 'source') {
            fastSumSrcIdx = ref.srcIdx;
            fastSumColIdx = ref.colIdx;
          }
        } else {
          const singleArith = tryCompileSingleSourceRowArith(arg0, sources);
          if (singleArith) {
            fastSumSrcIdx = singleArith.srcIdx;
            fastSumRowFn = singleArith.rowFn;
          }
        }
      }

      const havingFn = stmt.having
        ? compileTupleExpr(stmt.having, sources, outputAliases, aggSlotMap, execSubquery, outerScope)
        : null;
      const itemFns = expandedItems.map((item) =>
        compileTupleExpr(item.expr, sources, undefined, aggSlotMap, execSubquery, outerScope, winSlotMap)
      );

      // Ultra-fast flat parallel-array GROUP BY (1 key, non-DISTINCT aggregates):
      // zero GroupBucket/AggState object allocations!
      const allNonDistinctAggs =
        aggNodes.length >= 1 &&
        aggNodes.every((n) => !n.distinct && !n.filter && n.name !== 'TOTAL' && n.name !== 'GROUP_CONCAT');
      if (allNonDistinctAggs && stmt.groupBy.length === 1) {
        const gExpr = stmt.groupBy[0];
        const gCollation = getExprCollation(gExpr, sources);
        let gSrcIdx = -1;
        let gColIdx = -1;
        if (gExpr.kind === 'column') {
          const ref = resolveColumnRef(gExpr.table, gExpr.name, sources);
          if (ref && ref.kind === 'source') {
            gSrcIdx = ref.srcIdx;
            gColIdx = ref.colIdx;
          }
        }
        const gFn = gSrcIdx >= 0 ? null : compileTupleExpr(gExpr, sources, undefined, undefined, execSubquery, outerScope);

        const numAggs = aggNodes.length;
        const aggKinds = new Int8Array(numAggs); // 0=COUNT*, 1=COUNT(expr), 2=SUM, 3=AVG, 4=MIN, 5=MAX
        const argSrcIdxs = new Int16Array(numAggs).fill(-1);
        const argColIdxs = new Int16Array(numAggs).fill(-1);
        const argRowFns: (RowNumFn | null)[] = new Array(numAggs).fill(null);

        for (let a = 0; a < numAggs; a++) {
          const node = aggNodes[a];
          if (node.name === 'COUNT') {
            if (node.args.length === 0 || node.args[0].kind === 'star') {
              aggKinds[a] = 0;
            } else {
              aggKinds[a] = 1;
            }
          } else if (node.name === 'SUM') {
            aggKinds[a] = 2;
          } else if (node.name === 'AVG') {
            aggKinds[a] = 3;
          } else if (node.name === 'MIN') {
            aggKinds[a] = 4;
          } else if (node.name === 'MAX') {
            aggKinds[a] = 5;
          }

          if (aggKinds[a] !== 0 && node.args[0]) {
            const arg0 = node.args[0];
            if (arg0.kind === 'column') {
              const ref = resolveColumnRef(arg0.table, arg0.name, sources);
              if (ref && ref.kind === 'source') {
                argSrcIdxs[a] = ref.srcIdx;
                argColIdxs[a] = ref.colIdx;
              }
            } else {
              const singleArith = tryCompileSingleSourceRowArith(arg0, sources);
              if (singleArith) {
                argSrcIdxs[a] = singleArith.srcIdx;
                argRowFns[a] = singleArith.rowFn;
              }
            }
          }
        }

        const groupMap = new Map<CellValue, number>();
        const groupRepTuples: RowTuple[] = [];
        const aggCounts: number[][] = Array.from({ length: numAggs }, () => []);
        const aggSums: number[][] = Array.from({ length: numAggs }, () => []);
        const aggHasVal: number[][] = Array.from({ length: numAggs }, () => []);
        const aggMins: CellValue[][] = Array.from({ length: numAggs }, () => []);
        const aggMaxs: CellValue[][] = Array.from({ length: numAggs }, () => []);

        let hasLast = false;
        let lastKey: CellValue = null;
        let lastGroupIdx = -1;

        const allocGroupSlot = (rep: RowTuple, key: CellValue): number => {
          const idx = groupRepTuples.length;
          groupMap.set(key, idx);
          groupRepTuples.push(rep);
          for (let a = 0; a < numAggs; a++) {
            aggCounts[a].push(0);
            aggSums[a].push(0);
            aggHasVal[a].push(0);
            aggMins[a].push(null);
            aggMaxs[a].push(null);
          }
          return idx;
        };

        if (isFastSingleSum && streamSingleTable !== undefined) {
          const tmpTuple: RowTuple = [null];
          const sums0 = aggSums[0];
          const has0 = aggHasVal[0];
          streamSingleTable((row) => {
            const rawK = gSrcIdx === 0 ? row[gColIdx] : ((tmpTuple[0] = row), gFn!(tmpTuple));
            const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
            let gIdx: number;
            if (hasLast && k === lastKey) {
              gIdx = lastGroupIdx;
            } else {
              const existing = groupMap.get(k);
              gIdx = existing !== undefined ? existing : allocGroupSlot([row.slice()], k);
              hasLast = true;
              lastKey = k;
              lastGroupIdx = gIdx;
            }
            let v: CellValue;
            if (fastSumRowFn !== null) v = fastSumRowFn(row);
            else if (fastSumColIdx >= 0) v = row[fastSumColIdx];
            else { tmpTuple[0] = row; v = fastSumArgFn ? fastSumArgFn(tmpTuple) : null; }
            if (v !== null) {
              sums0[gIdx] += Number(v);
              has0[gIdx] = 1;
            }
          });
        } else if (streamSingleTable !== undefined) {
          const tmpTuple: RowTuple = [null];
          streamSingleTable((row) => {
            const rawK = gSrcIdx === 0 ? row[gColIdx] : ((tmpTuple[0] = row), gFn!(tmpTuple));
            const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
            let gIdx: number;
            if (hasLast && k === lastKey) {
              gIdx = lastGroupIdx;
            } else {
              const existing = groupMap.get(k);
              gIdx = existing !== undefined ? existing : allocGroupSlot([row.slice()], k);
              hasLast = true;
              lastKey = k;
              lastGroupIdx = gIdx;
            }
            tmpTuple[0] = row;
            for (let a = 0; a < numAggs; a++) {
              const kind = aggKinds[a];
              if (kind === 0) {
                aggCounts[a][gIdx]++;
                continue;
              }
              const rFn = argRowFns[a];
              const cIdx = argColIdxs[a];
              const v = rFn !== null ? rFn(row) : cIdx >= 0 ? row[cIdx] : aggArgFns[a]!(tmpTuple);
              if (v === null) continue;
              aggCounts[a][gIdx]++;
              if (kind === 2 || kind === 3) {
                aggSums[a][gIdx] += Number(v);
                aggHasVal[a][gIdx] = 1;
              } else if (kind === 4) {
                if (!aggHasVal[a][gIdx] || compareValues(v, aggMins[a][gIdx]) < 0) {
                  aggMins[a][gIdx] = v;
                  aggHasVal[a][gIdx] = 1;
                }
              } else if (kind === 5) {
                if (!aggHasVal[a][gIdx] || compareValues(v, aggMaxs[a][gIdx]) > 0) {
                  aggMaxs[a][gIdx] = v;
                  aggHasVal[a][gIdx] = 1;
                }
              }
            }
          });
        } else if (singleTableRows !== undefined) {
          const tmpTuple: RowTuple = [null];
          const nRows = singleTableRows.length;
          for (let i = 0; i < nRows; i++) {
            const row = singleTableRows[i];
            const rawK = gSrcIdx === 0 ? row[gColIdx] : (tmpTuple[0] = row, gFn!(tmpTuple));
            const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
            let gIdx: number;
            if (hasLast && k === lastKey) {
              gIdx = lastGroupIdx;
            } else {
              const existing = groupMap.get(k);
              gIdx = existing !== undefined ? existing : allocGroupSlot([row], k);
              hasLast = true;
              lastKey = k;
              lastGroupIdx = gIdx;
            }
            tmpTuple[0] = row;
            for (let a = 0; a < numAggs; a++) {
              const kind = aggKinds[a];
              if (kind === 0) {
                aggCounts[a][gIdx]++;
                continue;
              }
              const rFn = argRowFns[a];
              const cIdx = argColIdxs[a];
              const v = rFn !== null ? rFn(row) : cIdx >= 0 ? row[cIdx] : aggArgFns[a]!(tmpTuple);
              if (v === null) continue;
              aggCounts[a][gIdx]++;
              if (kind === 2 || kind === 3) {
                aggSums[a][gIdx] += Number(v);
                aggHasVal[a][gIdx] = 1;
              } else if (kind === 4) {
                if (!aggHasVal[a][gIdx] || compareValues(v, aggMins[a][gIdx]) < 0) {
                  aggMins[a][gIdx] = v;
                  aggHasVal[a][gIdx] = 1;
                }
              } else if (kind === 5) {
                if (!aggHasVal[a][gIdx] || compareValues(v, aggMaxs[a][gIdx]) > 0) {
                  aggMaxs[a][gIdx] = v;
                  aggHasVal[a][gIdx] = 1;
                }
              }
            }
          }
        } else {
          const nTuples = tuples.length;
          for (let i = 0; i < nTuples; i++) {
            const t = tuples[i];
            const rawK =
              gSrcIdx >= 0
                ? t[gSrcIdx] !== null
                  ? t[gSrcIdx]![gColIdx]
                  : null
                : gFn!(t);
            const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
            let gIdx: number;
            if (hasLast && k === lastKey) {
              gIdx = lastGroupIdx;
            } else {
              const existing = groupMap.get(k);
              gIdx = existing !== undefined ? existing : allocGroupSlot(t, k);
              hasLast = true;
              lastKey = k;
              lastGroupIdx = gIdx;
            }
            for (let a = 0; a < numAggs; a++) {
              const kind = aggKinds[a];
              if (kind === 0) {
                aggCounts[a][gIdx]++;
                continue;
              }
              const sIdx = argSrcIdxs[a];
              const rFn = argRowFns[a];
              const cIdx = argColIdxs[a];
              let v: CellValue;
              if (rFn !== null && sIdx >= 0) {
                const r = t[sIdx];
                v = r !== null ? rFn(r) : null;
              } else if (cIdx >= 0 && sIdx >= 0) {
                const r = t[sIdx];
                v = r !== null ? r[cIdx] : null;
              } else {
                v = aggArgFns[a]!(t);
              }
              if (v === null) continue;
              aggCounts[a][gIdx]++;
              if (kind === 2 || kind === 3) {
                aggSums[a][gIdx] += Number(v);
                aggHasVal[a][gIdx] = 1;
              } else if (kind === 4) {
                if (!aggHasVal[a][gIdx] || compareValues(v, aggMins[a][gIdx]) < 0) {
                  aggMins[a][gIdx] = v;
                  aggHasVal[a][gIdx] = 1;
                }
              } else if (kind === 5) {
                if (!aggHasVal[a][gIdx] || compareValues(v, aggMaxs[a][gIdx]) > 0) {
                  aggMaxs[a][gIdx] = v;
                  aggHasVal[a][gIdx] = 1;
                }
              }
            }
          }
        }

        const fillAggBuf = (b: number, out: CellValue[]) => {
          for (let a = 0; a < numAggs; a++) {
            const kind = aggKinds[a];
            if (kind === 0 || kind === 1) {
              out[a] = aggCounts[a][b];
            } else if (!aggHasVal[a][b]) {
              out[a] = null;
            } else if (kind === 2) {
              out[a] = aggSums[a][b];
            } else if (kind === 3) {
              out[a] = aggSums[a][b] / aggCounts[a][b];
            } else if (kind === 4) {
              out[a] = aggMins[a][b];
            } else if (kind === 5) {
              out[a] = aggMaxs[a][b];
            } else {
              out[a] = null;
            }
          }
        };

        const numGroups = groupRepTuples.length;
        const numItems = itemFns.length;
        if (!havingFn && !stmt.distinct && (skipOrderAndLimit || stmt.orderBy.length === 0)) {
          let startIdx = 0;
          let endIdx = numGroups;
          if (!skipOrderAndLimit) {
            const offset = stmt.offset ?? 0;
            if (offset > 0) startIdx = Math.min(offset, numGroups);
            if (stmt.limit !== undefined) endIdx = Math.min(startIdx + stmt.limit, numGroups);
          }
          const count = Math.max(0, endIdx - startIdx);
          const outRows = new Array<CellValue[]>(count);
          const aggBuf = new Array<CellValue>(numAggs).fill(null);
          for (let i = 0; i < count; i++) {
            const b = startIdx + i;
            fillAggBuf(b, aggBuf);
            const rep = groupRepTuples[b];
            const values = new Array<CellValue>(numItems);
            for (let c = 0; c < numItems; c++) {
              values[c] = itemFns[c](rep, values, aggBuf);
            }
            outRows[i] = values;
          }
          return {
            columns: expandedItems.map((i) => i.label),
            values: outRows,
            executionTimeMs: performance.now() - start,
          };
        }

        for (let b = 0; b < numGroups; b++) {
          const aggVals = new Array<CellValue>(numAggs).fill(null);
          fillAggBuf(b, aggVals);
          const rep = groupRepTuples[b];
          if (havingFn && !isTruthy(havingFn(rep, undefined, aggVals))) continue;
          const values = new Array<CellValue>(numItems);
          for (let c = 0; c < numItems; c++) {
            values[c] = itemFns[c](rep, values, aggVals);
          }
          projected.push({ values, tuple: rep, aggVals });
        }
      } else {
        const groupBuckets: GroupBucket[] = [];
        const rowCount = singleTableRows !== undefined ? singleTableRows.length : tuples.length;
        const tmpTuple: RowTuple = [null];

        if (stmt.groupBy.length === 0) {
          const states = createAggStates();
          let firstRepRow: CellValue[] | null = null;
          if (streamSingleTable !== undefined) {
            if (isFastSingleSum && (fastSumColIdx >= 0 || fastSumRowFn !== null)) {
              const st0 = states[0];
              streamSingleTable((row) => {
                if (firstRepRow === null) firstRepRow = row.slice();
                const v = fastSumRowFn !== null ? fastSumRowFn(row) : row[fastSumColIdx];
                if (v !== null) {
                  st0.sum += Number(v);
                  st0.hasVal = true;
                }
              });
            } else {
              streamSingleTable((row) => {
                if (firstRepRow === null) firstRepRow = row.slice();
                tmpTuple[0] = row;
                updateAggStates(states, tmpTuple);
              });
            }
          } else if (isFastSingleSum && (fastSumColIdx >= 0 || fastSumRowFn !== null)) {
            const st0 = states[0];
            for (let i = 0; i < rowCount; i++) {
              const row = singleTableRows !== undefined ? singleTableRows[i] : tuples[i][fastSumSrcIdx];
              if (row === null) continue;
              const v = fastSumRowFn !== null ? fastSumRowFn(row) : row[fastSumColIdx];
              if (v !== null) {
                st0.sum += Number(v);
                st0.hasVal = true;
              }
            }
          } else {
            for (let i = 0; i < rowCount; i++) {
              const t = singleTableRows !== undefined ? ((tmpTuple[0] = singleTableRows[i]), tmpTuple) : tuples[i];
              updateAggStates(states, t);
            }
          }
          groupBuckets.push({
            repTuple:
              streamSingleTable !== undefined
                ? [firstRepRow]
                : singleTableRows !== undefined
                  ? (singleTableRows[0] ? [singleTableRows[0]] : [null])
                  : (tuples[0] ?? new Array(sources.length).fill(null)),
            states,
          });
        } else if (stmt.groupBy.length === 1) {
          const gExpr = stmt.groupBy[0];
          const gCollation = getExprCollation(gExpr, sources);
          let gSrcIdx = -1;
          let gColIdx = -1;
          if (gExpr.kind === 'column') {
            const ref = resolveColumnRef(gExpr.table, gExpr.name, sources);
            if (ref && ref.kind === 'source') {
              gSrcIdx = ref.srcIdx;
              gColIdx = ref.colIdx;
            }
          }
          const gFn = gSrcIdx >= 0 ? null : compileTupleExpr(gExpr, sources, undefined, undefined, execSubquery, outerScope);
          const groupMap = new Map<CellValue, GroupBucket>();
          let hasLast = false;
          let lastKey: CellValue = null;
          let lastBucket: GroupBucket | undefined;
          if (streamSingleTable !== undefined) {
            streamSingleTable((row) => {
              tmpTuple[0] = row;
              const rawK = gSrcIdx === 0 ? row[gColIdx] : gFn!(tmpTuple);
              const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
              let bucket: GroupBucket | undefined;
              if (hasLast && k === lastKey) {
                bucket = lastBucket;
              } else {
                bucket = groupMap.get(k);
                if (!bucket) {
                  bucket = { repTuple: [row.slice()], states: createAggStates() };
                  groupMap.set(k, bucket);
                  groupBuckets.push(bucket);
                }
                hasLast = true;
                lastKey = k;
                lastBucket = bucket;
              }
              updateAggStates(bucket!.states, tmpTuple);
            });
          } else {
            for (let i = 0; i < rowCount; i++) {
              const t = singleTableRows !== undefined ? ((tmpTuple[0] = singleTableRows[i]), tmpTuple) : tuples[i];
              const rawK =
                gSrcIdx >= 0
                  ? t[gSrcIdx] !== null
                    ? t[gSrcIdx]![gColIdx]
                    : null
                  : gFn!(t);
              const k = gCollation ? normalizeCollationKey(rawK, gCollation) : rawK;
              let bucket: GroupBucket | undefined;
              if (hasLast && k === lastKey) {
                bucket = lastBucket;
              } else {
                bucket = groupMap.get(k);
                if (!bucket) {
                  const rep = singleTableRows !== undefined ? [singleTableRows[i]] : t;
                  bucket = { repTuple: rep, states: createAggStates() };
                  groupMap.set(k, bucket);
                  groupBuckets.push(bucket);
                }
                hasLast = true;
                lastKey = k;
                lastBucket = bucket;
              }
              updateAggStates(bucket!.states, t);
            }
          }
        } else {
          // Nested Map tree for multi-column GROUP BY: zero string concatenations!
          const gFns = stmt.groupBy.map((g) => compileTupleExpr(g, sources, undefined, undefined, execSubquery, outerScope));
          const gCollations = stmt.groupBy.map((g) => getExprCollation(g, sources));
          const gLen = gFns.length;
          const lastIdx = gLen - 1;
          const rootMap = new Map<CellValue, unknown>();
          const processMultiGroup = (t: RowTuple, cloneRep: boolean) => {
            let curMap = rootMap;
            for (let g = 0; g < lastIdx; g++) {
              const rawGv = gFns[g](t);
              const gv = gCollations[g] ? normalizeCollationKey(rawGv, gCollations[g]) : rawGv;
              let nextMap = curMap.get(gv) as Map<CellValue, unknown> | undefined;
              if (!nextMap) {
                nextMap = new Map<CellValue, unknown>();
                curMap.set(gv, nextMap);
              }
              curMap = nextMap;
            }
            const rawLastKey = gFns[lastIdx](t);
            const lastKey = gCollations[lastIdx] ? normalizeCollationKey(rawLastKey, gCollations[lastIdx]) : rawLastKey;
            let bucket = curMap.get(lastKey) as GroupBucket | undefined;
            if (!bucket) {
              const rep = cloneRep ? [t[0] ? t[0].slice() : null] : singleTableRows !== undefined ? [t[0]] : t;
              bucket = { repTuple: rep, states: createAggStates() };
              curMap.set(lastKey, bucket);
              groupBuckets.push(bucket);
            }
            if (isFastSingleSum) {
              let v: CellValue;
              if (fastSumRowFn !== null && fastSumSrcIdx >= 0) {
                const r = t[fastSumSrcIdx];
                v = r !== null ? fastSumRowFn(r) : null;
              } else if (fastSumColIdx >= 0 && fastSumSrcIdx >= 0) {
                const r = t[fastSumSrcIdx];
                v = r !== null ? r[fastSumColIdx] : null;
              } else {
                v = fastSumArgFn ? fastSumArgFn(t) : null;
              }
              if (v !== null) {
                const st0 = bucket.states[0];
                st0.sum += Number(v);
                st0.hasVal = true;
              }
            } else {
              updateAggStates(bucket.states, t);
            }
          };
          if (streamSingleTable !== undefined) {
            streamSingleTable((row) => {
              tmpTuple[0] = row;
              processMultiGroup(tmpTuple, true);
            });
          } else {
            for (let i = 0; i < rowCount; i++) {
              const t = singleTableRows !== undefined ? ((tmpTuple[0] = singleTableRows[i]), tmpTuple) : tuples[i];
              processMultiGroup(t, false);
            }
          }
        }

        if (hasWindows) {
          const groupedEntries: { tuple: RowTuple; aggVals: CellValue[] }[] = [];
          for (let b = 0; b < groupBuckets.length; b++) {
            const bucket = groupBuckets[b];
            const aggVals = finalizeAggStates(bucket.states);
            if (havingFn && !isTruthy(havingFn(bucket.repTuple, undefined, aggVals))) {
              continue;
            }
            groupedEntries.push({ tuple: bucket.repTuple, aggVals });
          }
          const winValsPerRow = evaluateWindowNodes(
            winNodes,
            stmt.windows,
            groupedEntries,
            sources,
            execSubquery,
            outerScope
          );
          for (let b = 0; b < groupedEntries.length; b++) {
            const ge = groupedEntries[b];
            const wv = winValsPerRow[b];
            const values = new Array<CellValue>(itemFns.length);
            for (let i = 0; i < itemFns.length; i++) {
              values[i] = itemFns[i](ge.tuple, values, ge.aggVals, wv);
            }
            projected.push({ values, tuple: ge.tuple, aggVals: ge.aggVals, winVals: wv });
          }
        } else {
          for (let b = 0; b < groupBuckets.length; b++) {
            const bucket = groupBuckets[b];
            const aggVals = finalizeAggStates(bucket.states);
            if (havingFn && !isTruthy(havingFn(bucket.repTuple, undefined, aggVals))) {
              continue;
            }
            const values = new Array<CellValue>(itemFns.length);
            for (let i = 0; i < itemFns.length; i++) {
              values[i] = itemFns[i](bucket.repTuple, values, aggVals);
            }
            projected.push({ values, tuple: bucket.repTuple, aggVals });
          }
        }
      }

      if (!skipOrderAndLimit && stmt.orderBy.length > 0) {
        const ordFns = stmt.orderBy.map((ord) => ({
          fn: compileTupleExpr(ord.expr, sources, outputAliases, aggSlotMap, execSubquery, outerScope, winSlotMap),
          direction: ord.direction,
          collation: resolveOrderCollation(ord, sources, expandedItems, outputAliases),
        }));
        projected.sort((a, b) => {
          for (let i = 0; i < ordFns.length; i++) {
            const o = ordFns[i];
            const va = o.fn(a.tuple, a.values, a.aggVals, a.winVals);
            const vb = o.fn(b.tuple, b.values, b.aggVals, b.winVals);
            const cmp = compareValues(va, vb, o.collation);
            if (cmp !== 0) return o.direction === 'DESC' ? -cmp : cmp;
          }
          return 0;
        });
      }
    } else {
      const itemFns = expandedItems.map((item) =>
        compileTupleExpr(item.expr, sources, undefined, undefined, execSubquery, outerScope, winSlotMap)
      );
      const numItems = itemFns.length;

      // Fast path 1: Streaming single-table DISTINCT directly from B-Tree bytes (zero per-row allocations!)
      if (!hasWindows && stmt.distinct && streamSingleTable !== undefined) {
        const distinctRows: CellValue[][] = [];
        const distinctEntries: ProjectedEntry[] = [];
        const needOrderEntries = !skipOrderAndLimit && stmt.orderBy.length > 0;
        const tmpTuple: RowTuple = [null];

        if (numItems === 1) {
          const expr0 = expandedItems[0].expr;
          let directCol0 = -1;
          if (expr0.kind === 'column') {
            const ref = resolveColumnRef(expr0.table, expr0.name, sources);
            if (ref && ref.kind === 'source' && ref.srcIdx === 0) directCol0 = ref.colIdx;
          }
          const fn0 = directCol0 >= 0 ? null : itemFns[0];
          const seen = new Set<CellValue>();
          streamSingleTable((row) => {
            const v = directCol0 >= 0 ? row[directCol0] : ((tmpTuple[0] = row), fn0!(tmpTuple));
            const key: CellValue = v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
            if (seen.has(key)) return;
            seen.add(key);
            if (needOrderEntries) distinctEntries.push({ values: [v], tuple: [row.slice()] });
            else distinctRows.push([v]);
          });
        } else {
          const rootMap = new Map<CellValue, unknown>();
          const lastIdx = numItems - 1;
          streamSingleTable((row) => {
            tmpTuple[0] = row;
            const values = new Array<CellValue>(numItems);
            for (let c = 0; c < numItems; c++) values[c] = itemFns[c](tmpTuple, values);
            let curMap = rootMap;
            for (let c = 0; c < lastIdx; c++) {
              const v = values[c];
              const k: CellValue = v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
              let nextMap = curMap.get(k) as Map<CellValue, unknown> | undefined;
              if (!nextMap) {
                nextMap = new Map<CellValue, unknown>();
                curMap.set(k, nextMap);
              }
              curMap = nextMap;
            }
            const lv = values[lastIdx];
            const lk: CellValue = lv instanceof Uint8Array ? `__blob__:${bytesToHex(lv)}` : lv;
            if (curMap.has(lk)) return;
            curMap.set(lk, 1);
            if (needOrderEntries) distinctEntries.push({ values, tuple: [row.slice()] });
            else distinctRows.push(values);
          });
        }

        if (!needOrderEntries) {
          let outRows = distinctRows;
          if (!skipOrderAndLimit) {
            const offset = stmt.offset ?? 0;
            if (stmt.limit !== undefined) outRows = outRows.slice(offset, offset + stmt.limit);
            else if (offset > 0) outRows = outRows.slice(offset);
          }
          return {
            columns: expandedItems.map((i) => i.label),
            values: outRows,
            executionTimeMs: performance.now() - start,
          };
        }

        const ordFns = stmt.orderBy.map((ord) => ({
          fn: compileTupleExpr(ord.expr, sources, outputAliases, undefined, execSubquery, outerScope),
          direction: ord.direction,
          collation: resolveOrderCollation(ord, sources, expandedItems, outputAliases),
        }));
        distinctEntries.sort((a, b) => {
          for (let i = 0; i < ordFns.length; i++) {
            const o = ordFns[i];
            const cmp = compareValues(o.fn(a.tuple, a.values), o.fn(b.tuple, b.values), o.collation);
            if (cmp !== 0) return o.direction === 'DESC' ? -cmp : cmp;
          }
          return 0;
        });
        const offset = stmt.offset ?? 0;
        const sliced = stmt.limit !== undefined
          ? distinctEntries.slice(offset, offset + stmt.limit)
          : offset > 0
            ? distinctEntries.slice(offset)
            : distinctEntries;
        return {
          columns: expandedItems.map((i) => i.label),
          values: sliced.map((e) => e.values),
          executionTimeMs: performance.now() - start,
        };
      }

      // Fast path 2: no ORDER BY and no DISTINCT -> slice tuples BEFORE projecting & avoid ProjectedEntry wrappers!
      if (!hasWindows && !stmt.distinct && (skipOrderAndLimit || stmt.orderBy.length === 0)) {
        let startIdx = 0;
        let endIdx = tuples.length;
        if (!skipOrderAndLimit) {
          const offset = stmt.offset ?? 0;
          if (offset > 0) startIdx = Math.min(offset, tuples.length);
          if (stmt.limit !== undefined) endIdx = Math.min(startIdx + stmt.limit, tuples.length);
        }
        const count = Math.max(0, endIdx - startIdx);
        const outRows = new Array<CellValue[]>(count);
        for (let i = 0; i < count; i++) {
          const t = tuples[startIdx + i];
          const values = new Array<CellValue>(numItems);
          for (let c = 0; c < numItems; c++) {
            values[c] = itemFns[c](t, values);
          }
          outRows[i] = values;
        }
        return {
          columns: expandedItems.map((i) => i.label),
          values: outRows,
          executionTimeMs: performance.now() - start,
        };
      }

      // Fast path 3: Bounded Top-K binary heap for ORDER BY ... LIMIT N [OFFSET M] (O(N log K))
      if (!hasWindows && !stmt.distinct && !skipOrderAndLimit && stmt.orderBy.length > 0 && stmt.limit !== undefined) {
        const offset = stmt.offset ?? 0;
        const limit = stmt.limit;
        if (limit <= 0 || offset >= tuples.length) {
          return {
            columns: expandedItems.map((i) => i.label),
            values: [],
            executionTimeMs: performance.now() - start,
          };
        }
        const k = Math.min(tuples.length, offset + limit);
        if (k > 0 && k <= 5000 && k * 4 < tuples.length) {
          const ordCompiled = stmt.orderBy.map((ord) => {
            let targetExpr = ord.expr;
            if (targetExpr.kind === 'column' && !targetExpr.table) {
              const outIdx = outputAliases.get(targetExpr.name.toLowerCase());
              if (outIdx !== undefined) targetExpr = expandedItems[outIdx].expr;
            }
            let directSrc = -1;
            let directCol = -1;
            if (targetExpr.kind === 'column') {
              const ref = resolveColumnRef(targetExpr.table, targetExpr.name, sources);
              if (ref && ref.kind === 'source') {
                directSrc = ref.srcIdx;
                directCol = ref.colIdx;
              }
            }
            return {
              fn: directSrc >= 0 ? null : compileTupleExpr(targetExpr, sources, undefined, undefined, execSubquery, outerScope),
              directSrc,
              directCol,
              desc: ord.direction === 'DESC',
              collation: resolveOrderCollation(ord, sources, expandedItems, outputAliases),
            };
          });

          const heap = new Int32Array(k);
          for (let i = 0; i < k; i++) heap[i] = i;

          if (ordCompiled.length === 1) {
            const o0 = ordCompiled[0];
            const dSrc = o0.directSrc;
            const dCol = o0.directCol;
            const oFn = o0.fn;
            const desc = o0.desc;
            const collation = o0.collation;
            const getVal = (idx: number): CellValue => {
              const t = tuples[idx];
              if (dSrc >= 0) {
                const r = t[dSrc];
                return r !== null ? r[dCol] : null;
              }
              return oFn!(t);
            };
            const cmpIdx = (ia: number, ib: number): number => {
              const c = compareValues(getVal(ia), getVal(ib), collation);
              const sc = desc ? -c : c;
              return sc !== 0 ? sc : ia - ib;
            };
            const siftDown = (startPos: number) => {
              let pos = startPos;
              while (true) {
                const left = (pos << 1) + 1;
                if (left >= k) break;
                const right = left + 1;
                let largest = pos;
                if (cmpIdx(heap[left], heap[largest]) > 0) largest = left;
                if (right < k && cmpIdx(heap[right], heap[largest]) > 0) largest = right;
                if (largest === pos) break;
                const tmp = heap[pos];
                heap[pos] = heap[largest];
                heap[largest] = tmp;
                pos = largest;
              }
            };
            for (let i = (k >>> 1) - 1; i >= 0; i--) siftDown(i);
            let rootIdx = heap[0];
            let rootVal = getVal(rootIdx);
            const nTuples = tuples.length;
            for (let i = k; i < nTuples; i++) {
              const candVal = getVal(i);
              const c = compareValues(candVal, rootVal, collation);
              const sc = desc ? -c : c;
              if (sc < 0) {
                heap[0] = i;
                siftDown(0);
                rootIdx = heap[0];
                rootVal = getVal(rootIdx);
              }
            }
            const winners = Array.from(heap);
            winners.sort(cmpIdx);
            const sliceEnd = Math.min(winners.length, offset + limit);
            const outRows = new Array<CellValue[]>(Math.max(0, sliceEnd - offset));
            for (let i = offset; i < sliceEnd; i++) {
              const t = tuples[winners[i]];
              const values = new Array<CellValue>(numItems);
              for (let c = 0; c < numItems; c++) values[c] = itemFns[c](t, values);
              outRows[i - offset] = values;
            }
            return {
              columns: expandedItems.map((i) => i.label),
              values: outRows,
              executionTimeMs: performance.now() - start,
            };
          } else {
            const ordLen = ordCompiled.length;
            const cmpIdx = (ia: number, ib: number): number => {
              const ta = tuples[ia];
              const tb = tuples[ib];
              for (let o = 0; o < ordLen; o++) {
                const spec = ordCompiled[o];
                const va = spec.directSrc >= 0 ? (ta[spec.directSrc]?.[spec.directCol] ?? null) : spec.fn!(ta);
                const vb = spec.directSrc >= 0 ? (tb[spec.directSrc]?.[spec.directCol] ?? null) : spec.fn!(tb);
                const c = compareValues(va, vb, spec.collation);
                if (c !== 0) return spec.desc ? -c : c;
              }
              return ia - ib;
            };
            const siftDown = (startPos: number) => {
              let pos = startPos;
              while (true) {
                const left = (pos << 1) + 1;
                if (left >= k) break;
                const right = left + 1;
                let largest = pos;
                if (cmpIdx(heap[left], heap[largest]) > 0) largest = left;
                if (right < k && cmpIdx(heap[right], heap[largest]) > 0) largest = right;
                if (largest === pos) break;
                const tmp = heap[pos];
                heap[pos] = heap[largest];
                heap[largest] = tmp;
                pos = largest;
              }
            };
            for (let i = (k >>> 1) - 1; i >= 0; i--) siftDown(i);
            const nTuples = tuples.length;
            for (let i = k; i < nTuples; i++) {
              if (cmpIdx(i, heap[0]) < 0) {
                heap[0] = i;
                siftDown(0);
              }
            }
            const winners = Array.from(heap);
            winners.sort(cmpIdx);
            const sliceEnd = Math.min(winners.length, offset + limit);
            const outRows = new Array<CellValue[]>(Math.max(0, sliceEnd - offset));
            for (let i = offset; i < sliceEnd; i++) {
              const t = tuples[winners[i]];
              const values = new Array<CellValue>(numItems);
              for (let c = 0; c < numItems; c++) values[c] = itemFns[c](t, values);
              outRows[i - offset] = values;
            }
            return {
              columns: expandedItems.map((i) => i.label),
              values: outRows,
              executionTimeMs: performance.now() - start,
            };
          }
        }
      }

      if (hasWindows) {
        const winEntries = tuples.map((t) => ({ tuple: t }));
        const winValsPerRow = evaluateWindowNodes(
          winNodes,
          stmt.windows,
          winEntries,
          sources,
          execSubquery,
          outerScope
        );
        projected = new Array<ProjectedEntry>(tuples.length);
        for (let i = 0; i < tuples.length; i++) {
          const t = tuples[i];
          const wv = winValsPerRow[i];
          const values = new Array<CellValue>(numItems);
          for (let c = 0; c < numItems; c++) {
            values[c] = itemFns[c](t, values, undefined, wv);
          }
          projected[i] = { values, tuple: t, winVals: wv };
        }
      } else {
        projected = new Array<ProjectedEntry>(tuples.length);
        for (let i = 0; i < tuples.length; i++) {
          const t = tuples[i];
          const values = new Array<CellValue>(numItems);
          for (let c = 0; c < numItems; c++) {
            values[c] = itemFns[c](t, values);
          }
          projected[i] = { values, tuple: t };
        }
      }

      if (!skipOrderAndLimit && stmt.orderBy.length > 0) {
        const ordFns = stmt.orderBy.map((ord) => ({
          fn: compileTupleExpr(ord.expr, sources, outputAliases, undefined, execSubquery, outerScope, winSlotMap),
          direction: ord.direction,
          collation: resolveOrderCollation(ord, sources, expandedItems, outputAliases),
        }));
        projected.sort((a, b) => {
          for (let i = 0; i < ordFns.length; i++) {
            const o = ordFns[i];
            const va = o.fn(a.tuple, a.values, undefined, a.winVals);
            const vb = o.fn(b.tuple, b.values, undefined, b.winVals);
            const cmp = compareValues(va, vb, o.collation);
            if (cmp !== 0) return o.direction === 'DESC' ? -cmp : cmp;
          }
          return 0;
        });
      }
    }

    if (stmt.distinct && projected.length > 1) {
      const numCols = expandedItems.length;
      const deduped: ProjectedEntry[] = [];
      if (numCols === 1) {
        const seen = new Set<CellValue>();
        for (let i = 0; i < projected.length; i++) {
          const entry = projected[i];
          const v = entry.values[0];
          const k: CellValue = v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
          if (!seen.has(k)) {
            seen.add(k);
            deduped.push(entry);
          }
        }
      } else if (numCols > 1) {
        const rootMap = new Map<CellValue, unknown>();
        const lastIdx = numCols - 1;
        for (let i = 0; i < projected.length; i++) {
          const entry = projected[i];
          const vals = entry.values;
          let curMap = rootMap;
          for (let c = 0; c < lastIdx; c++) {
            const v = vals[c];
            const k: CellValue = v instanceof Uint8Array ? `__blob__:${bytesToHex(v)}` : v;
            let nextMap = curMap.get(k) as Map<CellValue, unknown> | undefined;
            if (!nextMap) {
              nextMap = new Map<CellValue, unknown>();
              curMap.set(k, nextMap);
            }
            curMap = nextMap;
          }
          const lv = vals[lastIdx];
          const lk: CellValue = lv instanceof Uint8Array ? `__blob__:${bytesToHex(lv)}` : lv;
          if (!curMap.has(lk)) {
            curMap.set(lk, 1);
            deduped.push(entry);
          }
        }
      }
      projected = deduped;
    }

    if (!skipOrderAndLimit) {
      const offset = stmt.offset ?? 0;
      if (stmt.limit !== undefined) {
        projected = projected.slice(offset, offset + stmt.limit);
      } else if (offset > 0) {
        projected = projected.slice(offset);
      }
    }

    return {
      columns: expandedItems.map((i) => i.label),
      values: projected.map((p) => p.values),
      executionTimeMs: performance.now() - start,
    };
  }

  exportBytes(): Uint8Array {
    if (!this.isDirty) {
      return this.rawBytes;
    }

    const tables: SerializableTable[] = [];
    const views: MasterRow[] = [];
    const triggers: MasterRow[] = [];

    for (const row of this.masterRows) {
      if (row.name.startsWith('sqlite_')) continue;
      if (row.type === 'table' && row.sql) {
        const data = this.readTableData(row.name);
        const cols = this.getTableColumns(row.name);
        tables.push({
          name: row.name,
          sql: row.sql,
          columns: cols,
          rows: data.rows,
        });
      } else if (row.type === 'view') {
        views.push(row);
      } else if (row.type === 'trigger') {
        triggers.push(row);
      }
    }

    const serialized = serializeSqliteDatabase({ tables, views, triggers });
    this.rawBytes = serialized;
    this.isDirty = false;
    return serialized;
  }

  serialize(): Uint8Array {
    return this.exportBytes();
  }

  prepare(sql: string): CustomSqliteStatement {
    return new CustomSqliteStatement(this, sql);
  }

  query(sql: string): CustomSqliteStatement {
    return new CustomSqliteStatement(this, sql);
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const bound = params.length > 0 ? bindSqlParams(sql, params) : sql;
    const results = this.exec(bound);
    let changes = 0;
    for (const r of results) {
      if (r.rowsAffected !== undefined) changes += r.rowsAffected;
    }
    return { changes, lastInsertRowid: this.lastInsertRowid };
  }

  transaction<T extends (...args: any[]) => any>(fn: T): T {
    const db = this;
    const wrapped = function (this: unknown, ...args: Parameters<T>): ReturnType<T> {
      const nested = db.txBaseSnapshot !== null;
      const spName = nested ? `__tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : '';
      if (nested) {
        db.exec(`SAVEPOINT ${spName}`);
      } else {
        db.exec('BEGIN');
      }
      try {
        const res = fn.apply(this, args);
        if (nested) {
          db.exec(`RELEASE SAVEPOINT ${spName}`);
        } else {
          db.exec('COMMIT');
        }
        return res;
      } catch (err) {
        if (nested) {
          db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          db.exec(`RELEASE SAVEPOINT ${spName}`);
        } else {
          db.exec('ROLLBACK');
        }
        throw err;
      }
    };
    return wrapped as T;
  }

  close(): void {
    this.tableCache.clear();
    this.projectedTableCache.clear();
    this.viewCache.clear();
    this.lazyViewCache.clear();
    this.streamingJoinViewCache.clear();
    this.columnsCache.clear();
    this.constraintsCache.clear();
    this.tableRowCountCache.clear();
    this.tableIndexMap = null;
  }
}

function sqlLiteralFromParam(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Uint8Array) return `X'${bytesToHex(val)}'`;
  return `'${String(val).replace(/'/g, "''")}'`;
}

function bindSqlParams(sql: string, params: unknown[]): string {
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

export class CustomSqliteStatement {
  private db: CustomSqliteDatabase;
  private sql: string;
  private finalized = false;

  constructor(db: CustomSqliteDatabase, sql: string) {
    this.db = db;
    this.sql = sql;
  }

  private assertNotFinalized(): void {
    if (this.finalized) {
      throw new Error('Statement has been finalized.');
    }
  }

  get columnNames(): string[] {
    this.assertNotFinalized();
    // Execute with NULL bindings or inspect schema via SELECT ... LIMIT 0
    const bound = bindSqlParams(this.sql, [{}]);
    const tokens = tokenize(bound);
    const stmt = new SqlParser(tokens, bound).parseSingle();
    if (!stmt || stmt.kind !== 'select') return [];
    const res = this.db.exec(bound);
    return res[0]?.columns ?? [];
  }

  all(...params: unknown[]): Record<string, CellValue>[] {
    this.assertNotFinalized();
    const bound = params.length > 0 ? bindSqlParams(this.sql, params) : this.sql;
    const [res] = this.db.exec(bound);
    if (!res) return [];
    return res.values.map((row) => {
      const obj: Record<string, CellValue> = {};
      res.columns.forEach((col, i) => {
        obj[col] = row[i];
      });
      return obj;
    });
  }

  get(...params: unknown[]): Record<string, CellValue> | null {
    const rows = this.all(...params);
    return rows.length > 0 ? rows[0] : null;
  }

  values(...params: unknown[]): CellValue[][] {
    this.assertNotFinalized();
    const bound = params.length > 0 ? bindSqlParams(this.sql, params) : this.sql;
    const [res] = this.db.exec(bound);
    return res ? res.values : [];
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    this.assertNotFinalized();
    return this.db.run(this.sql, ...params);
  }

  finalize(): void {
    this.finalized = true;
  }
}
