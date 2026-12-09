import { useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { CellValue, ColumnInfo, NewColumnDraft } from '../lib/sqlite/core/types';

const SQLITE_TYPES = ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB'];

interface CreateTableModalProps {
  onClose: () => void;
  onCreate: (tableName: string, columns: NewColumnDraft[]) => void;
}

export function CreateTableModal({ onClose, onCreate }: CreateTableModalProps) {
  const [tableName, setTableName] = useState('');
  const [columns, setColumns] = useState<NewColumnDraft[]>([
    { name: 'id', type: 'INTEGER', pk: true, notnull: true, dflt_value: '' },
    { name: 'title', type: 'TEXT', pk: false, notnull: true, dflt_value: '' },
  ]);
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

  const handleSubmit = (e: React.FormEvent) => {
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
    try {
      onCreate(trimmed, validCols);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create table.');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()}>
        <div className="cell-modal-header">
          <strong>Create New Table</strong>
          <button type="button" className="icon-btn-tiny" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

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
            <button type="submit" className="btn-primary btn-sm">
              Create Table
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface AddColumnModalProps {
  tableName: string;
  onClose: () => void;
  onAddColumn: (tableName: string, col: NewColumnDraft) => void;
}

export function AddColumnModal({ tableName, onClose, onAddColumn }: AddColumnModalProps) {
  const [draft, setDraft] = useState<NewColumnDraft>({
    name: '',
    type: 'TEXT',
    pk: false,
    notnull: false,
    dflt_value: '',
  });
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      setError('Column name is required.');
      return;
    }
    try {
      onAddColumn(tableName, draft);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add column.');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="cell-modal-header">
          <strong>
            Add Column to <code>{tableName}</code>
          </strong>
          <button type="button" className="icon-btn-tiny" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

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
            <button type="submit" className="btn-primary btn-sm">
              Add Column
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface AddRowModalProps {
  tableName: string;
  columns: ColumnInfo[];
  onClose: () => void;
  onInsertRow: (values: CellValue[]) => void;
}

export function AddRowModal({ tableName, columns, onClose, onInsertRow }: AddRowModalProps) {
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
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsedValues: CellValue[] = columns.map((col, idx) => {
        if (nullFlags[idx]) return null;
        const raw = fieldValues[idx];
        const upperType = col.type.toUpperCase();

        if (col.pk && upperType === 'INTEGER' && raw.trim() === '') {
          return null; // Auto-assign next rowid
        }
        if (upperType.includes('INT')) {
          if (raw.trim() === '') return null;
          const n = Number(raw);
          if (Number.isNaN(n)) throw new Error(`"${col.name}" expects an integer.`);
          return Math.trunc(n);
        }
        if (upperType.includes('REAL') || upperType.includes('FLOAT') || upperType.includes('DOUBLE')) {
          if (raw.trim() === '') return null;
          const n = Number(raw);
          if (Number.isNaN(n)) throw new Error(`"${col.name}" expects a number.`);
          return n;
        }
        if (upperType.includes('BLOB')) {
          const trimmed = raw.trim();
          if (trimmed === '') return new Uint8Array(0);
          const unwrapped =
            (trimmed.startsWith("X'") || trimmed.startsWith("x'")) && trimmed.endsWith("'")
              ? trimmed.slice(2, -1)
              : trimmed.replace(/^0x/i, '');
          const cleaned = unwrapped.replace(/[\s:_-]+/g, '');
          if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(cleaned)) {
            throw new Error(`"${col.name}" expects valid even-length hex bytes (e.g. 48 65 6C 6C 6F).`);
          }
          const bytes = new Uint8Array(cleaned.length / 2);
          for (let i = 0; i < cleaned.length; i += 2) {
            bytes[i / 2] = parseInt(cleaned.slice(i, i + 2), 16);
          }
          return bytes;
        }
        return raw;
      });

      onInsertRow(parsedValues);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to insert row.');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()}>
        <div className="cell-modal-header">
          <strong>
            Insert Row into <code>{tableName}</code>
          </strong>
          <button type="button" className="icon-btn-tiny" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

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
            <button type="submit" className="btn-primary btn-sm">
              <Plus size={14} />
              Insert Row
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function extractSelectFromViewSql(fullSql?: string | null): string {
  if (!fullSql) return '';
  const match = fullSql.match(/\bAS\s+([\s\S]+)$/i);
  return (match ? match[1] : fullSql).trim().replace(/;+\s*$/, '');
}

interface ViewModalProps {
  mode: 'create' | 'edit';
  initialName?: string;
  initialFullSql?: string | null;
  defaultTable?: string;
  onClose: () => void;
  onSave: (name: string, selectSql: string) => void;
  onOpenInEditor?: (sql: string) => void;
}

export function ViewModal({
  mode,
  initialName = '',
  initialFullSql,
  defaultTable,
  onClose,
  onSave,
  onOpenInEditor,
}: ViewModalProps) {
  const [viewName, setViewName] = useState(initialName);
  const [selectSql, setSelectSql] = useState(() => {
    if (mode === 'edit') return extractSelectFromViewSql(initialFullSql);
    return defaultTable ? `SELECT *\nFROM "${defaultTable}"\nLIMIT 100` : 'SELECT 1 AS example';
  });
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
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
    try {
      onSave(trimmedName, trimmedSql);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save view.');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()}>
        <div className="cell-modal-header">
          <strong>
            {mode === 'edit' ? (
              <>
                View SQL: <code>{initialName}</code>
              </>
            ) : (
              'Create New View'
            )}
          </strong>
          <button type="button" className="icon-btn-tiny" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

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
              <span className="col-type-hint">Saved as CREATE VIEW &quot;{viewName.trim() || 'name'}&quot; AS ...</span>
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
            {onOpenInEditor && (
              <button
                type="button"
                className="btn-secondary btn-sm"
                style={{ marginRight: 'auto' }}
                onClick={() => {
                  onOpenInEditor(selectSql.trim().replace(/;+\s*$/, '') + ';');
                  onClose();
                }}
              >
                Open in SQL Editor
              </button>
            )}
            <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn-primary btn-sm">
              {mode === 'edit' ? 'Save View' : 'Create View'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
