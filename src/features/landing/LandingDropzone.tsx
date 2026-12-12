import { Database as DatabaseIcon, FilePlus2, FileUp, FolderOpen } from 'lucide-react';
import { useStore } from '../../stores/createStore';
import { dbStore } from '../../stores/dbStore';

interface LandingDropzoneProps {
  onChooseFile: () => void;
  onLoadSample: (urlPath: string, name: string) => void;
  onCreateNewDb: () => void;
}

export function LandingDropzone({
  onChooseFile,
  onLoadSample,
  onCreateNewDb,
}: LandingDropzoneProps) {
  const loading = useStore(dbStore, (s) => s.loading);

  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <div className="flex w-full max-w-[520px] flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-bg-elevated px-8 py-10 text-center">
        <div className="mb-1 flex h-16 w-16 items-center justify-center rounded-[14px] bg-accent/12 text-accent">
          <FileUp size={34} />
        </div>
        <h1 className="m-0 text-lg font-semibold">
          Open or Edit a SQLite Database in Your Browser
        </h1>
        <p className="m-0 leading-relaxed text-text-muted">
          Runs 100% locally in a Web Worker with a custom zero-dependency TypeScript SQLite3 binary
          reader, writer &amp; SQL engine. Edit cells, add rows, create tables, and export valid{' '}
          <code>.sqlite</code> files.
        </p>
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
