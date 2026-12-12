import { memo } from 'react';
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

const SAMPLE_DATABASES = [
  {
    name: 'northwind.db',
    title: 'Northwind',
    size: '24 MB',
    description: 'Classic retail orders, customers, and products schema',
    path: '/northwind.db',
  },
  {
    name: 'AllPrintings.sqlite',
    title: 'MTG AllPrintings',
    size: '694 MB',
    description: 'Large dataset stress test for B-Tree pagination',
    path: '/AllPrintings.sqlite',
  },
] as const;

export const LandingDropzone = memo(function LandingDropzone({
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
      <div className="flex w-full max-w-[560px] flex-col items-center gap-4 rounded-xl border border-dashed border-border-strong bg-bg-elevated px-8 py-9 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-xl border border-accent-border bg-accent-soft text-accent">
          <FileUp size={28} />
        </div>

        <div className="flex flex-col gap-1.5">
          <h1 className="m-0 text-lg font-semibold tracking-tight text-text">
            Open or Edit a SQLite Database in Your Browser
          </h1>
          <p className="m-0 max-w-[440px] text-[13px] leading-relaxed text-text-muted">
            Runs 100% locally in a Web Worker with OPFS persistence and live File System Access sync
            back to your local <code>.sqlite</code> file.
          </p>
        </div>

        {recoverableSession && (
          <div className="flex w-full items-center justify-between gap-3 rounded-lg border border-accent-border bg-accent-soft px-3.5 py-2.5 text-left text-xs">
            <div className="flex min-w-0 items-center gap-2.5">
              <HardDrive size={16} className="shrink-0 text-accent" />
              <div className="min-w-0">
                <div className="truncate font-mono font-semibold text-text">
                  {recoverableSession.fileName}
                </div>
                <div className="tabular-nums text-text-muted">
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
                aria-label="Discard saved OPFS session"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap justify-center gap-2.5">
          <button
            type="button"
            className="btn-primary"
            disabled={loading}
            onClick={onChooseFile}
          >
            <FolderOpen size={15} />
            {loading ? 'Opening...' : 'Choose .sqlite / .db File'}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={onCreateNewDb}
          >
            <FilePlus2 size={15} />
            New Empty DB
          </button>
        </div>

        <div className="mt-1 flex w-full flex-col gap-2 border-t border-border pt-4 text-left">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
            Or try a sample database
          </span>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {SAMPLE_DATABASES.map((sample) => (
              <button
                key={sample.name}
                type="button"
                disabled={loading}
                onClick={() => onLoadSample(sample.path, sample.name)}
                className="group flex cursor-pointer flex-col gap-1 rounded-lg border border-border bg-bg p-3 text-left transition-colors hover:border-accent-border hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-text">
                    <DatabaseIcon size={13} className="text-accent" />
                    {sample.title}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums text-text-muted">
                    {sample.size}
                  </span>
                </div>
                <span className="text-[11px] leading-snug text-text-muted">
                  {sample.description}
                </span>
              </button>
            ))}
          </div>
        </div>

        <span className="text-[11px] text-text-subtle">
          Drag and drop any <code>.sqlite</code>, <code>.db</code>, or <code>.sqlite3</code> file
          anywhere on this window.
        </span>
      </div>
    </main>
  );
});
