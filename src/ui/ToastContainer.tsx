import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { useStore } from '../stores/createStore';
import { dismissToast, toastStore, type ToastKind } from '../stores/toastStore';

const KIND_CLASSES: Record<ToastKind, string> = {
  error: 'border-danger/50 text-danger',
  success: 'border-success/45 text-success',
  info: 'border-accent/45 text-text',
};

export function ToastContainer() {
  const toasts = useStore(toastStore, (s) => s.toasts);
  if (toasts.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed bottom-4 right-4 z-[80] flex max-w-[400px] flex-col gap-2"
      role="region"
      aria-label="Notifications"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`pointer-events-auto flex items-start justify-between gap-2.5 rounded-md border bg-bg-elevated px-3 py-2.5 text-xs leading-snug shadow-[0_8px_24px_rgba(0,0,0,0.45)] ${KIND_CLASSES[toast.kind]}`}
        >
          <div className="flex items-start gap-2">
            {toast.kind === 'error' ? (
              <AlertCircle size={15} className="mt-0.5 shrink-0" />
            ) : toast.kind === 'success' ? (
              <CheckCircle2 size={15} className="mt-0.5 shrink-0" />
            ) : (
              <Info size={15} className="mt-0.5 shrink-0" />
            )}
            <span>{toast.message}</span>
          </div>
          <button
            type="button"
            className="icon-btn-tiny"
            onClick={() => dismissToast(toast.id)}
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
