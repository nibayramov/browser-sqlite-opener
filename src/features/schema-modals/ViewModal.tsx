import { useState } from 'react';
import { extractSelectFromViewSql } from '../../services/sqlBuilder';
import { saveViewInDb } from '../../stores/dbStore';
import { openQuickQuery, reconcileSelectedObject } from '../../stores/workspaceStore';
import { Modal } from '../../ui/Modal';

interface ViewModalProps {
  mode: 'create' | 'edit';
  initialName?: string;
  initialFullSql?: string | null;
  defaultTable?: string;
  onClose: () => void;
}

export function ViewModal({
  mode,
  initialName = '',
  initialFullSql,
  defaultTable,
  onClose,
}: ViewModalProps) {
  const [viewName, setViewName] = useState(initialName);
  const [selectSql, setSelectSql] = useState(() => {
    if (mode === 'edit') return extractSelectFromViewSql(initialFullSql);
    return defaultTable ? `SELECT *\nFROM "${defaultTable}"\nLIMIT 100` : 'SELECT 1 AS example';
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
      <form onSubmit={handleSubmit} className="modal-form">
        <div className="form-group">
          <label htmlFor="view-name-input">View Name</label>
          <input
            id="view-name-input"
            type="text"
            className="form-input"
            placeholder="e.g. v_active_orders"
            value={viewName}
            onChange={(e) => setViewName(e.target.value)}
            autoFocus={mode === 'create'}
          />
        </div>

        <div className="form-group">
          <div className="form-group-header">
            <label htmlFor="view-sql-textarea">SELECT Query Definition</label>
            <span className="col-type-hint">
              Saved as CREATE VIEW &quot;{viewName.trim() || 'name'}&quot; AS ...
            </span>
          </div>
          <textarea
            id="view-sql-textarea"
            className="cell-editor-textarea"
            rows={10}
            value={selectSql}
            onChange={(e) => setSelectSql(e.target.value)}
            placeholder="SELECT ..."
            spellCheck={false}
            autoFocus={mode === 'edit'}
          />
        </div>

        {error && <div className="modal-error">{error}</div>}

        <div className="modal-footer">
          <button
            type="button"
            className="btn-secondary btn-sm mr-auto"
            onClick={() => {
              openQuickQuery(selectSql.trim().replace(/;+\s*$/, '') + ';');
              onClose();
            }}
          >
            Open in SQL Editor
          </button>
          <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary btn-sm" disabled={submitting}>
            {submitting ? 'Saving...' : mode === 'edit' ? 'Save View' : 'Create View'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
