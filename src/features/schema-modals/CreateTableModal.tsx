import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { NewColumnDraft } from '../../lib/sqlite/core/types';
import { createTableInDb } from '../../stores/dbStore';
import { reconcileSelectedObject } from '../../stores/workspaceStore';
import { Modal } from '../../ui/Modal';

const SQLITE_TYPES = ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB'];

interface CreateTableModalProps {
  onClose: () => void;
}

export function CreateTableModal({ onClose }: CreateTableModalProps) {
  const [tableName, setTableName] = useState('');
  const [columns, setColumns] = useState<NewColumnDraft[]>([
    { name: 'id', type: 'INTEGER', pk: true, notnull: true, dflt_value: '' },
    { name: 'title', type: 'TEXT', pk: false, notnull: true, dflt_value: '' },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateCol = (idx: number, patch: Partial<NewColumnDraft>) => {
    setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };

  const addColRow = () => {
    setColumns((prev) => [
      ...prev,
      { name: '', type: 'TEXT', pk: false, notnull: false, dflt_value: '' },
    ]);
  };

  const removeColRow = (idx: number) => {
    setColumns((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tableName.trim();
    if (!trimmed) {
      setError('Table name is required.');
      return;
    }
    const validCols = columns.filter((c) => c.name.trim() !== '');
    if (validCols.length === 0) {
      setError('Add at least one column with a name.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const schema = await createTableInDb(trimmed, validCols);
      reconcileSelectedObject(schema, trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create table.');
      setSubmitting(false);
    }
  };

  return (
    <Modal title="Create New Table" size="lg" onClose={onClose}>
      <form onSubmit={handleSubmit} className="modal-form">
        <div className="form-group">
          <label htmlFor="new-table-name">Table Name</label>
          <input
            id="new-table-name"
            type="text"
            className="form-input"
            placeholder="e.g. notes, customers, orders"
            value={tableName}
            onChange={(e) => setTableName(e.target.value)}
            autoFocus
          />
        </div>

        <div className="form-group">
          <div className="form-group-header">
            <label>Columns</label>
            <button type="button" className="btn-secondary btn-sm" onClick={addColRow}>
              <Plus size={13} />
              Add Column
            </button>
          </div>

          <div className="col-builder-list">
            {columns.map((col, idx) => (
              <div key={idx} className="col-builder-row">
                <input
                  type="text"
                  className="form-input"
                  placeholder="column_name"
                  value={col.name}
                  onChange={(e) => updateCol(idx, { name: e.target.value })}
                />
                <select
                  className="form-select"
                  value={col.type}
                  onChange={(e) => updateCol(idx, { type: e.target.value })}
                >
                  {SQLITE_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                <label className="checkbox-pill" title="Primary Key">
                  <input
                    type="checkbox"
                    checked={col.pk}
                    onChange={(e) => updateCol(idx, { pk: e.target.checked })}
                  />
                  PK
                </label>
                <label className="checkbox-pill" title="Not Null">
                  <input
                    type="checkbox"
                    checked={col.notnull}
                    onChange={(e) => updateCol(idx, { notnull: e.target.checked })}
                  />
                  NN
                </label>
                <input
                  type="text"
                  className="form-input col-default-input"
                  placeholder="Default"
                  value={col.dflt_value}
                  onChange={(e) => updateCol(idx, { dflt_value: e.target.value })}
                />
                <button
                  type="button"
                  className="icon-btn-tiny danger-hover"
                  disabled={columns.length <= 1}
                  onClick={() => removeColRow(idx)}
                  title="Remove column"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </div>

        {error && <div className="modal-error">{error}</div>}

        <div className="modal-footer">
          <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary btn-sm" disabled={submitting}>
            {submitting ? 'Creating...' : 'Create Table'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
