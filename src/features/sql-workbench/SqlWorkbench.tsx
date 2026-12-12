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
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center border-b border-border bg-bg px-2.5 pt-1">
        <div className="flex items-center gap-1 overflow-x-auto">
          {sqlTabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                className={`inline-flex cursor-pointer select-none items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 py-1 text-xs ${
                  isActive
                    ? 'border-border bg-bg-elevated text-text'
                    : 'border-transparent bg-transparent text-text-muted hover:bg-bg-hover hover:text-text'
                }`}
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

      <div className="flex flex-col border-b border-border bg-bg-elevated">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Sparkles size={13} className="text-accent" />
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
          <div className="flex items-center gap-2 border-t border-danger/35 bg-danger-bg px-3 py-2 font-mono text-xs text-danger">
            <AlertCircle size={15} className="shrink-0" />
            <span>{activeTab.error}</span>
          </div>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
          {(!activeTab || activeTab.results.length === 0) && !activeTab?.error ? (
            <div className="flex flex-1 items-center justify-center p-6 text-text-muted">
              Run a query to see results here.
            </div>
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
          <aside className="flex min-h-0 w-[260px] shrink-0 flex-col border-l border-border bg-bg-elevated">
            <div className="flex items-center justify-between border-b border-border px-2.5 py-2 text-[11px] font-semibold uppercase text-text-muted">
              <div className="flex items-center gap-1.5">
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
            <ul className="m-0 list-none overflow-y-auto p-0">
              {history.map((entry) => (
                <li
                  key={entry.id}
                  className="cursor-pointer border-b border-border px-2.5 py-2 hover:bg-bg-hover"
                  onClick={() => updateActiveSqlText(entry.sql)}
                  title={entry.sql}
                >
                  <code className="mb-1 block truncate text-[11px]">{entry.sql}</code>
                  <div
                    className={`flex justify-between font-mono text-[11px] tabular-nums ${
                      entry.error ? 'text-danger' : 'text-text-muted'
                    }`}
                  >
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
