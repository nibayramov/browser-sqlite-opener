import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Code2,
  Database as DatabaseIcon,
  Download,
  FilePlus2,
  FileUp,
  FolderOpen,
  HardDrive,
  Link2,
  Moon,
  RefreshCw,
  Save,
  Sun,
  Table2,
  X,
} from 'lucide-react';
import { DataGrid } from './features/data-grid/DataGrid';
import { LandingDropzone } from './features/landing/LandingDropzone';
import { AddColumnModal } from './features/schema-modals/AddColumnModal';
import { AddRowModal } from './features/schema-modals/AddRowModal';
import { CreateTableModal } from './features/schema-modals/CreateTableModal';
import { ViewModal } from './features/schema-modals/ViewModal';
import { Sidebar } from './features/schema-sidebar/Sidebar';
import { SqlWorkbench } from './features/sql-workbench/SqlWorkbench';
import {
  extractDroppedFile,
  supportsFileSystemAccess,
  type LocalFileHandleLike,
} from './services/localFileSync';
import { formatBytes } from './services/sqlBuilder';
import { useStore } from './stores/createStore';
import {
  closeDatabase,
  createNewDatabase,
  dbStore,
  deleteRowInDb,
  dismissRecoverableSession,
  editCellInDb,
  exportCurrentDatabase,
  initRecoverableSession,
  openDatabaseFile,
  openPublicDatabase,
  pickAndOpenLocalDatabase,
  resumeRecoverableSession,
  saveOrExportDatabase,
  syncToLocalFileNow,
  toggleAutoSync,
} from './stores/dbStore';
import {
  clearWorkspace,
  refreshBrowsePage,
  resetWorkspaceForSchema,
  setActiveMode,
  setBrowsePage,
  setBrowsePageSize,
  setBrowseSearchTerm,
  toggleSortColumn,
  workspaceStore,
} from './stores/workspaceStore';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { FsAccessBanner } from './ui/FsAccessBanner';
import { ToastContainer } from './ui/ToastContainer';

const THEME_STORAGE_KEY = 'sqlite-lens-theme';

function getInitialTheme(): 'dark' | 'light' {
  if (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light') {
    return 'light';
  }
  return 'dark';
}

export function App() {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>(getInitialTheme);

  const toggleTheme = () => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage errors in restricted contexts
      }
      return next;
    });
  };

  // Modal state
  const [showCreateTable, setShowCreateTable] = useState(false);
  const [addColumnTarget, setAddColumnTarget] = useState<string | null>(null);
  const [showAddRow, setShowAddRow] = useState(false);
  const [viewModalState, setViewModalState] = useState<
    { mode: 'create' } | { mode: 'edit'; name: string; sql: string | null } | null
  >(null);

  // DB store slices
  const fileName = useStore(dbStore, (s) => s.fileName);
  const fileSize = useStore(dbStore, (s) => s.fileSize);
  const isDirty = useStore(dbStore, (s) => s.isDirty);
  const schema = useStore(dbStore, (s) => s.schema);
  const mutationVersion = useStore(dbStore, (s) => s.mutationVersion);
  const storageMode = useStore(dbStore, (s) => s.storageMode);
  const syncStatus = useStore(dbStore, (s) => s.syncStatus);
  const syncProgress = useStore(dbStore, (s) => s.syncProgress);
  const syncError = useStore(dbStore, (s) => s.syncError);
  const hasLocalFileHandle = useStore(dbStore, (s) => s.hasLocalFileHandle);
  const autoSync = useStore(dbStore, (s) => s.autoSync);
  const pendingEditCount = useStore(dbStore, (s) => s.pendingEditCount);

  // Workspace store slices
  const activeMode = useStore(workspaceStore, (s) => s.activeMode);
  const selectedObject = useStore(workspaceStore, (s) => s.selectedObject);
  const browseResult = useStore(workspaceStore, (s) => s.browseResult);
  const totalRows = useStore(workspaceStore, (s) => s.totalRows);
  const page = useStore(workspaceStore, (s) => s.page);
  const pageSize = useStore(workspaceStore, (s) => s.pageSize);
  const sortColumn = useStore(workspaceStore, (s) => s.sortColumn);
  const sortDirection = useStore(workspaceStore, (s) => s.sortDirection);
  const searchTerm = useStore(workspaceStore, (s) => s.searchTerm);

  const fsAccessSupported = supportsFileSystemAccess();

  useEffect(() => {
    void initRecoverableSession();
  }, []);

  useEffect(() => {
    if (!fileName || !selectedObject) return;
    void refreshBrowsePage();
  }, [fileName, selectedObject, page, pageSize, sortColumn, sortDirection, searchTerm, mutationVersion]);

  useEffect(() => {
    if (!fileName) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveOrExportDatabase();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fileName]);

  const handleOpenFile = async (file: File, handle: LocalFileHandleLike | null = null) => {
    const ok = await openDatabaseFile(file, handle);
    if (ok) resetWorkspaceForSchema(dbStore.getState().schema);
  };

  const handleChooseFile = async () => {
    const result = await pickAndOpenLocalDatabase();
    if (result === 'opened') {
      resetWorkspaceForSchema(dbStore.getState().schema);
      return;
    }
    if (result === 'unsupported') {
      fileInputRef.current?.click();
    }
  };

  const handleResumeSession = async () => {
    const ok = await resumeRecoverableSession();
    if (ok) resetWorkspaceForSchema(dbStore.getState().schema);
  };

  const handleLoadSample = async (urlPath: string, name: string) => {
    const ok = await openPublicDatabase(urlPath, name);
    if (ok) resetWorkspaceForSchema(dbStore.getState().schema);
  };

  const handleCreateNewDb = async () => {
    const ok = await createNewDatabase();
    if (ok) {
      resetWorkspaceForSchema(dbStore.getState().schema);
      setShowCreateTable(true);
    }
  };

  const handleCloseDb = async () => {
    await closeDatabase();
    clearWorkspace();
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const dropped = await extractDroppedFile(e.dataTransfer);
    if (dropped) {
      await handleOpenFile(dropped.file, dropped.handle);
    }
  };

  const browsableTables = schema
    .filter((s) => s.type === 'table' || s.type === 'view')
    .map((s) => s.name);

  const selectedSchemaItem = schema.find((s) => s.name === selectedObject);
  const isSelectedEditableTable = selectedSchemaItem?.type === 'table';

  return (
    <ErrorBoundary>
      <div
        className="relative flex h-full flex-col"
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setIsDragging(false);
        }}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".sqlite,.db,.sqlite3,.db3"
          className="hidden"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (file) await handleOpenFile(file, null);
            e.target.value = '';
          }}
        />

        <header className="flex h-12 shrink-0 items-center justify-between border-b border-border bg-bg-elevated px-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold tracking-tight">
              <DatabaseIcon size={18} className="text-accent" />
              <span>SQLite Lens</span>
            </div>

            {fileName && (
              <div className="flex items-center gap-2 rounded-md border border-border bg-bg px-2.5 py-1 text-xs">
                <span className="font-mono font-medium text-text">{fileName}</span>
                <span className="font-mono text-[11px] tabular-nums text-text-muted">
                  {formatBytes(fileSize)}
                </span>

                {hasLocalFileHandle ? (
                  syncStatus === 'saving' ? (
                    <span className="status-pill border-accent-border bg-accent-soft text-accent">
                      <RefreshCw size={11} className="animate-spin" />
                      {syncProgress !== null ? `Syncing ${syncProgress}%` : 'Syncing'}
                    </span>
                  ) : syncStatus === 'error' ? (
                    <button
                      type="button"
                      onClick={() => void syncToLocalFileNow({ requestPermission: true })}
                      title={syncError ?? 'Click to retry syncing to local file'}
                      className="status-pill cursor-pointer border-danger-border bg-danger-bg text-danger transition-opacity hover:opacity-85"
                    >
                      Sync error · Retry
                    </button>
                  ) : syncStatus === 'unsynced' || isDirty ? (
                    <span
                      className="status-pill border-warning-border bg-warning-bg text-warning"
                      title="Edits are saved instantly in OPFS. Press Cmd/Ctrl+S or click Sync Now to flush to disk."
                    >
                      {pendingEditCount > 0
                        ? `OPFS saved · ${pendingEditCount} unsynced`
                        : 'OPFS · Unsynced'}
                    </span>
                  ) : (
                    <span
                      className="status-pill border-success-border bg-success-bg text-success"
                      title="Live edits persist in OPFS and auto-sync to your local file"
                    >
                      <CheckCircle2 size={11} />
                      Synced to disk
                    </span>
                  )
                ) : (
                  <>
                    {storageMode === 'opfs' && (
                      <span
                        className="status-pill border-accent-border bg-accent-soft text-accent"
                        title="Saved live in browser OPFS (sandboxed storage)"
                      >
                        <HardDrive size={11} />
                        OPFS
                      </span>
                    )}
                    {isDirty && (
                      <span className="status-pill border-warning-border bg-warning-bg text-warning">
                        Modified
                      </span>
                    )}
                  </>
                )}

                <button
                  type="button"
                  className="icon-btn-tiny"
                  onClick={() => void handleCloseDb()}
                  title="Close database"
                  aria-label="Close database"
                >
                  <X size={13} />
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {fileName && (
              <>
                <div
                  className="flex rounded-md border border-border bg-bg-inset p-0.5"
                  role="tablist"
                  aria-label="Workspace mode"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMode === 'browse'}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent ${
                      activeMode === 'browse'
                        ? 'border border-border bg-bg-elevated text-text shadow-xs'
                        : 'border border-transparent bg-transparent text-text-muted hover:text-text'
                    }`}
                    onClick={() => setActiveMode('browse')}
                  >
                    <Table2 size={14} />
                    Browse
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMode === 'sql'}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent ${
                      activeMode === 'sql'
                        ? 'border border-border bg-bg-elevated text-text shadow-xs'
                        : 'border border-transparent bg-transparent text-text-muted hover:text-text'
                    }`}
                    onClick={() => setActiveMode('sql')}
                  >
                    <Code2 size={14} />
                    SQL Query
                  </button>
                </div>

                {hasLocalFileHandle && (
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={toggleAutoSync}
                    title={
                      autoSync
                        ? 'Auto-sync to local file is ON (click to pause)'
                        : 'Auto-sync to local file is OFF (click to enable)'
                    }
                  >
                    <RefreshCw size={13} className={autoSync ? 'text-success' : 'text-text-muted'} />
                    {autoSync ? 'Auto-sync: On' : 'Auto-sync: Off'}
                  </button>
                )}

                <button
                  type="button"
                  className={isDirty ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'}
                  onClick={() => void saveOrExportDatabase()}
                  title={
                    hasLocalFileHandle
                      ? 'Flush changes to linked local file (Ctrl/Cmd+S)'
                      : fsAccessSupported
                        ? 'Link a local .sqlite file on disk for live sync (Ctrl/Cmd+S)'
                        : 'Download .sqlite copy (Ctrl/Cmd+S)'
                  }
                >
                  {hasLocalFileHandle ? (
                    <>
                      <Save size={14} />
                      Sync Now
                    </>
                  ) : fsAccessSupported ? (
                    <>
                      <Link2 size={14} />
                      Link Local File
                    </>
                  ) : (
                    <>
                      <Download size={14} />
                      {isDirty ? 'Save .sqlite' : 'Export .sqlite'}
                    </>
                  )}
                </button>

                {(hasLocalFileHandle || fsAccessSupported) && (
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => void exportCurrentDatabase()}
                    title="Download a standalone copy"
                  >
                    <Download size={14} />
                  </button>
                )}
              </>
            )}
            <button type="button" className="btn-secondary btn-sm" onClick={handleCreateNewDb}>
              <FilePlus2 size={14} />
              New DB
            </button>
            <button
              type="button"
              className="btn-primary btn-sm"
              onClick={() => void handleChooseFile()}
            >
              <FolderOpen size={14} />
              Open File
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm px-2"
              onClick={toggleTheme}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
          </div>
        </header>

        <FsAccessBanner />

        {!fileName ? (
          <LandingDropzone
            onChooseFile={() => void handleChooseFile()}
            onLoadSample={handleLoadSample}
            onCreateNewDb={handleCreateNewDb}
            onResumeSession={() => void handleResumeSession()}
            onDismissSession={() => void dismissRecoverableSession()}
          />
        ) : (
          <div className="flex min-h-0 flex-1">
            <Sidebar
              schema={schema}
              selectedObject={selectedObject}
              onOpenCreateTable={() => setShowCreateTable(true)}
              onOpenCreateView={() => setViewModalState({ mode: 'create' })}
              onOpenAddColumn={(tbl) => setAddColumnTarget(tbl)}
              onOpenEditView={(item) =>
                setViewModalState({ mode: 'edit', name: item.name, sql: item.sql })
              }
            />
            <main className="flex min-h-0 min-w-0 flex-1 flex-col">
              {activeMode === 'browse' ? (
                <DataGrid
                  result={browseResult}
                  exportBaseName={selectedObject ?? 'table'}
                  editable={isSelectedEditableTable}
                  columnsMeta={selectedSchemaItem?.columns}
                  onEditCell={(rowIndex, colIndex, newValue) => {
                    const pageIdx = browseResult?.rowIndices
                      ? browseResult.rowIndices.indexOf(rowIndex)
                      : rowIndex;
                    const row = pageIdx >= 0 ? browseResult?.values[pageIdx] : undefined;
                    if (!selectedObject || !selectedSchemaItem?.columns || !row) return;
                    return editCellInDb({
                      tableName: selectedObject,
                      columns: selectedSchemaItem.columns,
                      row,
                      colIndex,
                      newValue,
                    });
                  }}
                  onDeleteRow={(rowIndex) => {
                    const pageIdx = browseResult?.rowIndices
                      ? browseResult.rowIndices.indexOf(rowIndex)
                      : rowIndex;
                    const row = pageIdx >= 0 ? browseResult?.values[pageIdx] : undefined;
                    if (!selectedObject || !selectedSchemaItem?.columns || !row) return;
                    return deleteRowInDb({
                      tableName: selectedObject,
                      columns: selectedSchemaItem.columns,
                      row,
                    });
                  }}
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
                  onPageChange={setBrowsePage}
                  onPageSizeChange={setBrowsePageSize}
                  sortColumn={sortColumn}
                  sortDirection={sortDirection}
                  onSortChange={toggleSortColumn}
                  searchTerm={searchTerm}
                  onSearchChange={setBrowseSearchTerm}
                />
              ) : (
                <SqlWorkbench tableNames={browsableTables} />
              )}
            </main>
          </div>
        )}

        {showCreateTable && <CreateTableModal onClose={() => setShowCreateTable(false)} />}

        {addColumnTarget && (
          <AddColumnModal
            tableName={addColumnTarget}
            onClose={() => setAddColumnTarget(null)}
          />
        )}

        {showAddRow && selectedObject && selectedSchemaItem?.columns && (
          <AddRowModal
            tableName={selectedObject}
            columns={selectedSchemaItem.columns}
            onClose={() => setShowAddRow(false)}
          />
        )}

        {viewModalState && (
          <ViewModal
            mode={viewModalState.mode}
            initialName={viewModalState.mode === 'edit' ? viewModalState.name : ''}
            initialFullSql={viewModalState.mode === 'edit' ? viewModalState.sql : null}
            defaultTable={schema.find((s) => s.type === 'table')?.name}
            onClose={() => setViewModalState(null)}
          />
        )}

        {isDragging && (
          <div className="pointer-events-none fixed inset-0 z-[100] flex items-center justify-center bg-bg/85">
            <div className="flex flex-col items-center gap-3 rounded-[14px] border-2 border-dashed border-accent bg-bg-elevated px-12 py-9 text-base font-semibold text-accent">
              <FileUp size={36} />
              <span>Drop SQLite file to open</span>
            </div>
          </div>
        )}

        <ToastContainer />
      </div>
    </ErrorBoundary>
  );
}

export default App;
