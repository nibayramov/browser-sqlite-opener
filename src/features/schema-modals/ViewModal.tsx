import { memo, useState } from 'react';
import { extractSelectFromViewSql } from '../../services/sqlBuilder';
import { saveViewInDb } from '../../stores/dbStore';
import {
  openQuickQuery,
  reconcileSelectedObject,
} from '../../stores/workspaceStore';
import { Modal } from '../../ui/Modal';

interface ViewModalProps {
  mode: 'create' | 'edit';
  initialName?: string;
  initialFullSql?: string | null;
  defaultTable?: string;
  onClose: () => void;
}

export const ViewModal = memo(function ViewModal({
  mode,
  initialName = '',
  initialFullSql,
  defaultTable,
  onClose,
}: ViewModalProps) {
  const [viewName, setViewName] = useState(initialName);
  const [selectSql, setSelectSql] = useState(() => {
    if (mode === 'edit') return extractSelectFromViewSql(initialFullSql);
    return defaultTable
      ? `SELECT *\nFROM "${defaultTable}"\nLIMIT 100`
      : 'SELECT 1 AS example';
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = viewName.trim();
    const trimmedSql = selectSql.trim();
    if (!trimmedName) {
      setError('View name is required.');
      return;
    }
    if (!trimmedSql) {
      setError('SELECT query is required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const schema = await saveViewInDb({
        mode,
        previousName: mode === 'edit' ? initialName : undefined,
        name: trimmedName,
        selectSql: trimmedSql,
      });
      reconcileSelectedObject(schema, trimmedName);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save view.');
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={
        mode === 'edit' ? (
          <>
            View SQL: <code>{initialName}</code>
          </>
        ) : (
          'Create New View'
        )
      }
      size="lg"
      onClose={onClose}
    >
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-3 overflow-y-auto p-3.5"
      >
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="view-name-input"
            className="text-xs font-medium text-text"
          >
            View Name
          </label>
          <input
            id="view-name-input"
            type="text"
            className="form-input"
            placeholder="e.g. v_active_orders"
            value={viewName}
            onChange={(e) => setViewName(e.target.value)}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <label
              htmlFor="view-sql-textarea"
              className="text-xs font-medium text-text"
            >
              SELECT Query Definition
            </label>
            <span className="font-mono text-[11px] text-text-muted">
              Saved as CREATE VIEW &quot;{viewName.trim() || 'name'}&quot; AS
              ...
            </span>
          </div>
          <textarea
            id="view-sql-textarea"
            className="w-full resize-y rounded-md border border-border bg-bg p-2.5 font-mono text-xs leading-relaxed text-text outline-none focus:border-accent"
            rows={10}
            value={selectSql}
            onChange={(e) => setSelectSql(e.target.value)}
            placeholder="SELECT ..."
            spellCheck={false}
          />
        </div>

        {error && (
          <div className="rounded-md bg-danger-bg px-2.5 py-2 text-xs text-danger">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            className="btn-secondary btn-sm mr-auto"
            onClick={() => {
              openQuickQuery(`${selectSql.trim().replace(/;+\s*$/, '')};`);
              onClose();
            }}
          >
            Open in SQL Editor
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn-primary btn-sm"
            disabled={submitting}
          >
            {submitting
              ? 'Saving...'
              : mode === 'edit'
                ? 'Save View'
                : 'Create View'}
          </button>
        </div>
      </form>
    </Modal>
  );
});
