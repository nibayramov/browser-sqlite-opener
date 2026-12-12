import { describe, expect, it } from 'bun:test';
import { Database } from '../src/lib/sqlite';
import {
  bytesToSpacedHex,
  coerceEditedCellValue,
  coerceInlineCellValue,
  coerceInsertFieldValue,
  detectBlobImageDataUrl,
  detectValueType,
  formatCellPreview,
  parseHexInput,
  tryPrettyJson,
} from '../src/services/cellCodec';
import {
  buildRowWhereClause,
  executeSqlStatements,
  extractSelectFromViewSql,
  formatBytes,
  formatColumnDef,
  quoteIdent,
} from '../src/services/sqlBuilder';

describe('sqlBuilder service', () => {
  it('quotes identifiers safely', () => {
    expect(quoteIdent('users')).toBe('"users"');
    expect(quoteIdent('my "table"')).toBe('"my ""table"""');
  });

  it('formats column definitions with constraints', () => {
    expect(
      formatColumnDef({
        name: 'id',
        type: 'INTEGER',
        pk: true,
        notnull: true,
        dflt_value: '',
      }),
    ).toBe('"id" INTEGER PRIMARY KEY NOT NULL');

    expect(
      formatColumnDef({
        name: 'status',
        type: 'TEXT',
        pk: false,
        notnull: false,
        dflt_value: " 'active' ",
      }),
    ).toBe(`"status" TEXT DEFAULT 'active'`);
  });

  it('builds PK-based WHERE clause when primary keys exist and full-row fallback otherwise', () => {
    const pkCols = [
      {
        cid: 0,
        name: 'id',
        type: 'INTEGER',
        notnull: true,
        dflt_value: null,
        pk: true,
      },
      {
        cid: 1,
        name: 'name',
        type: 'TEXT',
        notnull: false,
        dflt_value: null,
        pk: false,
      },
    ];
    expect(buildRowWhereClause(pkCols, [42, 'Alice'])).toEqual({
      whereSql: '"id" IS ?',
      params: [42],
      needsLimit: false,
    });

    const noPkCols = [
      {
        cid: 0,
        name: 'a',
        type: 'TEXT',
        notnull: false,
        dflt_value: null,
        pk: false,
      },
      {
        cid: 1,
        name: 'b',
        type: 'INTEGER',
        notnull: false,
        dflt_value: null,
        pk: false,
      },
    ];
    expect(buildRowWhereClause(noPkCols, ['x', null])).toEqual({
      whereSql: '"a" IS ? AND "b" IS ?',
      params: ['x', null],
      needsLimit: true,
    });
  });

  it('extracts SELECT body from CREATE VIEW SQL', () => {
    expect(
      extractSelectFromViewSql(
        'CREATE VIEW v_test AS SELECT id, name FROM users;',
      ),
    ).toBe('SELECT id, name FROM users');
  });

  it('executes multi-statement SQL and tracks mutation', () => {
    const db = new Database(':memory:');
    const { results, mutated } = executeSqlStatements(
      db,
      `CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);
       INSERT INTO t (val) VALUES ('hello');
       SELECT val FROM t;`,
    );
    expect(mutated).toBe(true);
    expect(results).toHaveLength(3);
    expect(results[2].columns).toEqual(['val']);
    expect(results[2].values).toEqual([['hello']]);
    db.close();
  });

  it('formats byte sizes cleanly', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024 * 2.5)).toBe('2.50 MB');
  });
});

describe('cellCodec service', () => {
  it('round-trips hex encoding and parsing', () => {
    const bytes = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f]);
    expect(bytesToSpacedHex(bytes)).toBe('48 65 6C 6C 6F');
    expect(parseHexInput("X'48656C6C6F'")).toEqual(bytes);
    expect(parseHexInput('0x48 65 6c 6c 6f')).toEqual(bytes);
    expect(() => parseHexInput('ABC')).toThrow();
  });

  it('detects PNG and non-image blobs', () => {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    expect(detectBlobImageDataUrl(png)).toStartWith('data:image/png;base64,');
    expect(
      detectBlobImageDataUrl(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
    ).toBeNull();
  });

  it('coerces edited, inline, and inserted cell values', () => {
    expect(coerceEditedCellValue('NULL', 'anything')).toBeNull();
    expect(coerceEditedCellValue('INTEGER', '42.9')).toBe(42);
    expect(coerceEditedCellValue('REAL', '3.14')).toBe(3.14);
    expect(() => coerceEditedCellValue('INTEGER', 'abc')).toThrow();

    const intCol = {
      cid: 0,
      name: 'age',
      type: 'INTEGER',
      notnull: false,
      dflt_value: null,
      pk: false,
    };
    expect(coerceInlineCellValue('NULL', intCol)).toBeNull();
    expect(coerceInlineCellValue('29', intCol)).toBe(29);

    const pkCol = {
      cid: 0,
      name: 'id',
      type: 'INTEGER',
      notnull: true,
      dflt_value: null,
      pk: true,
    };
    expect(coerceInsertFieldValue('', false, pkCol)).toBeNull();
  });

  it('formats cell previews and pretty-prints JSON', () => {
    expect(formatCellPreview(null)).toEqual({ text: 'NULL', kind: 'null' });
    expect(formatCellPreview(new Uint8Array([1, 2]))).toEqual({
      text: 'BLOB (2 B)',
      kind: 'blob',
    });
    expect(detectValueType(3.5)).toBe('REAL');
    expect(tryPrettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(tryPrettyJson('plain text')).toBeNull();
  });
});

describe('localFileSync service', () => {
  it('reports File System Access API status cleanly across window states', async () => {
    const { FS_ACCESS_FLAG_URL, getFileSystemAccessStatus } = await import(
      '../src/services/localFileSync'
    );
    const originalWindow = globalThis.window;

    try {
      // Disabled / unsupported in secure context
      (globalThis as Record<string, unknown>).window = {
        isSecureContext: true,
      };
      expect(getFileSystemAccessStatus()).toEqual({
        supported: false,
        reason: 'disabled-or-unsupported',
        flagUrl: FS_ACCESS_FLAG_URL,
      });

      // Insecure context
      (globalThis as Record<string, unknown>).window = {
        isSecureContext: false,
      };
      expect(getFileSystemAccessStatus()).toEqual({
        supported: false,
        reason: 'insecure-context',
        flagUrl: FS_ACCESS_FLAG_URL,
      });

      // Supported
      (globalThis as Record<string, unknown>).window = {
        isSecureContext: true,
        showOpenFilePicker: () => Promise.resolve([]),
        showSaveFilePicker: () => Promise.resolve({}),
      };
      expect(getFileSystemAccessStatus()).toEqual({ supported: true });
    } finally {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  });
});
