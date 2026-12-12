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

interface CachedPageEntry {
  result: QueryResult;
  totalRows: number;
}

const HISTORY_STORAGE_KEY = 'sqlite_lens_query_history_v1';
const PAGE_CACHE_MAX_ENTRIES = 32;
const LOADING_INDICATOR_DELAY_MS = 120;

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
    window.localStorage.setItem(
      HISTORY_STORAGE_KEY,
      JSON.stringify(history.slice(0, 50)),
    );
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

// Non-reactive live SQL text buffer per tab so CodeMirror keystrokes trigger 0 React renders.
const liveSqlBuffer = new Map<string, string>([
  [defaultTab.id, defaultTab.sql],
]);

// LRU cache for instant 0ms Next/Prev page turns
const pageCache = new Map<string, CachedPageEntry>();
const inFlightQueries = new Map<string, Promise<CachedPageEntry | null>>();
let cachedMutationVersion = -1;
let latestPageQueryToken = 0;
let loadingTimer: ReturnType<typeof setTimeout> | null = null;
let prefetchTimer: ReturnType<typeof setTimeout> | null = null;

function clearLoadingTimer(): void {
  if (loadingTimer !== null) {
    clearTimeout(loadingTimer);
    loadingTimer = null;
  }
}

function clearPrefetchTimer(): void {
  if (prefetchTimer !== null) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
}

export function clearBrowsePageCache(): void {
  pageCache.clear();
  inFlightQueries.clear();
  clearPrefetchTimer();
}

function makePageCacheKey(params: {
  mutationVersion: number;
  tableName: string;
  pageSize: number;
  sortColumn: string | null;
  sortDirection: 'ASC' | 'DESC';
  searchTerm: string;
  page: number;
}): string {
  return `${params.mutationVersion}\0${params.tableName}\0${params.pageSize}\0${params.sortColumn ?? ''}\0${params.sortDirection}\0${params.searchTerm}\0${params.page}`;
}

function getCachedPage(key: string): CachedPageEntry | undefined {
  const hit = pageCache.get(key);
  if (!hit) return undefined;
  // Refresh LRU recency
  pageCache.delete(key);
  pageCache.set(key, hit);
  return hit;
}

function putCachedPage(key: string, entry: CachedPageEntry): void {
  if (pageCache.has(key)) {
    pageCache.delete(key);
  }
  pageCache.set(key, entry);
  while (pageCache.size > PAGE_CACHE_MAX_ENTRIES) {
    const oldestKey = pageCache.keys().next().value;
    if (oldestKey === undefined) break;
    pageCache.delete(oldestKey);
  }
}

function ensureCacheVersionSync(mutationVersion: number): void {
  if (cachedMutationVersion !== mutationVersion) {
    cachedMutationVersion = mutationVersion;
    clearBrowsePageCache();
  }
}

function fetchPageThroughWorker(params: {
  tableName: string;
  page: number;
  pageSize: number;
  sortColumn: string | null;
  sortDirection: 'ASC' | 'DESC';
  searchTerm: string;
  columns?: SchemaItem['columns'];
  mutationVersion: number;
}): Promise<CachedPageEntry | null> {
  const key = makePageCacheKey(params);
  const cached = getCachedPage(key);
  if (cached) return Promise.resolve(cached);

  const existing = inFlightQueries.get(key);
  if (existing) return existing;

  const promise = sqliteClient
    .request({
      type: 'queryPage',
      query: {
        tableName: params.tableName,
        limit: params.pageSize,
        offset: (params.page - 1) * params.pageSize,
        sortColumn: params.sortColumn,
        sortDirection: params.sortDirection,
        searchTerm: params.searchTerm,
        columns: params.columns,
      },
    })
    .then((res) => {
      inFlightQueries.delete(key);
      if (dbStore.getState().mutationVersion === params.mutationVersion) {
        putCachedPage(key, res);
      }
      return res;
    })
    .catch((err) => {
      inFlightQueries.delete(key);
      throw err;
    });

  inFlightQueries.set(key, promise);
  return promise;
}

export function prefetchBrowsePage(targetPage: number): void {
  if (targetPage < 1) return;
  const {
    selectedObject,
    pageSize,
    sortColumn,
    sortDirection,
    searchTerm,
    totalRows,
  } = workspaceStore.getState();
  const { fileName, schema, mutationVersion } = dbStore.getState();
  if (!fileName || !selectedObject) return;

  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
  if (targetPage > totalPages) return;

  const item = schema.find((s) => s.name === selectedObject);
  if (!item || (item.type !== 'table' && item.type !== 'view')) return;

  ensureCacheVersionSync(mutationVersion);
  const key = makePageCacheKey({
    mutationVersion,
    tableName: selectedObject,
    pageSize,
    sortColumn,
    sortDirection,
    searchTerm,
    page: targetPage,
  });
  if (pageCache.has(key) || inFlightQueries.has(key)) return;

  void fetchPageThroughWorker({
    tableName: selectedObject,
    page: targetPage,
    pageSize,
    sortColumn,
    sortDirection,
    searchTerm,
    columns: item.columns,
    mutationVersion,
  }).catch(() => undefined);
}

function scheduleAdjacentPrefetch(
  currentPage: number,
  totalRows: number,
  pageSize: number,
  direction: 1 | -1 | 0 = 0,
): void {
  clearPrefetchTimer();
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
  const pagesToPrefetch: number[] = [];

  if (direction >= 0) {
    if (currentPage + 1 <= totalPages) pagesToPrefetch.push(currentPage + 1);
    if (currentPage - 1 >= 1) pagesToPrefetch.push(currentPage - 1);
    if (direction > 0 && currentPage + 2 <= totalPages)
      pagesToPrefetch.push(currentPage + 2);
  } else {
    if (currentPage - 1 >= 1) pagesToPrefetch.push(currentPage - 1);
    if (currentPage + 1 <= totalPages) pagesToPrefetch.push(currentPage + 1);
    if (currentPage - 2 >= 1) pagesToPrefetch.push(currentPage - 2);
  }

  if (pagesToPrefetch.length === 0) return;

  prefetchTimer = setTimeout(() => {
    prefetchTimer = null;
    for (let i = 0; i < pagesToPrefetch.length; i++) {
      prefetchBrowsePage(pagesToPrefetch[i]);
    }
  }, 0);
}

// Automatically refresh active browse view when DB mutates (cell edit, row insert/delete, DDL, SQL mutation)
let lastObservedMutationVersion = dbStore.getState().mutationVersion;
dbStore.subscribe(() => {
  const { fileName, mutationVersion } = dbStore.getState();
  if (mutationVersion === lastObservedMutationVersion) return;
  lastObservedMutationVersion = mutationVersion;
  ensureCacheVersionSync(mutationVersion);
  if (fileName && workspaceStore.getState().selectedObject) {
    void refreshBrowsePage();
  }
});

export function resetWorkspaceForSchema(schema: SchemaItem[]): void {
  clearBrowsePageCache();
  liveSqlBuffer.clear();
  const firstBrowsable = schema.find(
    (s) => s.type === 'table' || s.type === 'view',
  );
  const starterSql = firstBrowsable
    ? `SELECT * FROM "${firstBrowsable.name}" LIMIT 50;`
    : `CREATE TABLE notes (\n  id INTEGER PRIMARY KEY,\n  title TEXT NOT NULL,\n  body TEXT\n);`;

  const freshTab = createInitialTab(starterSql);
  liveSqlBuffer.set(freshTab.id, starterSql);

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

  if (firstBrowsable) {
    void refreshBrowsePage();
  }
}

export function clearWorkspace(): void {
  clearBrowsePageCache();
  liveSqlBuffer.clear();
  const freshTab = createInitialTab('');
  liveSqlBuffer.set(freshTab.id, '');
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
  const prev = workspaceStore.getState();
  if (prev.selectedObject === name && prev.activeMode === 'browse') return;

  workspaceStore.setState({
    selectedObject: name,
    activeMode: 'browse',
    page: 1,
    sortColumn: null,
    sortDirection: 'ASC',
    searchTerm: '',
  });
  void refreshBrowsePage();
}

export function setActiveMode(activeMode: ActiveMode): void {
  workspaceStore.setState({ activeMode });
}

export function setBrowsePage(nextPage: number): void {
  const prev = workspaceStore.getState();
  const clamped = Math.max(1, nextPage);
  if (clamped === prev.page) return;
  const direction: 1 | -1 = clamped > prev.page ? 1 : -1;

  const { fileName, mutationVersion } = dbStore.getState();
  ensureCacheVersionSync(mutationVersion);

  if (fileName && prev.selectedObject) {
    const key = makePageCacheKey({
      mutationVersion,
      tableName: prev.selectedObject,
      pageSize: prev.pageSize,
      sortColumn: prev.sortColumn,
      sortDirection: prev.sortDirection,
      searchTerm: prev.searchTerm,
      page: clamped,
    });
    const hit = getCachedPage(key);
    if (hit) {
      // Instant synchronous 0ms page flip!
      latestPageQueryToken += 1;
      clearLoadingTimer();
      workspaceStore.setState({
        page: clamped,
        browseResult: hit.result,
        totalRows: hit.totalRows,
        browseLoading: false,
      });
      scheduleAdjacentPrefetch(
        clamped,
        hit.totalRows,
        prev.pageSize,
        direction,
      );
      return;
    }
  }

  workspaceStore.setState({ page: clamped });
  void refreshBrowsePage(direction);
}

export function setBrowsePageSize(pageSize: number): void {
  if (workspaceStore.getState().pageSize === pageSize) return;
  workspaceStore.setState({ pageSize, page: 1 });
  void refreshBrowsePage();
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
  void refreshBrowsePage();
}

export function setBrowseSearchTerm(searchTerm: string): void {
  if (workspaceStore.getState().searchTerm === searchTerm) return;
  workspaceStore.setState({ searchTerm, page: 1 });
  void refreshBrowsePage();
}

export async function refreshBrowsePage(
  direction: 1 | -1 | 0 = 0,
): Promise<void> {
  const {
    selectedObject,
    page,
    pageSize,
    sortColumn,
    sortDirection,
    searchTerm,
  } = workspaceStore.getState();
  const { fileName, schema, mutationVersion } = dbStore.getState();

  clearLoadingTimer();

  if (!fileName || !selectedObject) {
    workspaceStore.setState({
      browseResult: null,
      totalRows: 0,
      browseLoading: false,
    });
    return;
  }

  const item = schema.find((s) => s.name === selectedObject);
  if (!item || (item.type !== 'table' && item.type !== 'view')) {
    workspaceStore.setState({
      browseResult: null,
      totalRows: 0,
      browseLoading: false,
    });
    return;
  }

  ensureCacheVersionSync(mutationVersion);
  const key = makePageCacheKey({
    mutationVersion,
    tableName: selectedObject,
    pageSize,
    sortColumn,
    sortDirection,
    searchTerm,
    page,
  });

  const cached = getCachedPage(key);
  if (cached) {
    latestPageQueryToken += 1;
    workspaceStore.setState({
      browseResult: cached.result,
      totalRows: cached.totalRows,
      browseLoading: false,
    });
    scheduleAdjacentPrefetch(page, cached.totalRows, pageSize, direction);
    return;
  }

  const token = ++latestPageQueryToken;
  loadingTimer = setTimeout(() => {
    loadingTimer = null;
    if (token === latestPageQueryToken) {
      workspaceStore.setState({ browseLoading: true });
    }
  }, LOADING_INDICATOR_DELAY_MS);

  try {
    const res = await fetchPageThroughWorker({
      tableName: selectedObject,
      page,
      pageSize,
      sortColumn,
      sortDirection,
      searchTerm,
      columns: item.columns,
      mutationVersion,
    });
    if (token !== latestPageQueryToken || !res) return;
    clearLoadingTimer();
    workspaceStore.setState({
      browseResult: res.result,
      totalRows: res.totalRows,
      browseLoading: false,
    });
    scheduleAdjacentPrefetch(page, res.totalRows, pageSize, direction);
  } catch (err) {
    if (token !== latestPageQueryToken) return;
    clearLoadingTimer();
    workspaceStore.setState({ browseLoading: false });
    pushToast(
      'error',
      err instanceof Error ? err.message : 'Failed to query table.',
    );
  }
}

export function reconcileSelectedObject(
  nextSchema: SchemaItem[],
  preferred?: string,
): void {
  const { selectedObject } = workspaceStore.getState();
  if (preferred && nextSchema.some((s) => s.name === preferred)) {
    workspaceStore.setState({
      selectedObject: preferred,
      activeMode: 'browse',
      page: 1,
      sortColumn: null,
      searchTerm: '',
    });
    void refreshBrowsePage();
    return;
  }

  if (selectedObject && nextSchema.some((s) => s.name === selectedObject)) {
    return;
  }

  const fallback = nextSchema.find(
    (s) => s.type === 'table' || s.type === 'view',
  );
  workspaceStore.setState({
    selectedObject: fallback?.name ?? null,
    page: 1,
    sortColumn: null,
    searchTerm: '',
  });
  void refreshBrowsePage();
}

// SQL Workbench Actions

/** Update live SQL buffer without triggering React re-renders on every keystroke. */
export function setLiveSqlBuffer(tabId: string, sql: string): void {
  liveSqlBuffer.set(tabId, sql);
}

/** Read the latest SQL text for a tab (preferring live buffer over stored snapshot). */
export function getLiveSqlText(tabId: string): string {
  const buffered = liveSqlBuffer.get(tabId);
  if (buffered !== undefined) return buffered;
  const tab = workspaceStore.getState().sqlTabs.find((t) => t.id === tabId);
  return tab?.sql ?? '';
}

/** Flush buffered text for the active tab into workspaceStore (e.g. on blur/tab switch). */
export function flushLiveSqlToStore(tabId?: string): void {
  const state = workspaceStore.getState();
  const targetId = tabId ?? state.activeSqlTabId;
  const buffered = liveSqlBuffer.get(targetId);
  if (buffered === undefined) return;
  const existing = state.sqlTabs.find((t) => t.id === targetId);
  if (!existing || existing.sql === buffered) return;
  workspaceStore.setState((prev) => ({
    sqlTabs: prev.sqlTabs.map((t) =>
      t.id === targetId ? { ...t, sql: buffered } : t,
    ),
  }));
}

export function updateActiveSqlText(sql: string): void {
  const activeId = workspaceStore.getState().activeSqlTabId;
  liveSqlBuffer.set(activeId, sql);
  workspaceStore.setState((prev) => ({
    sqlTabs: prev.sqlTabs.map((t) =>
      t.id === prev.activeSqlTabId ? { ...t, sql } : t,
    ),
  }));
}

export function openQuickQuery(sql: string): void {
  updateActiveSqlText(sql);
  workspaceStore.setState({ activeMode: 'sql' });
}

export function addSqlTab(initialSql = ''): void {
  flushLiveSqlToStore();
  workspaceStore.setState((prev) => {
    const nextNum = prev.sqlTabs.length + 1;
    const newTab: SqlTab = {
      id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: `Query ${nextNum}`,
      sql: initialSql,
      results: [],
      error: null,
    };
    liveSqlBuffer.set(newTab.id, initialSql);
    return {
      sqlTabs: [...prev.sqlTabs, newTab],
      activeSqlTabId: newTab.id,
      activeMode: 'sql',
    };
  });
}

export function selectSqlTab(tabId: string): void {
  if (workspaceStore.getState().activeSqlTabId === tabId) return;
  flushLiveSqlToStore();
  workspaceStore.setState({ activeSqlTabId: tabId });
}

export function closeSqlTab(tabId: string): void {
  flushLiveSqlToStore();
  workspaceStore.setState((prev) => {
    if (prev.sqlTabs.length <= 1) return {};
    const idx = prev.sqlTabs.findIndex((t) => t.id === tabId);
    const nextTabs = prev.sqlTabs.filter((t) => t.id !== tabId);
    liveSqlBuffer.delete(tabId);
    const nextActiveId =
      prev.activeSqlTabId === tabId
        ? nextTabs[Math.max(0, idx - 1)].id
        : prev.activeSqlTabId;
    return { sqlTabs: nextTabs, activeSqlTabId: nextActiveId };
  });
}

export async function runActiveSql(overrideSql?: string): Promise<void> {
  const { activeSqlTabId } = workspaceStore.getState();
  flushLiveSqlToStore(activeSqlTabId);
  const trimmed = (overrideSql ?? getLiveSqlText(activeSqlTabId)).trim();
  if (!trimmed) return;

  workspaceStore.setState({ sqlRunning: true });
  const start = performance.now();

  try {
    const {
      results,
      mutated,
      schema,
      fileSize,
      opfsSaved,
      deltaKind,
      pendingEditCount,
    } = await sqliteClient.request({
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

    const nextHistory = [entry, ...workspaceStore.getState().history].slice(
      0,
      50,
    );
    savePersistedHistory(nextHistory);

    workspaceStore.setState((prev) => ({
      sqlRunning: false,
      history: nextHistory,
      sqlTabs: prev.sqlTabs.map((t) =>
        t.id === activeSqlTabId ? { ...t, results, error: null } : t,
      ),
    }));

    if (mutated) {
      notifyDatabaseMutated(
        schema,
        fileSize,
        opfsSaved,
        deltaKind,
        pendingEditCount,
      );
    } else {
      dbStore.setState({ schema });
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
    const nextHistory = [entry, ...workspaceStore.getState().history].slice(
      0,
      50,
    );
    savePersistedHistory(nextHistory);

    workspaceStore.setState((prev) => ({
      sqlRunning: false,
      history: nextHistory,
      sqlTabs: prev.sqlTabs.map((t) =>
        t.id === activeSqlTabId ? { ...t, results: [], error: msg } : t,
      ),
    }));
  }
}

export function clearQueryHistory(): void {
  savePersistedHistory([]);
  workspaceStore.setState({ history: [] });
}
