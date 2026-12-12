import {
  AlertCircle,
  Clock,
  Play,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { memo, useCallback, useMemo } from 'react';
import { useStore } from '../../stores/createStore';
import { dbStore } from '../../stores/dbStore';
import {
  addSqlTab,
  clearQueryHistory,
  closeSqlTab,
  flushLiveSqlToStore,
  runActiveSql,
  selectSqlTab,
  setLiveSqlBuffer,
  updateActiveSqlText,
  workspaceStore,
} from '../../stores/workspaceStore';
import { DataGrid } from '../data-grid/DataGrid';
import { SqlCodeEditor } from './SqlCodeEditor';

const SqlTabBar = memo(function SqlTabBar() {
  const sqlTabs = useStore(workspaceStore, (s) => s.sqlTabs);
  const activeSqlTabId = useStore(workspaceStore, (s) => s.activeSqlTabId);

  return (
    <div className="flex items-center border-b border-border bg-bg px-2.5 pt-1">
      <div role="tablist" className="flex items-center gap-1 overflow-x-auto">
        {sqlTabs.map((tab) => {
          const isActive = tab.id === activeSqlTabId;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              className={`inline-flex cursor-pointer select-none items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 py-1 text-xs ${
                isActive
                  ? 'border-border bg-bg-elevated text-text'
                  : 'border-transparent bg-transparent text-text-muted hover:bg-bg-hover hover:text-text'
              }`}
              onClick={() => selectSqlTab(tab.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  selectSqlTab(tab.id);
                }
              }}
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
  );
});

const SqlSnippetsBar = memo(function SqlSnippetsBar() {
  const firstTable = useStore(
    dbStore,
    (s) =>
      s.schema.find((item) => item.type === 'table' || item.type === 'view')
        ?.name,
  );
  const sqlRunning = useStore(workspaceStore, (s) => s.sqlRunning);

  const snippets = useMemo(
    () => [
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
    ],
    [firstTable],
  );

  return (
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
  );
});

const SqlResultsPane = memo(function SqlResultsPane() {
  const activeTab = useStore(workspaceStore, (s) => {
    const found = s.sqlTabs.find((t) => t.id === s.activeSqlTabId);
    return found ?? s.sqlTabs[0];
  });

  if (!activeTab) return null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
      {activeTab.results.length === 0 && !activeTab.error ? (
        <div className="flex flex-1 items-center justify-center p-6 text-text-muted">
          Run a query to see results here.
        </div>
      ) : (
        activeTab.results.map((res, idx) => (
          <DataGrid
            // biome-ignore lint/suspicious/noArrayIndexKey: query results are positional per statement
            key={`${activeTab.id}-res-${idx}`}
            result={res}
            exportBaseName={`query_result_${idx + 1}`}
          />
        ))
      )}
    </div>
  );
});

const QueryHistorySidebar = memo(function QueryHistorySidebar() {
  const history = useStore(workspaceStore, (s) => s.history);
  if (history.length === 0) return null;

  return (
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
          <li key={entry.id} className="border-b border-border">
            <button
              type="button"
              className="w-full cursor-pointer border-0 bg-transparent px-2.5 py-2 text-left hover:bg-bg-hover"
              onClick={() => updateActiveSqlText(entry.sql)}
              title={entry.sql}
            >
              <code className="mb-1 block truncate text-[11px]">
                {entry.sql}
              </code>
              <div
                className={`flex justify-between font-mono text-[11px] tabular-nums ${
                  entry.error ? 'text-danger' : 'text-text-muted'
                }`}
              >
                <span>{entry.durationMs.toFixed(1)} ms</span>
                <span>{entry.error ? 'Error' : `${entry.rowCount} rows`}</span>
              </div>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
});

export const SqlWorkbench = memo(function SqlWorkbench() {
  const schema = useStore(dbStore, (s) => s.schema);
  const activeSqlTabId = useStore(workspaceStore, (s) => s.activeSqlTabId);
  const activeTabSql = useStore(
    workspaceStore,
    (s) => s.sqlTabs.find((t) => t.id === s.activeSqlTabId)?.sql ?? '',
  );
  const activeTabError = useStore(
    workspaceStore,
    (s) => s.sqlTabs.find((t) => t.id === s.activeSqlTabId)?.error ?? null,
  );

  // Buffer keystrokes without triggering React re-renders across the workbench or DataGrid
  const handleEditorChange = useCallback(
    (nextSql: string) => {
      setLiveSqlBuffer(activeSqlTabId, nextSql);
    },
    [activeSqlTabId],
  );

  const handleEditorBlur = useCallback(() => {
    flushLiveSqlToStore(activeSqlTabId);
  }, [activeSqlTabId]);

  const handleRun = useCallback((selected?: string) => {
    void runActiveSql(selected);
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SqlTabBar />

      <div className="flex flex-col border-b border-border bg-bg-elevated">
        <SqlSnippetsBar />

        <SqlCodeEditor
          value={activeTabSql}
          schema={schema}
          onChange={handleEditorChange}
          onBlur={handleEditorBlur}
          onRun={handleRun}
          placeholder="Write SQL here (SELECT, INSERT, UPDATE, DELETE, CREATE TABLE/VIEW, ALTER TABLE, DROP TABLE/VIEW, PRAGMA). Highlight a statement to run only the selection."
        />

        {activeTabError && (
          <div className="flex items-center gap-2 border-t border-danger/35 bg-danger-bg px-3 py-2 font-mono text-xs text-danger">
            <AlertCircle size={15} className="shrink-0" />
            <span>{activeTabError}</span>
          </div>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        <SqlResultsPane />
        <QueryHistorySidebar />
      </div>
    </div>
  );
});
