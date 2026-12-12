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
    <main className="landing-container">
      <div className="dropzone-card">
        <div className="dropzone-icon">
          <FileUp size={34} />
        </div>
        <h1>Open or Edit a SQLite Database in Your Browser</h1>
        <p>
          Runs 100% locally in a Web Worker with a custom zero-dependency TypeScript SQLite3 binary
          reader, writer &amp; SQL engine. Edit cells, add rows, create tables, and export valid{' '}
          <code>.sqlite</code> files.
        </p>
        <div className="dropzone-actions">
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
        <span className="dropzone-hint">
          Or drag and drop any <code>.sqlite</code>, <code>.db</code>, or <code>.sqlite3</code> file
          anywhere on this window.
        </span>
      </div>
    </main>
  );
}
