import { useState } from 'react';
import { Plus } from 'lucide-react';
import type { ColumnInfo } from '../../lib/sqlite/core/types';
import { coerceInsertFieldValue } from '../../services/cellCodec';
import { insertRowInDb } from '../../stores/dbStore';
import { Modal } from '../../ui/Modal';

interface AddRowModalProps {
  tableName: string;
  columns: ColumnInfo[];
  onClose: () => void;
}

export function AddRowModal({ tableName, columns, onClose }: AddRowModalProps) {
  const [fieldValues, setFieldValues] = useState<string[]>(() =>
    columns.map((c) => {
      if (c.pk && c.type.toUpperCase() === 'INTEGER') return '';
      if (c.dflt_value !== null) {
        const trimmed = c.dflt_value.trim();
        if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
          return trimmed.slice(1, -1);
        }
        return trimmed;
      }
      return '';
    })
  );

  const [nullFlags, setNullFlags] = useState<boolean[]>(() =>
    columns.map((c) => c.pk && c.type.toUpperCase() === 'INTEGER')
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const values = columns.map((col, idx) =>
        coerceInsertFieldValue(fieldValues[idx], nullFlags[idx], col)
      );
      await insertRowInDb({ tableName, columns, values });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to insert row.');
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={
        <>
          Insert Row into <code>{tableName}</code>
        </>
      }
      size="lg"
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="modal-form">
        <div className="row-fields-scroll">
          {columns.map((col, idx) => {
            const isAutoPk = col.pk && col.type.toUpperCase() === 'INTEGER';
            const isBlob = col.type.toUpperCase().includes('BLOB');
            const isNull = nullFlags[idx];
            return (
              <div key={col.cid} className="form-group">
                <div className="form-group-header">
                  <label htmlFor={`add-row-col-${col.cid}`}>
                    <code>{col.name}</code>{' '}
                    <span className="col-type-hint">{col.type || 'ANY'}</span>
                    {col.pk && <span className="pk-pill">PK</span>}
                    {col.notnull && <span className="nn-tag">NOT NULL</span>}
                  </label>
                  <label className="checkbox-pill">
                    <input
                      type="checkbox"
                      checked={isNull}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setNullFlags((prev) => prev.map((v, i) => (i === idx ? checked : v)));
                      }}
                    />
                    NULL
                  </label>
                </div>
                <textarea
                  id={`add-row-col-${col.cid}`}
                  rows={1}
                  className="form-textarea"
                  disabled={isNull}
                  placeholder={
                    isAutoPk
                      ? 'Auto-increment (leave NULL or empty)'
                      : isBlob
                        ? "Hex bytes (e.g. 48 65 6C 6C 6F or X'48656C6C6F')"
                        : `Enter ${col.name}...`
                  }
                  value={isNull ? '' : fieldValues[idx]}
                  onChange={(e) => {
                    const val = e.target.value;
                    setFieldValues((prev) => prev.map((v, i) => (i === idx ? val : v)));
                  }}
                />
              </div>
            );
          })}
        </div>

        {error && <div className="modal-error">{error}</div>}

        <div className="modal-footer">
          <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary btn-sm" disabled={submitting}>
            <Plus size={14} />
            {submitting ? 'Inserting...' : 'Insert Row'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
