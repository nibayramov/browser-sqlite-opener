import { AlertTriangle, Check, Copy, X } from 'lucide-react';
import { memo, useState } from 'react';
import { getFileSystemAccessStatus } from '../services/localFileSync';
import { pushToast } from '../stores/toastStore';

const DISMISS_STORAGE_KEY = 'sqlite-lens-fs-banner-dismissed';
const FS_ACCESS_STATUS = getFileSystemAccessStatus();

function isInitiallyDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export const FsAccessBanner = memo(function FsAccessBanner() {
  const [dismissed, setDismissed] = useState(isInitiallyDismissed);
  const [copied, setCopied] = useState(false);

  if (FS_ACCESS_STATUS.supported || dismissed) return null;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem(DISMISS_STORAGE_KEY, '1');
    } catch {
      // Ignore storage errors in restricted contexts
    }
  };

  const handleCopyFlagUrl = async () => {
    try {
      await navigator.clipboard.writeText(FS_ACCESS_STATUS.flagUrl);
      setCopied(true);
      pushToast(
        'info',
        'Copied chrome://flags/#file-system-access-api — paste it in your address bar.',
      );
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      pushToast(
        'error',
        `Could not copy automatically. Open ${FS_ACCESS_STATUS.flagUrl} in your address bar.`,
      );
    }
  };

  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning-border bg-warning-bg px-3.5 py-2 text-xs text-warning"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangle size={14} className="shrink-0" />
        <p className="m-0 leading-snug">
          {FS_ACCESS_STATUS.reason === 'insecure-context' ? (
            <>
              <strong className="font-semibold">
                File System Access API is unavailable.
              </strong>{' '}
              Direct local file sync requires HTTPS or <code>localhost</code>.
              Edits stay in browser OPFS until exported.
            </>
          ) : (
            <>
              <strong className="font-semibold">
                File System Access API is disabled.
              </strong>{' '}
              Live sync to local <code>.sqlite</code> files is unavailable
              (edits stay in OPFS until you export). Enable{' '}
              <code>#file-system-access-api</code> in{' '}
              <code>{FS_ACCESS_STATUS.flagUrl}</code> and relaunch your browser.
            </>
          )}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {FS_ACCESS_STATUS.reason === 'disabled-or-unsupported' && (
          <button
            type="button"
            className="btn-secondary btn-xs"
            onClick={() => void handleCopyFlagUrl()}
          >
            {copied ? (
              <Check size={12} className="text-success" />
            ) : (
              <Copy size={12} />
            )}
            {copied ? 'Copied' : 'Copy flag URL'}
          </button>
        )}
        <button
          type="button"
          className="icon-btn-tiny text-warning hover:text-warning"
          onClick={handleDismiss}
          title="Dismiss notice"
          aria-label="Dismiss File System Access API notice"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
});
