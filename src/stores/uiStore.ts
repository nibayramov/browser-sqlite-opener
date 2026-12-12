import { createStore } from './createStore';

export type ViewModalState =
  | { mode: 'create' }
  | { mode: 'edit'; name: string; sql: string | null }
  | null;

export interface UiState {
  showCreateTable: boolean;
  addColumnTarget: string | null;
  showAddRow: boolean;
  viewModalState: ViewModalState;
}

export const uiStore = createStore<UiState>({
  showCreateTable: false,
  addColumnTarget: null,
  showAddRow: false,
  viewModalState: null,
});

export function openCreateTableModal(): void {
  uiStore.setState({ showCreateTable: true });
}

export function closeCreateTableModal(): void {
  uiStore.setState({ showCreateTable: false });
}

export function openAddColumnModal(tableName: string): void {
  uiStore.setState({ addColumnTarget: tableName });
}

export function closeAddColumnModal(): void {
  uiStore.setState({ addColumnTarget: null });
}

export function openAddRowModal(): void {
  uiStore.setState({ showAddRow: true });
}

export function closeAddRowModal(): void {
  uiStore.setState({ showAddRow: false });
}

export function openCreateViewModal(): void {
  uiStore.setState({ viewModalState: { mode: 'create' } });
}

export function openEditViewModal(name: string, sql: string | null): void {
  uiStore.setState({ viewModalState: { mode: 'edit', name, sql } });
}

export function closeViewModal(): void {
  uiStore.setState({ viewModalState: null });
}

export function closeAllModals(): void {
  uiStore.setState({
    showCreateTable: false,
    addColumnTarget: null,
    showAddRow: false,
    viewModalState: null,
  });
}
