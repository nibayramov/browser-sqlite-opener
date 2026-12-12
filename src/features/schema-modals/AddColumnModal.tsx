import { useState } from 'react';
import type { NewColumnDraft } from '../../lib/sqlite/core/types';
import { addColumnToTable } from '../../stores/dbStore';
import { Modal } from '../../ui/Modal';

const SQLITE_TYPES = ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB'];

interface AddColumnModalProps {
  tableName: string;
  onClose: () => void;
}

export function AddColumnModal({ tableName, onClose }: AddColumnModalProps) {
  const [draft, setDraft] = useState<NewColumnDraft>({
    name: '',
    type: 'TEXT',
    pk: false,
    notnull: false,
    dflt_value: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      setError('Column name is required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await addColumnToTable(tableName, draft);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add column.');
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={
        <>
          Add Column to <code>{tableName}</code>
        </>
      }
      size="sm"
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="modal-form">
        <div className="form-group">
          <label htmlFor="add-col-name">Column Name</label>
          <input
            id="add-col-name"
            type="text"
            className="form-input"
            placeholder="e.g. description"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            autoFocus
          />
        </div>

        <div className="form-row-2">
          <div className="form-group">
            <label htmlFor="add-col-type">Type</label>
            <select
              id="add-col-type"
              className="form-select"
              value={draft.type}
              onChange={(e) => setDraft({ ...draft, type: e.target.value })}
            >
              {SQLITE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="add-col-default">Default Value (optional)</label>
            <input
              id="add-col-default"
              type="text"
              className="form-input"
              placeholder="NULL"
              value={draft.dflt_value}
              onChange={(e) => setDraft({ ...draft, dflt_value: e.target.value })}
            />
          </div>
        </div>

        {error && <div className="modal-error">{error}</div>}

        <div className="modal-footer">
          <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary btn-sm" disabled={submitting}>
            {submitting ? 'Adding...' : 'Add Column'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
