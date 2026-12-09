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
import { SqlEditor } from './components/SqlEditor';
import { AddColumnModal, AddRowModal, CreateTableModal, ViewModal } from './components/TableModals';
import { exportDatabaseBytes } from './lib/exportUtils';
import {
  createEmptyDatabase,
  executeSql,
  openDatabaseFromBytes,
  queryTablePage,
  readSchema,
  type SqliteDatabase,
} from './lib/sqlite/sqliteEngine';
import type {
  CellValue,
  NewColumnDraft,
  QueryResult,
  SchemaItem,
} from './lib/sqlite/core/types';
import type { QueryHistoryEntry } from './types/sqlite';

type ActiveTab = 'browse' | 'sql';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function App() {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dbRef = useRef<SqliteDatabase | null>(null);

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

  const syncFromDb = useCallback((db: SqliteDatabase) => {
    setSchema(readSchema(db));
    setIsDirty(db.isDirty);
    setDataVersion((v) => v + 1);
  }, []);

  const mountDatabase = useCallback((nextDb: SqliteDatabase, name: string, byteLength: number) => {
    const nextSchema = readSchema(nextDb);

    if (dbRef.current) {
      dbRef.current.close();
    }
    dbRef.current = nextDb;

    setFileName(name);
    setFileSize(byteLength);
    setIsDirty(nextDb.isDirty);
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
        const nextDb = await openDatabaseFromBytes(bytes);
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
    const emptyDb = createEmptyDatabase();
    mountDatabase(emptyDb, 'untitled.sqlite', emptyDb.exportBytes().byteLength);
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
      const { result, totalRows: total } = queryTablePage(db, selectedObject, {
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

  // Direct table/row/cell mutation handlers
  const handleCreateTable = (tableName: string, columns: NewColumnDraft[]) => {
    const db = dbRef.current;
    if (!db) return;
    db.createTable(tableName, columns);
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
    db.addColumn(tableName, column);
    syncFromDb(db);
  };

  const handleDropTable = (tableName: string) => {
    const db = dbRef.current;
    if (!db) return;
    try {
      db.dropTable(tableName);
      const nextSchema = readSchema(db);
      setSchema(nextSchema);
      setIsDirty(db.isDirty);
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
    if (viewModalState?.mode === 'edit') {
      db.updateView(viewModalState.name, name, selectSql);
      syncFromDb(db);
      if (selectedObject === viewModalState.name) {
        setSelectedObject(name);
      }
    } else {
      db.createView(name, selectSql);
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
      db.dropView(viewName);
      const nextSchema = readSchema(db);
      setSchema(nextSchema);
      setIsDirty(db.isDirty);
      setDataVersion((v) => v + 1);

      if (selectedObject === viewName) {
        const fallback = nextSchema.find((s) => s.type === 'table' || s.type === 'view');
        setSelectedObject(fallback?.name ?? null);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to drop view.');
    }
  };

  const handleEditCell = (originalRowIndex: number, colIndex: number, newValue: CellValue) => {
    const db = dbRef.current;
    if (!db || !selectedObject) return;
    try {
      db.updateCell(selectedObject, originalRowIndex, colIndex, newValue);
      syncFromDb(db);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to update cell.');
    }
  };

  const handleInsertRow = (values: CellValue[]) => {
    const db = dbRef.current;
    if (!db || !selectedObject) return;
    db.insertRow(selectedObject, values);
    syncFromDb(db);
  };

  const handleDeleteRow = (originalRowIndex: number) => {
    const db = dbRef.current;
    if (!db || !selectedObject) return;
    try {
      db.deleteRow(selectedObject, originalRowIndex);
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
      const res = executeSql(db, trimmed);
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

      const nextSchema = readSchema(db);
      setSchema(nextSchema);
      setIsDirty(db.isDirty);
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
    const bytes = dbRef.current.exportBytes();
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
