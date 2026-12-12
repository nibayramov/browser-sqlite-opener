import type { QueryResult, SchemaItem } from '../lib/sqlite/core/types';
import { sqliteClient } from '../workers/sqliteClient';
import { createStore } from './createStore';
import { dbStore, notifyDatabaseMutated } from './dbStore';
import { pushToast } from './toastStore';

export type ActiveMode = 'browse' | 'sql';

export interface QueryHistoryEntry {
  id: string;
  sql: string;
  timestamp: number;
  durationMs: number;
  rowCount: number;
  error?: string;
}

export interface SqlTab {
  id: string;
  title: string;
  sql: string;
  results: QueryResult[];
  error: string | null;
}

export interface WorkspaceState {
  activeMode: ActiveMode;
  selectedObject: string | null;
  // Browse state
  browseResult: QueryResult | null;
  browseLoading: boolean;
  totalRows: number;
  page: number;
  pageSize: number;
  sortColumn: string | null;
  sortDirection: 'ASC' | 'DESC';
  searchTerm: string;
  // SQL Workbench state
  sqlTabs: SqlTab[];
  activeSqlTabId: string;
  sqlRunning: boolean;
  history: QueryHistoryEntry[];
}

const HISTORY_STORAGE_KEY = 'sqlite_lens_query_history_v1';

function loadPersistedHistory(): QueryHistoryEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 50) : [];
  } catch {
    return [];
  }
}

function savePersistedHistory(history: QueryHistoryEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history.slice(0, 50)));
  } catch {
    // Ignore storage quota errors
  }
}

function createInitialTab(sql = ''): SqlTab {
  return {
    id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: 'Query 1',
    sql,
    results: [],
    error: null,
  };
}

const defaultTab = createInitialTab();

export const workspaceStore = createStore<WorkspaceState>({
  activeMode: 'browse',
  selectedObject: null,
  browseResult: null,
  browseLoading: false,
  totalRows: 0,
  page: 1,
  pageSize: 50,
  sortColumn: null,
  sortDirection: 'ASC',
  searchTerm: '',
  sqlTabs: [defaultTab],
  activeSqlTabId: defaultTab.id,
  sqlRunning: false,
  history: loadPersistedHistory(),
});

let latestPageQueryToken = 0;

export function resetWorkspaceForSchema(schema: SchemaItem[]): void {
  const firstBrowsable = schema.find((s) => s.type === 'table' || s.type === 'view');
  const starterSql = firstBrowsable
    ? `SELECT * FROM "${firstBrowsable.name}" LIMIT 50;`
    : `CREATE TABLE notes (\n  id INTEGER PRIMARY KEY,\n  title TEXT NOT NULL,\n  body TEXT\n);`;

  const freshTab = createInitialTab(starterSql);
  workspaceStore.setState({
    activeMode: 'browse',
    selectedObject: firstBrowsable?.name ?? null,
    browseResult: null,
    browseLoading: false,
    totalRows: 0,
    page: 1,
    sortColumn: null,
    sortDirection: 'ASC',
    searchTerm: '',
    sqlTabs: [freshTab],
    activeSqlTabId: freshTab.id,
    sqlRunning: false,
  });
}

export function clearWorkspace(): void {
  const freshTab = createInitialTab('');
  workspaceStore.setState({
    activeMode: 'browse',
    selectedObject: null,
    browseResult: null,
    browseLoading: false,
    totalRows: 0,
    page: 1,
    sortColumn: null,
    sortDirection: 'ASC',
    searchTerm: '',
    sqlTabs: [freshTab],
    activeSqlTabId: freshTab.id,
    sqlRunning: false,
  });
}

export function selectSchemaObject(name: string | null): void {
  workspaceStore.setState({
    selectedObject: name,
    activeMode: 'browse',
    page: 1,
    sortColumn: null,
    sortDirection: 'ASC',
    searchTerm: '',
  });
}

export function setActiveMode(activeMode: ActiveMode): void {
  workspaceStore.setState({ activeMode });
}

export function setBrowsePage(page: number): void {
  workspaceStore.setState({ page });
}

export function setBrowsePageSize(pageSize: number): void {
  workspaceStore.setState({ pageSize, page: 1 });
}

export function toggleSortColumn(column: string): void {
  workspaceStore.setState((prev) => {
    if (prev.sortColumn === column) {
      if (prev.sortDirection === 'ASC') {
        return { page: 1, sortDirection: 'DESC' };
      }
      return { page: 1, sortColumn: null };
    }
    return { page: 1, sortColumn: column, sortDirection: 'ASC' };
  });
}

export function setBrowseSearchTerm(searchTerm: string): void {
  workspaceStore.setState({ searchTerm, page: 1 });
}

export async function refreshBrowsePage(): Promise<void> {
  const { selectedObject, page, pageSize, sortColumn, sortDirection, searchTerm } =
    workspaceStore.getState();
  const { schema } = dbStore.getState();

  if (!selectedObject) {
    workspaceStore.setState({ browseResult: null, totalRows: 0, browseLoading: false });
    return;
  }

  const item = schema.find((s) => s.name === selectedObject);
  if (!item) {
    workspaceStore.setState({ browseResult: null, totalRows: 0, browseLoading: false });
    return;
  }

  const token = ++latestPageQueryToken;
  workspaceStore.setState({ browseLoading: true });

  try {
    const { result, totalRows } = await sqliteClient.request({
      type: 'queryPage',
      query: {
        tableName: selectedObject,
        limit: pageSize,
        offset: (page - 1) * pageSize,
        sortColumn,
        sortDirection,
        searchTerm,
        columns: item.columns,
      },
    });
    if (token !== latestPageQueryToken) return;
    workspaceStore.setState({
      browseResult: result,
      totalRows,
      browseLoading: false,
    });
  } catch (err) {
    if (token !== latestPageQueryToken) return;
    workspaceStore.setState({ browseLoading: false });
    pushToast('error', err instanceof Error ? err.message : 'Failed to query table.');
  }
}

export function reconcileSelectedObject(nextSchema: SchemaItem[], preferred?: string): void {
  const { selectedObject } = workspaceStore.getState();
  if (preferred && nextSchema.some((s) => s.name === preferred)) {
    workspaceStore.setState({
      selectedObject: preferred,
      activeMode: 'browse',
      page: 1,
      sortColumn: null,
      searchTerm: '',
    });
    return;
  }

  if (selectedObject && nextSchema.some((s) => s.name === selectedObject)) {
    return;
  }

  const fallback = nextSchema.find((s) => s.type === 'table' || s.type === 'view');
  workspaceStore.setState({
    selectedObject: fallback?.name ?? null,
    page: 1,
    sortColumn: null,
    searchTerm: '',
  });
}

// SQL Workbench Actions
export function updateActiveSqlText(sql: string): void {
  workspaceStore.setState((prev) => ({
    sqlTabs: prev.sqlTabs.map((t) => (t.id === prev.activeSqlTabId ? { ...t, sql } : t)),
  }));
}

export function openQuickQuery(sql: string): void {
  updateActiveSqlText(sql);
  workspaceStore.setState({ activeMode: 'sql' });
}

export function addSqlTab(initialSql = ''): void {
  workspaceStore.setState((prev) => {
    const nextNum = prev.sqlTabs.length + 1;
    const newTab: SqlTab = {
      id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: `Query ${nextNum}`,
      sql: initialSql,
      results: [],
      error: null,
    };
    return {
      sqlTabs: [...prev.sqlTabs, newTab],
      activeSqlTabId: newTab.id,
      activeMode: 'sql',
    };
  });
}

export function selectSqlTab(tabId: string): void {
  workspaceStore.setState({ activeSqlTabId: tabId });
}

export function closeSqlTab(tabId: string): void {
  workspaceStore.setState((prev) => {
    if (prev.sqlTabs.length <= 1) return {};
    const idx = prev.sqlTabs.findIndex((t) => t.id === tabId);
    const nextTabs = prev.sqlTabs.filter((t) => t.id !== tabId);
    const nextActiveId =
      prev.activeSqlTabId === tabId
        ? nextTabs[Math.max(0, idx - 1)].id
        : prev.activeSqlTabId;
    return { sqlTabs: nextTabs, activeSqlTabId: nextActiveId };
  });
}

export async function runActiveSql(overrideSql?: string): Promise<void> {
  const { sqlTabs, activeSqlTabId } = workspaceStore.getState();
  const activeTab = sqlTabs.find((t) => t.id === activeSqlTabId);
  const trimmed = (overrideSql ?? activeTab?.sql ?? '').trim();
  if (!trimmed) return;

  workspaceStore.setState({ sqlRunning: true });
  const start = performance.now();

  try {
    const { results, mutated, schema, fileSize, opfsSaved, deltaKind, pendingEditCount } =
      await sqliteClient.request({
        type: 'executeSql',
        sql: trimmed,
      });

    const totalReturned = results.reduce((acc, r) => acc + r.values.length, 0);
    const entry: QueryHistoryEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sql: trimmed,
      timestamp: Date.now(),
      durationMs: results[0]?.executionTimeMs ?? performance.now() - start,
      rowCount: totalReturned,
    };

    const nextHistory = [entry, ...workspaceStore.getState().history].slice(0, 50);
    savePersistedHistory(nextHistory);

    workspaceStore.setState((prev) => ({
      sqlRunning: false,
      history: nextHistory,
      sqlTabs: prev.sqlTabs.map((t) =>
        t.id === activeSqlTabId ? { ...t, results, error: null } : t
      ),
    }));

    if (mutated) {
      notifyDatabaseMutated(schema, fileSize, opfsSaved, deltaKind, pendingEditCount);
    } else {
      dbStore.setState((prev) => ({
        schema,
        mutationVersion: prev.mutationVersion + 1,
      }));
    }

    reconcileSelectedObject(schema);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'SQL execution failed.';
    const entry: QueryHistoryEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sql: trimmed,
      timestamp: Date.now(),
      durationMs: performance.now() - start,
      rowCount: 0,
      error: msg,
    };
    const nextHistory = [entry, ...workspaceStore.getState().history].slice(0, 50);
    savePersistedHistory(nextHistory);

    workspaceStore.setState((prev) => ({
      sqlRunning: false,
      history: nextHistory,
      sqlTabs: prev.sqlTabs.map((t) =>
        t.id === activeSqlTabId ? { ...t, results: [], error: msg } : t
      ),
    }));
  }
}

export function clearQueryHistory(): void {
  savePersistedHistory([]);
  workspaceStore.setState({ history: [] });
}
