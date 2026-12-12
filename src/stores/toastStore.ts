import { createStore } from './createStore';

export type ToastKind = 'error' | 'success' | 'info';

export interface ToastItem {
  id: string;
  kind: ToastKind;
  message: string;
}

interface ToastState {
  toasts: ToastItem[];
}

export const toastStore = createStore<ToastState>({
  toasts: [],
});

export function pushToast(
  kind: ToastKind,
  message: string,
  durationMs = 5000,
): void {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  toastStore.setState((prev) => ({
    toasts: [...prev.toasts.slice(-4), { id, kind, message }],
  }));

  if (durationMs > 0 && typeof window !== 'undefined') {
    window.setTimeout(() => {
      dismissToast(id);
    }, durationMs);
  }
}

export function dismissToast(id: string): void {
  toastStore.setState((prev) => ({
    toasts: prev.toasts.filter((t) => t.id !== id),
  }));
}
