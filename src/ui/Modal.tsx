import { X } from 'lucide-react';
import { memo, useEffect, useRef } from 'react';

interface ModalProps {
  title: React.ReactNode;
  size?: 'sm' | 'md' | 'lg';
  onClose: () => void;
  children: React.ReactNode;
}

const SIZE_CLASSES: Record<NonNullable<ModalProps['size']>, string> = {
  sm: 'max-w-[480px]',
  md: 'max-w-[640px]',
  lg: 'max-w-[720px]',
};

export const Modal = memo(function Modal({
  title,
  size = 'sm',
  onClose,
  children,
}: ModalProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const prevFocused = document.activeElement as HTMLElement | null;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      prevFocused?.focus?.();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-5">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close modal"
        className="fixed inset-0 cursor-default border-0 bg-transparent p-0"
        onClick={onClose}
      />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        className={`relative z-10 flex max-h-[85vh] w-full flex-col rounded-[10px] border border-border bg-bg-elevated shadow-[var(--shadow-modal)] ${SIZE_CLASSES[size]}`}
      >
        <div className="flex items-center justify-between gap-2.5 border-b border-border px-3.5 py-2.5">
          <div className="flex items-center gap-2 font-semibold">{title}</div>
          <button
            type="button"
            className="icon-btn-tiny p-1"
            onClick={onClose}
            aria-label="Close modal"
          >
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
});
