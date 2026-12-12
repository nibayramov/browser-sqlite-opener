import {
  CheckCircle2,
  Code2,
  Database as DatabaseIcon,
  Download,
  FilePlus2,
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
import { memo, useCallback, useState } from 'react';
import { supportsFileSystemAccess } from '../../services/localFileSync';
import { formatBytes } from '../../services/sqlBuilder';
import { useStore } from '../../stores/createStore';
import {
  dbStore,
  exportCurrentDatabase,
  saveOrExportDatabase,
  syncToLocalFileNow,
  toggleAutoSync,
} from '../../stores/dbStore';
import { setActiveMode, workspaceStore } from '../../stores/workspaceStore';

const THEME_STORAGE_KEY = 'sqlite-lens-theme';
const FS_ACCESS_SUPPORTED = supportsFileSystemAccess();

function getInitialTheme(): 'dark' | 'light' {
  if (
    typeof document !== 'undefined' &&
    document.documentElement.dataset.theme === 'light'
  ) {
    return 'light';
  }
  return 'dark';
}

/** Isolated status badge so syncProgress ticks (0..100%) only re-render this small pill. */
const SyncStatusPill = memo(function SyncStatusPill() {
  const hasLocalFileHandle = useStore(dbStore, (s) => s.hasLocalFileHandle);
  const syncStatus = useStore(dbStore, (s) => s.syncStatus);
  const syncProgress = useStore(dbStore, (s) => s.syncProgress);
  const syncError = useStore(dbStore, (s) => s.syncError);
  const isDirty = useStore(dbStore, (s) => s.isDirty);
  const pendingEditCount = useStore(dbStore, (s) => s.pendingEditCount);
  const storageMode = useStore(dbStore, (s) => s.storageMode);

  if (hasLocalFileHandle) {
    if (syncStatus === 'saving') {
      return (
        <span className="status-pill border-accent-border bg-accent-soft text-accent">
          <RefreshCw size={11} className="animate-spin" />
          {syncProgress !== null ? `Syncing ${syncProgress}%` : 'Syncing'}
        </span>
      );
    }
    if (syncStatus === 'error') {
      return (
        <button
          type="button"
          onClick={() => void syncToLocalFileNow({ requestPermission: true })}
          title={syncError ?? 'Click to retry syncing to local file'}
          className="status-pill cursor-pointer border-danger-border bg-danger-bg text-danger transition-opacity hover:opacity-85"
        >
          Sync error · Retry
        </button>
      );
    }
    if (syncStatus === 'unsynced' || isDirty) {
      return (
        <span
          className="status-pill border-warning-border bg-warning-bg text-warning"
          title="Edits are saved instantly in OPFS. Press Cmd/Ctrl+S or click Sync Now to flush to disk."
        >
          {pendingEditCount > 0
            ? `OPFS saved · ${pendingEditCount} unsynced`
            : 'OPFS · Unsynced'}
        </span>
      );
    }
    return (
      <span
        className="status-pill border-success-border bg-success-bg text-success"
        title="Live edits persist in OPFS and auto-sync to your local file"
      >
        <CheckCircle2 size={11} />
        Synced to disk
      </span>
    );
  }

  return (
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
  );
});

const ModeTabs = memo(function ModeTabs({
  onPrefetchSql,
}: {
  onPrefetchSql: () => void;
}) {
  const activeMode = useStore(workspaceStore, (s) => s.activeMode);

  return (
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
        onMouseEnter={onPrefetchSql}
        onFocus={onPrefetchSql}
        onClick={() => setActiveMode('sql')}
      >
        <Code2 size={14} />
        SQL Query
      </button>
    </div>
  );
});

const SaveControls = memo(function SaveControls() {
  const hasLocalFileHandle = useStore(dbStore, (s) => s.hasLocalFileHandle);
  const autoSync = useStore(dbStore, (s) => s.autoSync);
  const isDirty = useStore(dbStore, (s) => s.isDirty);

  return (
    <>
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
          <RefreshCw
            size={13}
            className={autoSync ? 'text-success' : 'text-text-muted'}
          />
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
            : FS_ACCESS_SUPPORTED
              ? 'Link a local .sqlite file on disk for live sync (Ctrl/Cmd+S)'
              : 'Download .sqlite copy (Ctrl/Cmd+S)'
        }
      >
        {hasLocalFileHandle ? (
          <>
            <Save size={14} />
            Sync Now
          </>
        ) : FS_ACCESS_SUPPORTED ? (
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

      {(hasLocalFileHandle || FS_ACCESS_SUPPORTED) && (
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
  );
});

const ThemeToggle = memo(function ThemeToggle() {
  const [theme, setTheme] = useState<'dark' | 'light'>(getInitialTheme);

  const toggleTheme = useCallback(() => {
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
  }, []);

  return (
    <button
      type="button"
      className="btn-secondary btn-sm px-2"
      onClick={toggleTheme}
      title={
        theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
      }
      aria-label={
        theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
      }
    >
      {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
    </button>
  );
});

interface TopHeaderProps {
  onChooseFile: () => void;
  onCreateNewDb: () => void;
  onCloseDb: () => void;
  onPrefetchSql: () => void;
}

export const TopHeader = memo(function TopHeader({
  onChooseFile,
  onCreateNewDb,
  onCloseDb,
  onPrefetchSql,
}: TopHeaderProps) {
  const fileName = useStore(dbStore, (s) => s.fileName);
  const fileSize = useStore(dbStore, (s) => s.fileSize);

  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-border bg-bg-elevated px-3.5">
      <div className="flex items-center gap-2.5">
        <div
          className="flex select-none items-center gap-2 text-sm font-semibold tracking-tight"
          title="Powered by sqlite-ts-engine"
        >
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-accent-border bg-accent-soft text-accent">
            <DatabaseIcon size={14} />
          </span>
          <span className="flex items-baseline gap-1">
            <span className="text-text">SQLite</span>
            <span className="rounded bg-bg-subtle px-1 py-0.5 font-mono text-[10px] font-semibold leading-none tracking-normal text-accent">
              TS
            </span>
          </span>
        </div>

        {fileName && (
          <div className="flex items-center gap-2 rounded-md border border-border bg-bg px-2.5 py-1 text-xs">
            <span className="font-mono font-medium text-text">{fileName}</span>
            <span className="font-mono text-[11px] tabular-nums text-text-muted">
              {formatBytes(fileSize)}
            </span>

            <SyncStatusPill />

            <button
              type="button"
              className="icon-btn-tiny"
              onClick={onCloseDb}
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
            <ModeTabs onPrefetchSql={onPrefetchSql} />
            <SaveControls />
          </>
        )}
        <button
          type="button"
          className="btn-secondary btn-sm"
          onClick={onCreateNewDb}
        >
          <FilePlus2 size={14} />
          New DB
        </button>
        <button
          type="button"
          className="btn-primary btn-sm"
          onClick={onChooseFile}
        >
          <FolderOpen size={14} />
          Open File
        </button>
        <ThemeToggle />
      </div>
    </header>
  );
});
