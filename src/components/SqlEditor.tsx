import { AlertCircle, Clock, Play, Sparkles } from 'lucide-react';
import type { QueryResult } from '../lib/sqlite/core/types';
import { DataGrid } from './DataGrid';

export interface QueryHistoryEntry {
  id: string;
  sql: string;
  timestamp: number;
  durationMs: number;
  rowCount: number;
  error?: string;
}

interface SqlEditorProps {
  sql: string;
  onSqlChange: (sql: string) => void;
  onRun: () => void;
  results: QueryResult[];
  error: string | null;
  history: QueryHistoryEntry[];
  tableNames: string[];
}

export function SqlEditor({
  sql,
  onSqlChange,
  onRun,
  results,
  error,
  history,
  tableNames,
}: SqlEditorProps) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      onRun();
    }
  };

  const firstTable = tableNames[0];

  const snippets = [
    {
      label: 'List schema',
      query: `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name;`,
    },
    {
      label: 'DB Header',
      query: `PRAGMA header;`,
    },
    ...(firstTable
      ? [
          {
            label: `Preview ${firstTable}`,
            query: `SELECT * FROM "${firstTable}" LIMIT 50;`,
          },
          {
            label: `Table info (${firstTable})`,
            query: `PRAGMA table_info("${firstTable}");`,
          },
        ]
      : []),
  ];

  return (
    <div className="sql-workspace">
      <div className="sql-editor-panel">
        <div className="sql-toolbar">
          <div className="sql-snippets">
            <Sparkles size={13} className="snippet-icon" />
            {snippets.map((s) => (
              <button
                key={s.label}
                type="button"
                className="chip-btn"
                onClick={() => onSqlChange(s.query)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <button type="button" className="btn-primary btn-sm" onClick={onRun}>
            <Play size={13} />
            Run Query (⌘/Ctrl + Enter)
          </button>
        </div>

        <textarea
          className="sql-textarea"
          value={sql}
          onChange={(e) => onSqlChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Write SQL here (SELECT, INSERT, UPDATE, DELETE, CREATE TABLE/VIEW, ALTER TABLE, DROP TABLE/VIEW, PRAGMA)..."
          spellCheck={false}
        />

        {error && (
          <div className="sql-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}
      </div>

      <div className="sql-bottom-split">
        <div className="sql-results-area">
          {results.length === 0 && !error ? (
            <div className="empty-grid">Run a query to see results here.</div>
          ) : (
            results.map((res, idx) => (
              <DataGrid key={idx} result={res} exportBaseName={`query_result_${idx + 1}`} />
            ))
          )}
        </div>

        {history.length > 0 && (
          <aside className="sql-history">
            <div className="sql-history-header">
              <Clock size={13} />
              <span>History</span>
            </div>
            <ul className="sql-history-list">
              {history.map((entry) => (
                <li
                  key={entry.id}
                  className={`history-item ${entry.error ? 'history-error' : ''}`}
                  onClick={() => onSqlChange(entry.sql)}
                  title={entry.sql}
                >
                  <code className="history-sql">{entry.sql}</code>
                  <div className="history-meta">
                    <span>{entry.durationMs.toFixed(1)} ms</span>
                    <span>{entry.error ? 'Error' : `${entry.rowCount} rows`}</span>
                  </div>
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>
    </div>
  );
}
