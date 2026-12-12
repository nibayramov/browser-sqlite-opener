import { Plus } from 'lucide-react';
import { memo, useCallback, useState } from 'react';
import type { ColumnInfo } from '../../lib/sqlite/core/types';
import { coerceInsertFieldValue } from '../../services/cellCodec';
import { insertRowInDb } from '../../stores/dbStore';
import { Modal } from '../../ui/Modal';

interface AddRowFieldProps {
  col: ColumnInfo;
  idx: number;
  value: string;
  isNull: boolean;
  onChangeValue: (idx: number, val: string) => void;
  onToggleNull: (idx: number, checked: boolean) => void;
}

const AddRowField = memo(function AddRowField({
  col,
  idx,
  value,
  isNull,
  onChangeValue,
  onToggleNull,
}: AddRowFieldProps) {
  const isAutoPk = col.pk && col.type.toUpperCase() === 'INTEGER';
  const isBlob = col.type.toUpperCase().includes('BLOB');

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <label
          htmlFor={`add-row-col-${col.cid}`}
          className="flex items-center gap-1.5 text-xs font-medium text-text"
        >
          <code>{col.name}</code>{' '}
          <span className="font-mono text-[11px] text-text-muted">
            {col.type || 'ANY'}
          </span>
          {col.pk && (
            <span className="rounded bg-warning-bg px-1.5 py-0.5 text-[11px] font-semibold leading-none text-warning">
              PK
            </span>
          )}
          {col.notnull && (
            <span className="rounded-sm border border-border px-1.5 py-0.5 text-[11px] leading-none text-text-muted">
              NOT NULL
            </span>
          )}
        </label>
        <label className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-border bg-bg px-2 py-1 text-[11px]">
          <input
            type="checkbox"
            checked={isNull}
            onChange={(e) => onToggleNull(idx, e.target.checked)}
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
        value={isNull ? '' : value}
        onChange={(e) => onChangeValue(idx, e.target.value)}
      />
    </div>
  );
});

interface AddRowModalProps {
  tableName: string;
  columns: ColumnInfo[];
  onClose: () => void;
}

export const AddRowModal = memo(function AddRowModal({
  tableName,
  columns,
  onClose,
}: AddRowModalProps) {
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
    }),
  );

  const [nullFlags, setNullFlags] = useState<boolean[]>(() =>
    columns.map((c) => c.pk && c.type.toUpperCase() === 'INTEGER'),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleChangeValue = useCallback((idx: number, val: string) => {
    setFieldValues((prev) => prev.map((v, i) => (i === idx ? val : v)));
  }, []);

  const handleToggleNull = useCallback((idx: number, checked: boolean) => {
    setNullFlags((prev) => prev.map((v, i) => (i === idx ? checked : v)));
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const values = columns.map((col, idx) =>
        coerceInsertFieldValue(fieldValues[idx], nullFlags[idx], col),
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
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-3 overflow-y-auto p-3.5"
      >
        <div className="flex max-h-[55vh] flex-col gap-2.5 overflow-y-auto pr-1">
          {columns.map((col, idx) => (
            <AddRowField
              key={col.cid}
              col={col}
              idx={idx}
              value={fieldValues[idx]}
              isNull={nullFlags[idx]}
              onChangeValue={handleChangeValue}
              onToggleNull={handleToggleNull}
            />
          ))}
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
            <Plus size={14} />
            {submitting ? 'Inserting...' : 'Insert Row'}
          </button>
        </div>
      </form>
    </Modal>
  );
});
