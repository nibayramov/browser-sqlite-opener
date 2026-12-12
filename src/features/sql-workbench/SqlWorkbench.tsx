import { AlertCircle, Clock, Play, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { useStore } from '../../stores/createStore';
import { dbStore } from '../../stores/dbStore';
import {
  addSqlTab,
  clearQueryHistory,
  closeSqlTab,
  runActiveSql,
  selectSqlTab,
  updateActiveSqlText,
  workspaceStore,
} from '../../stores/workspaceStore';
import { DataGrid } from '../data-grid/DataGrid';
import { SqlCodeEditor } from './SqlCodeEditor';

interface SqlWorkbenchProps {
  tableNames: string[];
}

export function SqlWorkbench({ tableNames }: SqlWorkbenchProps) {
  const schema = useStore(dbStore, (s) => s.schema);
  const sqlTabs = useStore(workspaceStore, (s) => s.sqlTabs);
  const activeSqlTabId = useStore(workspaceStore, (s) => s.activeSqlTabId);
  const sqlRunning = useStore(workspaceStore, (s) => s.sqlRunning);
  const history = useStore(workspaceStore, (s) => s.history);

  const activeTab = sqlTabs.find((t) => t.id === activeSqlTabId) ?? sqlTabs[0];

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
      <div className="sql-tabs-bar">
        <div className="sql-tabs-list">
          {sqlTabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                className={`sql-tab ${isActive ? 'active' : ''}`}
                onClick={() => selectSqlTab(tab.id)}
              >
                <span>{tab.title}</span>
                {sqlTabs.length > 1 && (
                  <button
                    type="button"
                    className="icon-btn-tiny"
                    aria-label={`Close ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSqlTab(tab.id);
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="icon-btn-tiny"
            title="New query tab"
            onClick={() => addSqlTab('')}
          >
            <Plus size={14} />
          </button>
        </div>
      </div>

      <div className="sql-editor-panel">
        <div className="sql-toolbar">
          <div className="sql-snippets">
            <Sparkles size={13} className="snippet-icon" />
            {snippets.map((s) => (
              <button
                key={s.label}
                type="button"
                className="chip-btn"
                onClick={() => updateActiveSqlText(s.query)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={sqlRunning}
            onClick={() => void runActiveSql()}
          >
            <Play size={13} />
            {sqlRunning ? 'Running...' : 'Run Query (⌘/Ctrl + Enter)'}
          </button>
        </div>

        <SqlCodeEditor
          value={activeTab?.sql ?? ''}
          schema={schema}
          onChange={updateActiveSqlText}
          onRun={(selected) => void runActiveSql(selected)}
          placeholder="Write SQL here (SELECT, INSERT, UPDATE, DELETE, CREATE TABLE/VIEW, ALTER TABLE, DROP TABLE/VIEW, PRAGMA). Highlight a statement to run only the selection."
        />

        {activeTab?.error && (
          <div className="sql-error">
            <AlertCircle size={15} />
            <span>{activeTab.error}</span>
          </div>
        )}
      </div>

      <div className="sql-bottom-split">
        <div className="sql-results-area">
          {(!activeTab || activeTab.results.length === 0) && !activeTab?.error ? (
            <div className="empty-grid">Run a query to see results here.</div>
          ) : (
            activeTab?.results.map((res, idx) => (
              <DataGrid
                key={`${activeTab.id}-res-${idx}`}
                result={res}
                exportBaseName={`query_result_${idx + 1}`}
              />
            ))
          )}
        </div>

        {history.length > 0 && (
          <aside className="sql-history">
            <div className="sql-history-header">
              <div className="sql-history-title">
                <Clock size={13} />
                <span>History</span>
              </div>
              <button
                type="button"
                className="icon-btn-tiny"
                title="Clear history"
                onClick={clearQueryHistory}
              >
                <Trash2 size={12} />
              </button>
            </div>
            <ul className="sql-history-list">
              {history.map((entry) => (
                <li
                  key={entry.id}
                  className={`history-item ${entry.error ? 'history-error' : ''}`}
                  onClick={() => updateActiveSqlText(entry.sql)}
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
