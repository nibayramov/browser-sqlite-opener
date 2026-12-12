import { Plus, Trash2 } from 'lucide-react';
import { memo, useState } from 'react';
import type { NewColumnDraft } from '../../lib/sqlite/core/types';
import { createTableInDb } from '../../stores/dbStore';
import { reconcileSelectedObject } from '../../stores/workspaceStore';
import { Modal } from '../../ui/Modal';

const SQLITE_TYPES = ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB'];

interface ColumnDraftWithId extends NewColumnDraft {
  id: number;
}

let nextColDraftId = 1;

interface CreateTableModalProps {
  onClose: () => void;
}

export const CreateTableModal = memo(function CreateTableModal({
  onClose,
}: CreateTableModalProps) {
  const [tableName, setTableName] = useState('');
  const [columns, setColumns] = useState<ColumnDraftWithId[]>(() => [
    {
      id: nextColDraftId++,
      name: 'id',
      type: 'INTEGER',
      pk: true,
      notnull: true,
      dflt_value: '',
    },
    {
      id: nextColDraftId++,
      name: 'title',
      type: 'TEXT',
      pk: false,
      notnull: true,
      dflt_value: '',
    },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateCol = (id: number, patch: Partial<NewColumnDraft>) => {
    setColumns((prev) =>
      prev.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    );
  };

  const addColRow = () => {
    setColumns((prev) => [
      ...prev,
      {
        id: nextColDraftId++,
        name: '',
        type: 'TEXT',
        pk: false,
        notnull: false,
        dflt_value: '',
      },
    ]);
  };

  const removeColRow = (id: number) => {
    setColumns((prev) => prev.filter((c) => c.id !== id));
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
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-3 overflow-y-auto p-3.5"
      >
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="new-table-name"
            className="text-xs font-medium text-text"
          >
            Table Name
          </label>
          <input
            id="new-table-name"
            type="text"
            className="form-input"
            placeholder="e.g. notes, customers, orders"
            value={tableName}
            onChange={(e) => setTableName(e.target.value)}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-text">Columns</span>
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={addColRow}
            >
              <Plus size={13} />
              Add Column
            </button>
          </div>

          <div className="flex max-h-[280px] flex-col gap-1.5 overflow-y-auto">
            {columns.map((col) => (
              <div
                key={col.id}
                className="grid grid-cols-[1.4fr_110px_auto_auto_1fr_auto] items-center gap-1.5"
              >
                <input
                  type="text"
                  className="form-input"
                  placeholder="column_name"
                  value={col.name}
                  onChange={(e) => updateCol(col.id, { name: e.target.value })}
                />
                <select
                  className="form-select"
                  value={col.type}
                  onChange={(e) => updateCol(col.id, { type: e.target.value })}
                >
                  {SQLITE_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                <label
                  className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-border bg-bg px-2 py-1 text-[11px]"
                  title="Primary Key"
                >
                  <input
                    type="checkbox"
                    checked={col.pk}
                    onChange={(e) =>
                      updateCol(col.id, { pk: e.target.checked })
                    }
                  />
                  PK
                </label>
                <label
                  className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-border bg-bg px-2 py-1 text-[11px]"
                  title="Not Null"
                >
                  <input
                    type="checkbox"
                    checked={col.notnull}
                    onChange={(e) =>
                      updateCol(col.id, { notnull: e.target.checked })
                    }
                  />
                  NN
                </label>
                <input
                  type="text"
                  className="form-input min-w-0"
                  placeholder="Default"
                  value={col.dflt_value}
                  onChange={(e) =>
                    updateCol(col.id, { dflt_value: e.target.value })
                  }
                />
                <button
                  type="button"
                  className="icon-btn-tiny hover:bg-danger-bg hover:text-danger"
                  disabled={columns.length <= 1}
                  onClick={() => removeColRow(col.id)}
                  title="Remove column"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </div>

        {error && (
          <div className="rounded-md bg-danger-bg px-2.5 py-2 text-xs text-danger">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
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
            {submitting ? 'Creating...' : 'Create Table'}
          </button>
        </div>
      </form>
    </Modal>
  );
});
