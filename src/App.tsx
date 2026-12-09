import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Code2,
  Database as DatabaseIcon,
  Download,
  FilePlus2,
  FileUp,
  FolderOpen,
  Table2,
  X,
} from 'lucide-react';
import { DataGrid } from './components/DataGrid';
import { Sidebar } from './components/Sidebar';
import { SqlEditor, type QueryHistoryEntry } from './components/SqlEditor';
import { AddColumnModal, AddRowModal, CreateTableModal, ViewModal } from './components/TableModals';
import { exportDatabaseBytes } from './lib/exportUtils';
import { Database, type SQLQueryBindings } from './lib/sqlite';
import { splitSqlStatements } from './lib/sqlite/sql/tokenizer';
import type {
  CellValue,
  ColumnInfo,
  NewColumnDraft,
  QueryResult,
  SchemaItem,
  SchemaObjectType,
} from './lib/sqlite/core/types';

type ActiveTab = 'browse' | 'sql';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function readSchemaFromDb(db: Database): SchemaItem[] {
  const masterRows = db
    .query(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
    )
    .all() as Array<{
    type: SchemaObjectType;
    name: string;
    tbl_name: string;
    sql: string | null;
  }>;

  return masterRows.map((row) => {
    let columns: ColumnInfo[] | undefined;
    let rowCount: number | undefined;

    if (row.type === 'table' || row.type === 'view') {
      try {
        const infoRows = db.query(`PRAGMA table_info(${quoteIdent(row.name)})`).all() as Array<{
          cid: number;
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
          pk: number;
        }>;
        if (infoRows.length > 0) {
          columns = infoRows.map((c) => ({
            cid: Number(c.cid),
            name: String(c.name),
            type: String(c.type ?? ''),
            notnull: Boolean(c.notnull),
            dflt_value: c.dflt_value === null ? null : String(c.dflt_value),
            pk: Boolean(c.pk),
          }));
        } else {
          const stmt = db.prepare(`SELECT * FROM ${quoteIdent(row.name)} LIMIT 0`);
          columns = stmt.columnNames.map((name, cid) => ({
            cid,
            name,
            type: '',
            notnull: false,
            dflt_value: null,
            pk: false,
          }));
          stmt.finalize();
        }
      } catch {
        columns = [];
      }

      try {
        const cntRow = db
          .query(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(row.name)}`)
          .get() as { cnt: number | bigint } | null;
        rowCount = cntRow ? Number(cntRow.cnt) : 0;
      } catch {
        rowCount = 0;
      }
    }

    return {
      type: row.type,
      name: row.name,
      tblName: row.tbl_name,
      sql: row.sql,
      rowCount,
      columns,
    };
  });
}

function queryTablePageFromDb(
  db: Database,
  tableName: string,
  options: {
    limit: number;
    offset: number;
    sortColumn?: string | null;
    sortDirection?: 'ASC' | 'DESC';
    searchTerm?: string;
    columns?: ColumnInfo[];
  }
): { result: QueryResult; totalRows: number } {
  const start = performance.now();
  const { limit, offset, sortColumn, sortDirection, searchTerm, columns = [] } = options;
  const trimmedSearch = searchTerm ? searchTerm.trim() : '';
  const quotedTable = quoteIdent(tableName);

  let whereSql = '';
  const whereParams: SQLQueryBindings[] = [];
  if (trimmedSearch !== '' && columns.length > 0) {
    const pattern = `%${trimmedSearch}%`;
    const clauses = columns.map((col) => {
      whereParams.push(pattern);
      return `CAST(${quoteIdent(col.name)} AS TEXT) LIKE ?`;
    });
    whereSql = ` WHERE ${clauses.join(' OR ')}`;
  }

  let orderSql = '';
  if (sortColumn && sortDirection) {
    orderSql = ` ORDER BY ${quoteIdent(sortColumn)} ${sortDirection}`;
  }

  const countStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quotedTable}${whereSql}`);
  const countRow = countStmt.get(...whereParams) as { cnt: number | bigint } | null;
  countStmt.finalize();
  const totalRows = countRow ? Number(countRow.cnt) : 0;

  const pageSql = `SELECT * FROM ${quotedTable}${whereSql}${orderSql} LIMIT ${Math.max(0, Math.floor(limit))} OFFSET ${Math.max(0, Math.floor(offset))}`;
  const pageStmt = db.prepare(pageSql);
  const values = pageStmt.values(...whereParams) as CellValue[][];
  const colNames = pageStmt.columnNames;
  pageStmt.finalize();

  return {
    result: {
      columns: colNames,
      values,
      rowIndices: values.map((_, idx) => idx),
      executionTimeMs: performance.now() - start,
    },
    totalRows,
  };
}

function executeSqlWithDb(db: Database, sql: string): { results: QueryResult[]; mutated: boolean } {
  const statements = splitSqlStatements(sql);
  const results: QueryResult[] = [];
  let mutated = false;

  for (const part of statements) {
    const start = performance.now();
    const stmt = db.prepare(part);
    try {
      if (!stmt.readonly) {
        mutated = true;
      }
      if (stmt.reader) {
        const values = stmt.values() as CellValue[][];
        const columns = stmt.columnNames;
        results.push({
          columns,
          values,
          executionTimeMs: performance.now() - start,
        });
      } else {
        const changes = stmt.run();
        results.push({
          columns: [],
          values: [],
          rowsAffected: changes.changes,
          executionTimeMs: performance.now() - start,
        });
      }
    } finally {
      stmt.finalize();
    }
  }

  return { results, mutated };
}

function buildRowWhereClause(
  columns: ColumnInfo[],
  row: CellValue[]
): { whereSql: string; params: SQLQueryBindings[]; needsLimit: boolean } {
  const pkCols = columns
    .map((col, idx) => ({ col, idx }))
    .filter(({ col }) => col.pk);

  if (pkCols.length > 0) {
    const clauses: string[] = [];
    const params: SQLQueryBindings[] = [];
    for (const { col, idx } of pkCols) {
      clauses.push(`${quoteIdent(col.name)} IS ?`);
      params.push((row[idx] ?? null) as SQLQueryBindings);
    }
    return { whereSql: clauses.join(' AND '), params, needsLimit: false };
  }

  const clauses: string[] = [];
  const params: SQLQueryBindings[] = [];
  for (let i = 0; i < columns.length; i++) {
    clauses.push(`${quoteIdent(columns[i].name)} IS ?`);
    params.push((row[i] ?? null) as SQLQueryBindings);
  }
  return { whereSql: clauses.join(' AND '), params, needsLimit: true };
}

function formatColumnDef(col: NewColumnDraft): string {
  const parts = [quoteIdent(col.name), col.type || 'TEXT'];
  if (col.pk) parts.push('PRIMARY KEY');
  if (col.notnull) parts.push('NOT NULL');
  if (col.dflt_value && col.dflt_value.trim() !== '') {
    parts.push(`DEFAULT ${col.dflt_value.trim()}`);
  }
  return parts.join(' ');
}

export function App() {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dbRef = useRef<Database | null>(null);

  const [fileName, setFileName] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState<number>(0);
  const [isDirty, setIsDirty] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [schema, setSchema] = useState<SchemaItem[]>([]);
  const [dataVersion, setDataVersion] = useState(0);
  const [activeTab, setActiveTab] = useState<ActiveTab>('browse');
  const [selectedObject, setSelectedObject] = useState<string | null>(null);

  // Modals
  const [showCreateTable, setShowCreateTable] = useState(false);
  const [addColumnTarget, setAddColumnTarget] = useState<string | null>(null);
  const [showAddRow, setShowAddRow] = useState(false);
  const [viewModalState, setViewModalState] = useState<
    { mode: 'create' } | { mode: 'edit'; name: string; sql: string | null } | null
  >(null);

  // Browse state
  const [browseResult, setBrowseResult] = useState<QueryResult | null>(null);
  const [totalRows, setTotalRows] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sortColumn, setSortColumn] = useState<string | null>(null);
  const [sortDirection, setSortDirection] = useState<'ASC' | 'DESC'>('ASC');
  const [searchTerm, setSearchTerm] = useState('');

  // SQL state
  const [sqlText, setSqlText] = useState('');
  const [sqlResults, setSqlResults] = useState<QueryResult[]>([]);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [history, setHistory] = useState<QueryHistoryEntry[]>([]);

  const syncFromDb = useCallback((db: Database, markDirty = true) => {
    setSchema(readSchemaFromDb(db));
    if (markDirty) setIsDirty(true);
    setDataVersion((v) => v + 1);
  }, []);

  const mountDatabase = useCallback((nextDb: Database, name: string, byteLength: number) => {
    const nextSchema = readSchemaFromDb(nextDb);

    if (dbRef.current) {
      dbRef.current.close();
    }
    dbRef.current = nextDb;

    setFileName(name);
    setFileSize(byteLength);
    setIsDirty(false);
    setSchema(nextSchema);
    setDataVersion((v) => v + 1);
    setSqlResults([]);
    setSqlError(null);
    setHistory([]);

    const firstBrowsable = nextSchema.find((s) => s.type === 'table' || s.type === 'view');
    if (firstBrowsable) {
      setSelectedObject(firstBrowsable.name);
      setActiveTab('browse');
      setSqlText(`SELECT * FROM "${firstBrowsable.name}" LIMIT 50;`);
    } else {
      setSelectedObject(null);
      setActiveTab('browse');
      setSqlText(`CREATE TABLE notes (\n  id INTEGER PRIMARY KEY,\n  title TEXT NOT NULL,\n  body TEXT\n);`);
    }
    setPage(1);
    setSortColumn(null);
    setSearchTerm('');
  }, []);

  const loadDatabaseBytes = useCallback(
    async (bytes: Uint8Array, name: string) => {
      setLoading(true);
      setLoadError(null);
      try {
        const nextDb = Database.deserialize(bytes);
        mountDatabase(nextDb, name, bytes.byteLength);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : 'Failed to open SQLite file.');
      } finally {
        setLoading(false);
      }
    },
    [mountDatabase]
  );

  const handleCreateNewDb = () => {
    setLoadError(null);
    const emptyDb = new Database(':memory:');
    mountDatabase(emptyDb, 'untitled.sqlite', emptyDb.serialize().byteLength);
    setShowCreateTable(true);
  };

  const handleFile = useCallback(
    async (file: File) => {
      const buffer = await file.arrayBuffer();
      await loadDatabaseBytes(new Uint8Array(buffer), file.name);
    },
    [loadDatabaseBytes]
  );

  const handleLoadPublicDb = async (urlPath: string, name: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(urlPath);
      if (!res.ok) {
        throw new Error(`Could not fetch ${urlPath} (${res.status}).`);
      }
      const buffer = await res.arrayBuffer();
      await loadDatabaseBytes(new Uint8Array(buffer), name);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : `Failed to load ${name}.`);
      setLoading(false);
    }
  };

  const handleCloseDb = () => {
    if (dbRef.current) {
      dbRef.current.close();
      dbRef.current = null;
    }
    setFileName(null);
    setFileSize(0);
    setIsDirty(false);
    setSchema([]);
    setSelectedObject(null);
    setBrowseResult(null);
    setSqlResults([]);
    setSqlError(null);
    setHistory([]);
  };

  // Query current selected table/view when browse params or data change
  useEffect(() => {
    const db = dbRef.current;
    if (!db || !selectedObject) {
      setBrowseResult(null);
      setTotalRows(0);
      return;
    }

    const item = schema.find((s) => s.name === selectedObject);
    if (!item) {
      setBrowseResult(null);
      setTotalRows(0);
      return;
    }

    try {
      const { result, totalRows: total } = queryTablePageFromDb(db, selectedObject, {
        limit: pageSize,
        offset: (page - 1) * pageSize,
        sortColumn,
        sortDirection,
        searchTerm,
        columns: item.columns,
      });
      setBrowseResult(result);
      setTotalRows(total);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to query table.');
    }
  }, [selectedObject, page, pageSize, sortColumn, sortDirection, searchTerm, schema, dataVersion]);

  const handleSelectObject = (name: string) => {
    setSelectedObject(name);
    setActiveTab('browse');
    setPage(1);
    setSortColumn(null);
    setSearchTerm('');
  };

  const handleSortChange = (col: string) => {
    setPage(1);
    if (sortColumn === col) {
      if (sortDirection === 'ASC') {
        setSortDirection('DESC');
      } else {
        setSortColumn(null);
      }
    } else {
      setSortColumn(col);
      setSortDirection('ASC');
    }
  };

  // Direct table/row/cell mutation handlers using bun:sqlite-compatible Database API
  const handleCreateTable = (tableName: string, columns: NewColumnDraft[]) => {
    const db = dbRef.current;
    if (!db) return;
    const colDefs = columns.map(formatColumnDef).join(', ');
    db.run(`CREATE TABLE ${quoteIdent(tableName)} (${colDefs})`);
    syncFromDb(db);
    setSelectedObject(tableName);
    setActiveTab('browse');
    setPage(1);
    setSortColumn(null);
    setSearchTerm('');
  };

  const handleAddColumn = (tableName: string, column: NewColumnDraft) => {
    const db = dbRef.current;
    if (!db) return;
    db.run(`ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${formatColumnDef(column)}`);
    syncFromDb(db);
  };

  const handleDropTable = (tableName: string) => {
    const db = dbRef.current;
    if (!db) return;
    try {
      db.run(`DROP TABLE ${quoteIdent(tableName)}`);
      const nextSchema = readSchemaFromDb(db);
      setSchema(nextSchema);
      setIsDirty(true);
      setDataVersion((v) => v + 1);

      if (selectedObject === tableName) {
        const fallback = nextSchema.find((s) => s.type === 'table' || s.type === 'view');
        setSelectedObject(fallback?.name ?? null);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to drop table.');
    }
  };

  const handleSaveView = (name: string, selectSql: string) => {
    const db = dbRef.current;
    if (!db) return;
    const cleanedSql = selectSql.trim().replace(/;+\s*$/, '');
    if (viewModalState?.mode === 'edit') {
      const tx = db.transaction(() => {
        db.run(`DROP VIEW ${quoteIdent(viewModalState.name)}`);
        db.run(`CREATE VIEW ${quoteIdent(name)} AS ${cleanedSql}`);
      });
      tx();
      syncFromDb(db);
      if (selectedObject === viewModalState.name) {
        setSelectedObject(name);
      }
    } else {
      db.run(`CREATE VIEW ${quoteIdent(name)} AS ${cleanedSql}`);
      syncFromDb(db);
      setSelectedObject(name);
      setActiveTab('browse');
      setPage(1);
      setSortColumn(null);
      setSearchTerm('');
    }
  };

  const handleDropView = (viewName: string) => {
    const db = dbRef.current;
    if (!db) return;
    try {
      db.run(`DROP VIEW ${quoteIdent(viewName)}`);
      const nextSchema = readSchemaFromDb(db);
      setSchema(nextSchema);
      setIsDirty(true);
      setDataVersion((v) => v + 1);

      if (selectedObject === viewName) {
        const fallback = nextSchema.find((s) => s.type === 'table' || s.type === 'view');
        setSelectedObject(fallback?.name ?? null);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to drop view.');
    }
  };

  const handleEditCell = (rowIndex: number, colIndex: number, newValue: CellValue) => {
    const db = dbRef.current;
    const item = schema.find((s) => s.name === selectedObject);
    const row = browseResult?.values[rowIndex];
    if (!db || !selectedObject || !item?.columns || !row) return;
    try {
      const targetCol = item.columns[colIndex];
      if (!targetCol) return;
      const { whereSql, params, needsLimit } = buildRowWhereClause(item.columns, row);
      const limitClause = needsLimit ? ' LIMIT 1' : '';
      db.run(
        `UPDATE ${quoteIdent(selectedObject)} SET ${quoteIdent(targetCol.name)} = ? WHERE ${whereSql}${limitClause}`,
        (newValue ?? null) as SQLQueryBindings,
        ...params
      );
      syncFromDb(db);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to update cell.');
    }
  };

  const handleInsertRow = (values: CellValue[]) => {
    const db = dbRef.current;
    const item = schema.find((s) => s.name === selectedObject);
    if (!db || !selectedObject || !item?.columns) return;
    const colList = item.columns.map((c) => quoteIdent(c.name)).join(', ');
    const placeholders = item.columns.map(() => '?').join(', ');
    db.run(
      `INSERT INTO ${quoteIdent(selectedObject)} (${colList}) VALUES (${placeholders})`,
      ...values.map((v) => (v ?? null) as SQLQueryBindings)
    );
    syncFromDb(db);
  };

  const handleDeleteRow = (rowIndex: number) => {
    const db = dbRef.current;
    const item = schema.find((s) => s.name === selectedObject);
    const row = browseResult?.values[rowIndex];
    if (!db || !selectedObject || !item?.columns || !row) return;
    try {
      const { whereSql, params, needsLimit } = buildRowWhereClause(item.columns, row);
      const limitClause = needsLimit ? ' LIMIT 1' : '';
      db.run(
        `DELETE FROM ${quoteIdent(selectedObject)} WHERE ${whereSql}${limitClause}`,
        ...params
      );
      syncFromDb(db);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to delete row.');
    }
  };

  const handleRunSql = () => {
    const db = dbRef.current;
    const trimmed = sqlText.trim();
    if (!db || !trimmed) return;

    const start = performance.now();
    try {
      const { results: res, mutated } = executeSqlWithDb(db, trimmed);
      setSqlResults(res);
      setSqlError(null);

      const totalReturned = res.reduce((acc, r) => acc + r.values.length, 0);
      setHistory((prev) => [
        {
          id: `${Date.now()}-${Math.random()}`,
          sql: trimmed,
          timestamp: Date.now(),
          durationMs: res[0]?.executionTimeMs ?? performance.now() - start,
          rowCount: totalReturned,
        },
        ...prev.slice(0, 29),
      ]);

      const nextSchema = readSchemaFromDb(db);
      setSchema(nextSchema);
      if (mutated) setIsDirty(true);
      setDataVersion((v) => v + 1);

      if (selectedObject && !nextSchema.some((s) => s.name === selectedObject)) {
        const fallback = nextSchema.find((s) => s.type === 'table' || s.type === 'view');
        setSelectedObject(fallback?.name ?? null);
      } else if (!selectedObject) {
        const first = nextSchema.find((s) => s.type === 'table' || s.type === 'view');
        if (first) setSelectedObject(first.name);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SQL execution failed.';
      setSqlError(msg);
      setSqlResults([]);
      setHistory((prev) => [
        {
          id: `${Date.now()}-${Math.random()}`,
          sql: trimmed,
          timestamp: Date.now(),
          durationMs: performance.now() - start,
          rowCount: 0,
          error: msg,
        },
        ...prev.slice(0, 29),
      ]);
    }
  };

  const handleQuickQuery = (query: string) => {
    setSqlText(query);
    setActiveTab('sql');
  };

  const handleExportDb = () => {
    if (!dbRef.current || !fileName) return;
    const bytes = dbRef.current.serialize();
    setFileSize(bytes.byteLength);
    setIsDirty(false);
    exportDatabaseBytes(bytes, fileName);
  };

  // Global drag & drop handlers
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget === e.target) {
      setIsDragging(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      await handleFile(file);
    }
  };

  const browsableTables = schema
    .filter((s) => s.type === 'table' || s.type === 'view')
    .map((s) => s.name);

  const selectedSchemaItem = schema.find((s) => s.name === selectedObject);
  const isSelectedEditableTable = selectedSchemaItem?.type === 'table';

  return (
    <div
      className="app-shell"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".sqlite,.db,.sqlite3,.db3"
        className="hidden-input"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (file) await handleFile(file);
          e.target.value = '';
        }}
      />

      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <DatabaseIcon size={18} className="brand-icon" />
            <span>SQLite Lens</span>
          </div>

          {fileName && (
            <div className="db-pill">
              <span className="db-pill-name">{fileName}</span>
              <span className="db-pill-size">{formatBytes(fileSize)}</span>
              {isDirty && <span className="dirty-badge">Modified</span>}
              <button
                type="button"
                className="icon-btn-tiny"
                onClick={handleCloseDb}
                title="Close database"
              >
                <X size={13} />
              </button>
            </div>
          )}
        </div>

        <div className="topbar-right">
          {fileName && (
            <>
              <div className="mode-tabs">
                <button
                  type="button"
                  className={`mode-tab ${activeTab === 'browse' ? 'active' : ''}`}
                  onClick={() => setActiveTab('browse')}
                >
                  <Table2 size={14} />
                  Browse
                </button>
                <button
                  type="button"
                  className={`mode-tab ${activeTab === 'sql' ? 'active' : ''}`}
                  onClick={() => setActiveTab('sql')}
                >
                  <Code2 size={14} />
                  SQL Query
                </button>
              </div>
              <button
                type="button"
                className={isDirty ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'}
                onClick={handleExportDb}
              >
                <Download size={14} />
                {isDirty ? 'Save .sqlite' : 'Export .sqlite'}
              </button>
            </>
          )}
          <button type="button" className="btn-secondary btn-sm" onClick={handleCreateNewDb}>
            <FilePlus2 size={14} />
            New DB
          </button>
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={() => fileInputRef.current?.click()}
          >
            <FolderOpen size={14} />
            Open File
          </button>
        </div>
      </header>

      {loadError && (
        <div className="global-error">
          <span>{loadError}</span>
          <button type="button" className="icon-btn-tiny" onClick={() => setLoadError(null)}>
            <X size={14} />
          </button>
        </div>
      )}

      {!fileName ? (
        <main className="landing-container">
          <div className="dropzone-card">
            <div className="dropzone-icon">
              <FileUp size={34} />
            </div>
            <h1>Open or Edit a SQLite Database in Your Browser</h1>
            <p>
              Runs 100% locally with a custom zero-dependency TypeScript SQLite3 binary reader,
              writer &amp; SQL engine. Edit cells, add rows, create tables, and export valid{' '}
              <code>.sqlite</code> files.
            </p>
            <div className="dropzone-actions">
              <button
                type="button"
                className="btn-primary"
                disabled={loading}
                onClick={() => fileInputRef.current?.click()}
              >
                <FolderOpen size={16} />
                {loading ? 'Opening...' : 'Choose .sqlite / .db File'}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading}
                onClick={() => handleLoadPublicDb('/northwind.db', 'northwind.db')}
              >
                <DatabaseIcon size={16} />
                Load Northwind (24 MB)
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading}
                onClick={() => handleLoadPublicDb('/test.sqlite', 'test.sqlite')}
              >
                <DatabaseIcon size={16} />
                Load Test DB (40 KB)
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading}
                onClick={handleCreateNewDb}
              >
                <FilePlus2 size={16} />
                New Empty DB
              </button>
            </div>
            <span className="dropzone-hint">
              Or drag and drop any <code>.sqlite</code>, <code>.db</code>, or <code>.sqlite3</code>{' '}
              file anywhere on this window.
            </span>
          </div>
        </main>
      ) : (
        <div className="workspace-body">
          <Sidebar
            schema={schema}
            selectedObject={selectedObject}
            onSelectObject={handleSelectObject}
            onQuickQuery={handleQuickQuery}
            onOpenCreateTable={() => setShowCreateTable(true)}
            onOpenCreateView={() => setViewModalState({ mode: 'create' })}
            onOpenAddColumn={(tbl) => setAddColumnTarget(tbl)}
            onOpenEditView={(item) =>
              setViewModalState({ mode: 'edit', name: item.name, sql: item.sql })
            }
            onDropTable={handleDropTable}
            onDropView={handleDropView}
          />
          <main className="main-content">
            {activeTab === 'browse' ? (
              <DataGrid
                result={browseResult}
                exportBaseName={selectedObject ?? 'table'}
                editable={isSelectedEditableTable}
                columnsMeta={selectedSchemaItem?.columns}
                onEditCell={handleEditCell}
                onDeleteRow={handleDeleteRow}
                onAddRowClick={() => setShowAddRow(true)}
                onEditViewSql={
                  selectedSchemaItem?.type === 'view'
                    ? () =>
                        setViewModalState({
                          mode: 'edit',
                          name: selectedSchemaItem.name,
                          sql: selectedSchemaItem.sql,
                        })
                    : undefined
                }
                totalRows={totalRows}
                page={page}
                pageSize={pageSize}
                onPageChange={setPage}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setPage(1);
                }}
                sortColumn={sortColumn}
                sortDirection={sortDirection}
                onSortChange={handleSortChange}
                searchTerm={searchTerm}
                onSearchChange={(term) => {
                  setSearchTerm(term);
                  setPage(1);
                }}
              />
            ) : (
              <SqlEditor
                sql={sqlText}
                onSqlChange={setSqlText}
                onRun={handleRunSql}
                results={sqlResults}
                error={sqlError}
                history={history}
                tableNames={browsableTables}
              />
            )}
          </main>
        </div>
      )}

      {showCreateTable && (
        <CreateTableModal
          onClose={() => setShowCreateTable(false)}
          onCreate={handleCreateTable}
        />
      )}

      {addColumnTarget && (
        <AddColumnModal
          tableName={addColumnTarget}
          onClose={() => setAddColumnTarget(null)}
          onAddColumn={handleAddColumn}
        />
      )}

      {showAddRow && selectedObject && selectedSchemaItem?.columns && (
        <AddRowModal
          tableName={selectedObject}
          columns={selectedSchemaItem.columns}
          onClose={() => setShowAddRow(false)}
          onInsertRow={handleInsertRow}
        />
      )}

      {viewModalState && (
        <ViewModal
          mode={viewModalState.mode}
          initialName={viewModalState.mode === 'edit' ? viewModalState.name : ''}
          initialFullSql={viewModalState.mode === 'edit' ? viewModalState.sql : null}
          defaultTable={schema.find((s) => s.type === 'table')?.name}
          onClose={() => setViewModalState(null)}
          onSave={handleSaveView}
          onOpenInEditor={handleQuickQuery}
        />
      )}

      {isDragging && (
        <div className="drag-overlay">
          <div className="drag-overlay-box">
            <FileUp size={36} />
            <span>Drop SQLite file to open</span>
          </div>
        </div>
      )}
    </div>
  );
}
export default App;
