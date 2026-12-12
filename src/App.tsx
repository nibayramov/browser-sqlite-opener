import { FileUp } from 'lucide-react';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { BrowseView } from './features/data-grid/BrowseView';
import { TopHeader } from './features/header/TopHeader';
import { LandingDropzone } from './features/landing/LandingDropzone';
import { ModalHost } from './features/schema-modals/ModalHost';
import { Sidebar } from './features/schema-sidebar/Sidebar';
import {
  extractDroppedFile,
  type LocalFileHandleLike,
} from './services/localFileSync';
import { useStore } from './stores/createStore';
import {
  closeDatabase,
  createNewDatabase,
  dbStore,
  dismissRecoverableSession,
  initRecoverableSession,
  openDatabaseFile,
  openPublicDatabase,
  pickAndOpenLocalDatabase,
  resumeRecoverableSession,
  saveOrExportDatabase,
} from './stores/dbStore';
import { closeAllModals, openCreateTableModal } from './stores/uiStore';
import {
  clearWorkspace,
  resetWorkspaceForSchema,
  workspaceStore,
} from './stores/workspaceStore';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { FsAccessBanner } from './ui/FsAccessBanner';
import { ToastContainer } from './ui/ToastContainer';

const loadSqlWorkbench = () =>
  import('./features/sql-workbench/SqlWorkbench').then((m) => ({
    default: m.SqlWorkbench,
  }));

const SqlWorkbench = lazy(loadSqlWorkbench);

/** Keeps Browse and SQL views alive via CSS visibility so switching modes is 0ms. */
const WorkspaceMain = memo(function WorkspaceMain() {
  const activeMode = useStore(workspaceStore, (s) => s.activeMode);
  const [sqlVisited, setSqlVisited] = useState(activeMode === 'sql');

  useEffect(() => {
    if (activeMode === 'sql' && !sqlVisited) {
      setSqlVisited(true);
    }
  }, [activeMode, sqlVisited]);

  return (
    <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className={
          activeMode === 'browse'
            ? 'flex min-h-0 min-w-0 flex-1 flex-col'
            : 'hidden'
        }
        aria-hidden={activeMode !== 'browse'}
      >
        <BrowseView />
      </div>

      {sqlVisited && (
        <div
          className={
            activeMode === 'sql'
              ? 'flex min-h-0 min-w-0 flex-1 flex-col'
              : 'hidden'
          }
          aria-hidden={activeMode !== 'sql'}
        >
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center p-6 text-xs text-text-muted">
                Loading SQL editor...
              </div>
            }
          >
            <SqlWorkbench />
          </Suspense>
        </div>
      )}
    </main>
  );
});

export function App() {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isDraggingRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);

  const hasOpenDb = useStore(dbStore, (s) => s.fileName !== null);

  useEffect(() => {
    void initRecoverableSession();
  }, []);

  useEffect(() => {
    if (!hasOpenDb) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveOrExportDatabase();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasOpenDb]);

  const handleOpenFile = useCallback(
    async (file: File, handle: LocalFileHandleLike | null = null) => {
      const ok = await openDatabaseFile(file, handle);
      if (ok) resetWorkspaceForSchema(dbStore.getState().schema);
    },
    [],
  );

  const handleChooseFile = useCallback(async () => {
    const result = await pickAndOpenLocalDatabase();
    if (result === 'opened') {
      resetWorkspaceForSchema(dbStore.getState().schema);
      return;
    }
    if (result === 'unsupported') {
      fileInputRef.current?.click();
    }
  }, []);

  const handleResumeSession = useCallback(async () => {
    const ok = await resumeRecoverableSession();
    if (ok) resetWorkspaceForSchema(dbStore.getState().schema);
  }, []);

  const handleLoadSample = useCallback(
    async (urlPath: string, name: string) => {
      const ok = await openPublicDatabase(urlPath, name);
      if (ok) resetWorkspaceForSchema(dbStore.getState().schema);
    },
    [],
  );

  const handleCreateNewDb = useCallback(async () => {
    const ok = await createNewDatabase();
    if (ok) {
      resetWorkspaceForSchema(dbStore.getState().schema);
      openCreateTableModal();
    }
  }, []);

  const handleCloseDb = useCallback(async () => {
    closeAllModals();
    await closeDatabase();
    clearWorkspace();
  }, []);

  const handlePrefetchSql = useCallback(() => {
    void loadSqlWorkbench();
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (!isDraggingRef.current) {
      isDraggingRef.current = true;
      setIsDragging(true);
    }
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (e.currentTarget === e.target && isDraggingRef.current) {
      isDraggingRef.current = false;
      setIsDragging(false);
    }
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      isDraggingRef.current = false;
      setIsDragging(false);
      const dropped = await extractDroppedFile(e.dataTransfer);
      if (dropped) {
        await handleOpenFile(dropped.file, dropped.handle);
      }
    },
    [handleOpenFile],
  );

  const handleDismissSession = useCallback(() => {
    void dismissRecoverableSession();
  }, []);

  return (
    <ErrorBoundary>
      <div
        role="application"
        aria-label="SQLite TS Workspace"
        className="relative flex h-full flex-col"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (file) await handleOpenFile(file, null);
            e.target.value = '';
          }}
        />

        <TopHeader
          onChooseFile={handleChooseFile}
          onCreateNewDb={handleCreateNewDb}
          onCloseDb={handleCloseDb}
          onPrefetchSql={handlePrefetchSql}
        />

        <FsAccessBanner />

        {!hasOpenDb ? (
          <LandingDropzone
            onChooseFile={handleChooseFile}
            onLoadSample={handleLoadSample}
            onCreateNewDb={handleCreateNewDb}
            onResumeSession={handleResumeSession}
            onDismissSession={handleDismissSession}
          />
        ) : (
          <div className="flex min-h-0 flex-1">
            <Sidebar />
            <WorkspaceMain />
          </div>
        )}

        <ModalHost />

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
