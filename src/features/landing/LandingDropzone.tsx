import {
  Database as DatabaseIcon,
  FilePlus2,
  FileUp,
  FolderOpen,
  HardDrive,
  RotateCcw,
  X,
} from 'lucide-react';
import { formatBytes } from '../../services/sqlBuilder';
import { useStore } from '../../stores/createStore';
import { dbStore } from '../../stores/dbStore';

interface LandingDropzoneProps {
  onChooseFile: () => void;
  onLoadSample: (urlPath: string, name: string) => void;
  onCreateNewDb: () => void;
  onResumeSession: () => void;
  onDismissSession: () => void;
}

export function LandingDropzone({
  onChooseFile,
  onLoadSample,
  onCreateNewDb,
  onResumeSession,
  onDismissSession,
}: LandingDropzoneProps) {
  const loading = useStore(dbStore, (s) => s.loading);
  const recoverableSession = useStore(dbStore, (s) => s.recoverableSession);

  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <div className="flex w-full max-w-[540px] flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-bg-elevated px-8 py-10 text-center">
        <div className="mb-1 flex h-16 w-16 items-center justify-center rounded-[14px] bg-accent/12 text-accent">
          <FileUp size={34} />
        </div>
        <h1 className="m-0 text-lg font-semibold">
          Open or Edit a SQLite Database in Your Browser
        </h1>
        <p className="m-0 leading-relaxed text-text-muted">
          Runs 100% locally in a Web Worker with OPFS persistence and live File System Access sync
          back to your local <code>.sqlite</code> file.
        </p>

        {recoverableSession && (
          <div className="mt-1 flex w-full items-center justify-between gap-3 rounded-lg border border-accent/35 bg-accent/10 px-3.5 py-2.5 text-left text-xs">
            <div className="flex min-w-0 items-center gap-2.5">
              <HardDrive size={16} className="shrink-0 text-accent" />
              <div className="min-w-0">
                <div className="truncate font-mono font-semibold text-text">
                  {recoverableSession.fileName}
                </div>
                <div className="text-text-muted">
                  Saved in OPFS · {formatBytes(recoverableSession.fileSize)}
                  {recoverableSession.hasHandle ? ' · Local file linked' : ''}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={loading}
                onClick={onResumeSession}
              >
                <RotateCcw size={13} />
                Resume
              </button>
              <button
                type="button"
                className="icon-btn-tiny"
                onClick={onDismissSession}
                title="Discard saved OPFS session"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}

        <div className="mt-2 flex flex-wrap justify-center gap-2.5">
          <button
            type="button"
            className="btn-primary"
            disabled={loading}
            onClick={onChooseFile}
          >
            <FolderOpen size={16} />
            {loading ? 'Opening...' : 'Choose .sqlite / .db File'}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={() => onLoadSample('/northwind.db', 'northwind.db')}
          >
            <DatabaseIcon size={16} />
            Load Northwind (24 MB)
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={() => onLoadSample('/AllPrintings.sqlite', 'AllPrintings.sqlite')}
          >
            <DatabaseIcon size={16} />
            Load MTG AllPrintings (694 MB)
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={onCreateNewDb}
          >
            <FilePlus2 size={16} />
            New Empty DB
          </button>
        </div>
        <span className="mt-1.5 text-xs text-text-muted">
          Or drag and drop any <code>.sqlite</code>, <code>.db</code>, or <code>.sqlite3</code> file
          anywhere on this window.
        </span>
      </div>
    </main>
  );
}
