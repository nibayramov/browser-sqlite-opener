import type { CellValue, CollationName } from '../core/types';
import { hexToBytes } from '../core/values';
import type {
  AlterAddColumnStatement,
  AlterDropColumnStatement,
  AlterRenameColumnStatement,
  AlterRenameTableStatement,
  CompoundOp,
  ConflictAction,
  CreateIndexStatement,
  CreateTableStatement,
  CreateTriggerStatement,
  CreateViewStatement,
  CteDef,
  DeleteStatement,
  DropIndexStatement,
  DropTableStatement,
  DropTriggerStatement,
  DropViewStatement,
  Expr,
  InsertStatement,
  JoinClause,
  OrderByItem,
  PragmaStatement,
  SelectItem,
  SelectStatement,
  Statement,
  TableRef,
  TransactionStatement,
  UpdateStatement,
  WindowFrameBound,
  WindowSpec,
} from './ast';
import { type Token, tokenize } from './tokenizer';

const MIN_SAFE_BIGINT = -9007199254740991n;
const MAX_SAFE_BIGINT = 9007199254740991n;
const MIN_INT64_BIGINT = -9223372036854775808n;
const MAX_INT64_BIGINT = 9223372036854775807n;

function parseSqlNumericLiteral(
  raw: string,
  negative = false,
): number | bigint {
  if (raw.includes('.') || raw.includes('e') || raw.includes('E')) {
    const n = negative ? -Number(raw) : Number(raw);
    return n === 0 ? 0 : n;
  }
  if (raw.length <= 15) {
    const n = negative ? -Number(raw) : Number(raw);
    return n === 0 ? 0 : n;
  }
  try {
    const bi = negative ? -BigInt(raw) : BigInt(raw);
    if (bi >= MIN_SAFE_BIGINT && bi <= MAX_SAFE_BIGINT) return Number(bi);
    if (bi >= MIN_INT64_BIGINT && bi <= MAX_INT64_BIGINT) return bi;
  } catch {
    // fall through to float
  }
  const n = negative ? -Number(raw) : Number(raw);
  return n === 0 ? 0 : n;
}

export class SqlParser {
  private pos = 0;
  private tokens: Token[];
  private rawSql: string;

  constructor(tokens: Token[], rawSql: string) {
    this.tokens = tokens;
    this.rawSql = rawSql;
  }

  private peek(offset = 0): Token {
    return (
      this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1]
    );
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
    if (
      this.matchWord('DEFERRED') ||
      this.matchWord('IMMEDIATE') ||
      this.matchWord('EXCLUSIVE')
    ) {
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
    if (
      u === 'ABORT' ||
      u === 'IGNORE' ||
      u === 'REPLACE' ||
      u === 'FAIL' ||
      u === 'ROLLBACK'
    ) {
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
    let orAction: ConflictAction | undefined = isReplace
      ? 'REPLACE'
      : undefined;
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
    let literalRows: CellValue[][] | undefined;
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
      const valuesStartPos = this.pos;
      const parsedLiterals: CellValue[][] = [];
      let allLiterals = true;
      const toks = this.tokens;
      const tokLen = toks.length;

      while (allLiterals) {
        const open = toks[this.pos];
        if (open?.type !== 'punct' || open.value !== '(') {
          allLiterals = false;
          break;
        }
        this.pos++;
        const rowVals: CellValue[] = [];
        if (
          this.pos < tokLen &&
          !(toks[this.pos].type === 'punct' && toks[this.pos].value === ')')
        ) {
          while (true) {
            const t = toks[this.pos];
            const tNext = toks[this.pos + 1];
            if (
              t &&
              tNext &&
              tNext.type === 'punct' &&
              (tNext.value === ',' || tNext.value === ')')
            ) {
              if (t.type === 'number') {
                rowVals.push(parseSqlNumericLiteral(t.value, false));
                this.pos++;
              } else if (t.type === 'string') {
                rowVals.push(t.value);
                this.pos++;
              } else if (t.type === 'word' && t.upper === 'NULL') {
                rowVals.push(null);
                this.pos++;
              } else if (t.type === 'word' && t.upper === 'TRUE') {
                rowVals.push(1);
                this.pos++;
              } else if (t.type === 'word' && t.upper === 'FALSE') {
                rowVals.push(0);
                this.pos++;
              } else {
                allLiterals = false;
                break;
              }
            } else if (
              t &&
              t.type === 'op' &&
              (t.value === '-' || t.value === '+') &&
              tNext &&
              tNext.type === 'number' &&
              toks[this.pos + 2] &&
              toks[this.pos + 2].type === 'punct' &&
              (toks[this.pos + 2].value === ',' ||
                toks[this.pos + 2].value === ')')
            ) {
              rowVals.push(
                parseSqlNumericLiteral(tNext.value, t.value === '-'),
              );
              this.pos += 2;
            } else {
              allLiterals = false;
              break;
            }
            const sep = toks[this.pos];
            if (sep && sep.type === 'punct' && sep.value === ',') {
              this.pos++;
              continue;
            }
            break;
          }
        }
        if (!allLiterals) break;
        const close = toks[this.pos];
        if (close?.type !== 'punct' || close.value !== ')') {
          allLiterals = false;
          break;
        }
        this.pos++;
        parsedLiterals.push(rowVals);
        const comma = toks[this.pos];
        if (comma && comma.type === 'punct' && comma.value === ',') {
          this.pos++;
          continue;
        }
        break;
      }

      if (allLiterals && parsedLiterals.length > 0) {
        literalRows = parsedLiterals;
      } else {
        this.pos = valuesStartPos;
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
            throw new Error(
              `Expected "=" after "${column}" in ON CONFLICT DO UPDATE.`,
            );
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

    return {
      kind: 'insert',
      table,
      columns,
      rows,
      literalRows,
      select,
      defaultValues,
      orAction,
      onConflict,
      returning,
    };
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
        let joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS' | null =
          null;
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
    return {
      kind: 'delete',
      table,
      alias,
      where,
      orderBy,
      limit,
      offset,
      returning,
    };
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
      while (
        this.peek().type !== 'eof' &&
        !(this.peek().type === 'word' && this.peek().upper === 'ON')
      ) {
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
      if (
        this.peek().type !== 'word' ||
        (this.peek().upper !== 'SELECT' && this.peek().upper !== 'WITH')
      ) {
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
    return {
      kind: 'createTable',
      ifNotExists,
      table,
      rawSql: this.rawSql.replace(/;+\s*$/, ''),
    };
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
      const expr = this.parseExpr();
      const baseExpr = expr.kind === 'collate' ? expr.expr : expr;
      if (baseExpr.kind === 'column') {
        columns.push(baseExpr.name);
      }
      if (this.matchWord('COLLATE')) this.expectIdent();
      this.matchWord('ASC') || this.matchWord('DESC');
    } while (this.matchPunct(','));
    this.expectPunct(')');
    if (this.matchWord('WHERE')) {
      this.parseExpr();
    }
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

  private parseDrop():
    | DropTableStatement
    | DropViewStatement
    | DropIndexStatement
    | DropTriggerStatement {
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

        let joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS' | null =
          null;
        if (this.matchWord('LEFT')) {
          this.matchWord('OUTER');
          if (!this.matchWord('JOIN'))
            throw new Error('Expected JOIN after LEFT.');
          joinType = 'LEFT';
        } else if (this.matchWord('RIGHT')) {
          this.matchWord('OUTER');
          if (!this.matchWord('JOIN'))
            throw new Error('Expected JOIN after RIGHT.');
          joinType = 'RIGHT';
        } else if (this.matchWord('FULL')) {
          this.matchWord('OUTER');
          if (!this.matchWord('JOIN'))
            throw new Error('Expected JOIN after FULL.');
          joinType = 'FULL';
        } else if (this.matchWord('CROSS')) {
          if (!this.matchWord('JOIN'))
            throw new Error('Expected JOIN after CROSS.');
          joinType = 'CROSS';
        } else if (this.matchWord('INNER')) {
          if (!this.matchWord('JOIN'))
            throw new Error('Expected JOIN after INNER.');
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
        const escapeExpr = this.matchWord('ESCAPE')
          ? this.parseBitwise()
          : undefined;
        left = {
          kind: 'binary',
          op: notPrefix ? 'NOT LIKE' : 'LIKE',
          left,
          right,
          escape: escapeExpr,
        };
        continue;
      }
      if (this.matchWord('GLOB')) {
        const right = this.parseBitwise();
        left = {
          kind: 'binary',
          op: notPrefix ? 'NOT GLOB' : 'GLOB',
          left,
          right,
        };
        continue;
      }
      if (this.matchWord('REGEXP')) {
        const right = this.parseBitwise();
        left = {
          kind: 'binary',
          op: notPrefix ? 'NOT REGEXP' : 'REGEXP',
          left,
          right,
        };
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
      if (
        t.type === 'op' &&
        ['=', '!=', '<>', '<', '<=', '>', '>='].includes(t.value)
      ) {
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
    while (
      this.peek().type === 'op' &&
      ['&', '|', '<<', '>>'].includes(this.peek().value)
    ) {
      const op = this.next().value;
      const right = this.parseAdd();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseAdd(): Expr {
    let left = this.parseMul();
    while (
      this.peek().type === 'op' &&
      ['+', '-', '||'].includes(this.peek().value)
    ) {
      const op = this.next().value;
      const right = this.parseMul();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMul(): Expr {
    let left = this.parseJsonArrow();
    while (
      this.peek().type === 'op' &&
      ['*', '/', '%'].includes(this.peek().value)
    ) {
      const op = this.next().value;
      const right = this.parseJsonArrow();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseJsonArrow(): Expr {
    let left = this.parseUnary();
    while (
      this.peek().type === 'op' &&
      (this.peek().value === '->' || this.peek().value === '->>')
    ) {
      const op = this.next().value;
      const right = this.parseUnary();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (
      this.peek().type === 'op' &&
      (this.peek().value === '-' ||
        this.peek().value === '+' ||
        this.peek().value === '~')
    ) {
      const op = this.next().value;
      if (op === '-' && this.peek().type === 'number') {
        const numTok = this.next();
        return {
          kind: 'literal',
          value: parseSqlNumericLiteral(numTok.value, true),
        };
      }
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
        (this.peek().upper === 'SELECT' ||
          this.peek().upper === 'WITH' ||
          this.peek().upper === 'VALUES')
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

    if (
      t.type === 'word' &&
      t.upper === 'EXISTS' &&
      this.peek(1).value === '('
    ) {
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
      return { kind: 'literal', value: parseSqlNumericLiteral(t.value, false) };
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
      (t.upper === 'CURRENT_DATE' ||
        t.upper === 'CURRENT_TIME' ||
        t.upper === 'CURRENT_TIMESTAMP') &&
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
        if (!this.matchWord('THEN'))
          throw new Error('Expected THEN in CASE expression.');
        const thenExpr = this.parseExpr();
        // biome-ignore lint/suspicious/noThenProperty: SQL CASE WHEN/THEN AST node
        whens.push({ cond, then: thenExpr });
      }
      let elseExpr: Expr | undefined;
      if (this.matchWord('ELSE')) {
        elseExpr = this.parseExpr();
      }
      if (!this.matchWord('END'))
        throw new Error('Expected END in CASE expression.');
      return { kind: 'case', baseExpr, whens, elseExpr };
    }

    if (t.type === 'word' && t.upper === 'CAST' && this.peek(1).value === '(') {
      this.next();
      this.expectPunct('(');
      const expr = this.parseExpr();
      if (!this.matchWord('AS'))
        throw new Error('Expected AS in CAST expression.');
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
            over = {
              refName: this.expectIdent(),
              partitionBy: [],
              orderBy: [],
            };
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

export function parseSqlExpr(exprSql: string): Expr {
  const selectSql = `SELECT ${exprSql}`;
  const stmt = new SqlParser(tokenize(selectSql), selectSql).parseSingle();
  if (stmt?.kind !== 'select' || stmt.items.length === 0) {
    throw new Error(`Invalid SQL expression: ${exprSql}`);
  }
  return stmt.items[0].expr;
}

function isAsciiSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentCont(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36
  );
}

function matchKeywordCI(sql: string, pos: number, upperWord: string): number {
  const len = upperWord.length;
  if (pos + len > sql.length) return -1;
  for (let k = 0; k < len; k++) {
    let c = sql.charCodeAt(pos + k);
    if (c >= 97 && c <= 122) c -= 32;
    if (c !== upperWord.charCodeAt(k)) return -1;
  }
  if (pos + len < sql.length && isIdentCont(sql.charCodeAt(pos + len)))
    return -1;
  return pos + len;
}

function scanIdent(
  sql: string,
  pos: number,
): { value: string; next: number } | null {
  const n = sql.length;
  if (pos >= n) return null;
  const c = sql.charCodeAt(pos);
  if (isIdentStart(c)) {
    let i = pos + 1;
    while (i < n && isIdentCont(sql.charCodeAt(i))) i++;
    return { value: sql.slice(pos, i), next: i };
  }
  if (c === 34 || c === 96 || c === 91) {
    const endCode = c === 91 ? 93 : c;
    let i = pos + 1;
    const start = i;
    let hasEsc = false;
    while (i < n) {
      const ic = sql.charCodeAt(i);
      if (c === 34 && ic === 34 && i + 1 < n && sql.charCodeAt(i + 1) === 34) {
        hasEsc = true;
        i += 2;
        continue;
      }
      if (ic === endCode) {
        const raw = sql.slice(start, i);
        return { value: hasEsc ? raw.replace(/""/g, '"') : raw, next: i + 1 };
      }
      i++;
    }
    return null;
  }
  return null;
}

/**
 * Zero-token fast-path parser for plain literal multi-row INSERT statements:
 *   INSERT INTO <table> [(<cols>)] VALUES (<literals>), (<literals>), ...[;]
 * Returns `null` for any non-trivial syntax (OR action, expressions, blobs, comments,
 * ON CONFLICT, RETURNING, SELECT, DEFAULT VALUES) so callers fall back to tokenize + SqlParser.
 */
export function tryParseFastLiteralInsert(sql: string): InsertStatement | null {
  const n = sql.length;
  let i = 0;
  while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;

  i = matchKeywordCI(sql, i, 'INSERT');
  if (i === -1) return null;
  while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;

  i = matchKeywordCI(sql, i, 'INTO');
  if (i === -1) return null;
  while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;

  const tbl = scanIdent(sql, i);
  if (!tbl) return null;
  const table = tbl.value;
  i = tbl.next;
  while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;

  let columns: string[] | undefined;
  if (i < n && sql.charCodeAt(i) === 40) {
    // '('
    i++;
    columns = [];
    while (true) {
      while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
      const col = scanIdent(sql, i);
      if (!col) return null;
      columns.push(col.value);
      i = col.next;
      while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
      if (i < n && sql.charCodeAt(i) === 44) {
        // ','
        i++;
        continue;
      }
      if (i < n && sql.charCodeAt(i) === 41) {
        // ')'
        i++;
        break;
      }
      return null;
    }
    while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
  }

  i = matchKeywordCI(sql, i, 'VALUES');
  if (i === -1) return null;

  const literalRows: CellValue[][] = [];
  const expectedCols = columns ? columns.length : -1;

  while (true) {
    while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
    if (i >= n || sql.charCodeAt(i) !== 40) return null; // '('
    i++;

    const row: CellValue[] =
      expectedCols > 0 ? new Array<CellValue>(expectedCols) : [];
    let colPos = 0;

    while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
    if (i < n && sql.charCodeAt(i) !== 41) {
      while (true) {
        while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
        if (i >= n) return null;
        const c = sql.charCodeAt(i);
        let val: CellValue;

        if (c === 39) {
          // Single-quoted string
          i++;
          const start = i;
          let hasEsc = false;
          let closed = false;
          while (i < n) {
            if (sql.charCodeAt(i) === 39) {
              if (i + 1 < n && sql.charCodeAt(i + 1) === 39) {
                hasEsc = true;
                i += 2;
                continue;
              }
              closed = true;
              break;
            }
            i++;
          }
          if (!closed) return null;
          const raw = sql.slice(start, i);
          val = hasEsc ? raw.replace(/''/g, "'") : raw;
          i++; // closing quote
        } else if (
          (c >= 48 && c <= 57) ||
          c === 45 || // '-'
          c === 43 || // '+'
          (c === 46 &&
            i + 1 < n &&
            sql.charCodeAt(i + 1) >= 48 &&
            sql.charCodeAt(i + 1) <= 57)
        ) {
          let neg = false;
          if (c === 45 || c === 43) {
            neg = c === 45;
            i++;
            if (i >= n) return null;
            const nc = sql.charCodeAt(i);
            if (
              !(nc >= 48 && nc <= 57) &&
              !(
                nc === 46 &&
                i + 1 < n &&
                sql.charCodeAt(i + 1) >= 48 &&
                sql.charCodeAt(i + 1) <= 57
              )
            ) {
              return null;
            }
          }
          const numStart = i;
          let intVal = 0;
          let digits = 0;
          let isFloat = false;
          while (i < n) {
            const dc = sql.charCodeAt(i);
            if (dc >= 48 && dc <= 57) {
              if (!isFloat && digits < 15) {
                intVal = intVal * 10 + (dc - 48);
              }
              digits++;
              i++;
            } else if (dc === 46) {
              isFloat = true;
              i++;
            } else {
              break;
            }
          }
          if (i < n) {
            const ec = sql.charCodeAt(i);
            if (ec === 101 || ec === 69) {
              isFloat = true;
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
              } else {
                return null;
              }
            }
          }
          if (!isFloat && digits > 0 && digits <= 15) {
            val = neg ? (intVal === 0 ? 0 : -intVal) : intVal;
          } else {
            val = parseSqlNumericLiteral(sql.slice(numStart, i), neg);
          }
        } else if (c === 78 || c === 110) {
          // NULL
          const next = matchKeywordCI(sql, i, 'NULL');
          if (next === -1) return null;
          val = null;
          i = next;
        } else if (c === 84 || c === 116) {
          // TRUE
          const next = matchKeywordCI(sql, i, 'TRUE');
          if (next === -1) return null;
          val = 1;
          i = next;
        } else if (c === 70 || c === 102) {
          // FALSE
          const next = matchKeywordCI(sql, i, 'FALSE');
          if (next === -1) return null;
          val = 0;
          i = next;
        } else {
          return null;
        }

        if (expectedCols > 0) {
          if (colPos < expectedCols) row[colPos] = val;
          else row.push(val);
        } else {
          row.push(val);
        }
        colPos++;

        while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
        if (i < n && sql.charCodeAt(i) === 44) {
          // ','
          i++;
          continue;
        }
        if (i < n && sql.charCodeAt(i) === 41) {
          // ')'
          break;
        }
        return null;
      }
    }

    if (i >= n || sql.charCodeAt(i) !== 41) return null;
    i++; // consume ')'
    if (expectedCols > 0 && colPos < expectedCols) row.length = colPos;
    literalRows.push(row);

    while (i < n && isAsciiSpace(sql.charCodeAt(i))) i++;
    if (i < n && sql.charCodeAt(i) === 44) {
      // ','
      i++;
      continue;
    }
    break;
  }

  while (i < n && (isAsciiSpace(sql.charCodeAt(i)) || sql.charCodeAt(i) === 59))
    i++;
  if (i !== n || literalRows.length === 0) return null;

  return { kind: 'insert', table, columns, rows: [], literalRows };
}
