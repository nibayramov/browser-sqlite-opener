import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { useStore } from '../stores/createStore';
import { dismissToast, toastStore } from '../stores/toastStore';
import styles from './ToastContainer.module.css';

export function ToastContainer() {
  const toasts = useStore(toastStore, (s) => s.toasts);
  if (toasts.length === 0) return null;

  return (
    <div className={styles.container} role="region" aria-label="Notifications">
      {toasts.map((toast) => (
        <div key={toast.id} className={`${styles.toast} ${styles[toast.kind]}`}>
          <div className={styles.content}>
            {toast.kind === 'error' ? (
              <AlertCircle size={15} />
            ) : toast.kind === 'success' ? (
              <CheckCircle2 size={15} />
            ) : (
              <Info size={15} />
            )}
            <span>{toast.message}</span>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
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
