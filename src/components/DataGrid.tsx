import { useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { CellValue, ColumnInfo, QueryResult } from '../lib/sqlite/core/types';
import { exportAsCsv, exportAsJson } from '../lib/exportUtils';

interface DataGridProps {
  result: QueryResult | null;
  exportBaseName: string;
  // Editing support (enabled for tables in Browse mode)
  editable?: boolean;
  columnsMeta?: ColumnInfo[];
  onEditCell?: (originalRowIndex: number, colIndex: number, newValue: CellValue) => void;
  onDeleteRow?: (originalRowIndex: number) => void;
  onAddRowClick?: () => void;
  // View SQL inspection/editing
  onEditViewSql?: () => void;
  // Pagination & sorting for Browse mode
  totalRows?: number;
  page?: number;
  pageSize?: number;
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  sortColumn?: string | null;
  sortDirection?: 'ASC' | 'DESC';
  onSortChange?: (column: string) => void;
  searchTerm?: string;
  onSearchChange?: (term: string) => void;
}

interface InspectedCell {
  column: string;
  colIndex: number;
  originalRowIndex: number;
  displayRowNumber: number;
  value: CellValue;
}

type ValueEditType = 'TEXT' | 'INTEGER' | 'REAL' | 'BLOB' | 'NULL';

function bytesToSpacedHex(bytes: Uint8Array, maxBytes = 4096): string {
  const slice = bytes.byteLength > maxBytes ? bytes.subarray(0, maxBytes) : bytes;
  const parts = new Array<string>(slice.length);
  for (let i = 0; i < slice.length; i++) {
    parts[i] = slice[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return parts.join(' ');
}

function parseHexInput(raw: string): Uint8Array {
  let trimmed = raw.trim();
  if ((trimmed.startsWith("X'") || trimmed.startsWith("x'")) && trimmed.endsWith("'")) {
    trimmed = trimmed.slice(2, -1);
  }
  const clean = trimmed.replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Enter valid even-length hex bytes (e.g. 48 65 6C 6C 6F).');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function detectBlobImageDataUrl(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 8) return null;
  let mime: string | null = null;
  let slice = bytes;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    mime = 'image/png';
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    mime = 'image/jpeg';
  } else if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    mime = 'image/gif';
  } else if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    mime = 'image/webp';
  } else if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    mime = 'image/bmp';
  } else if (bytes.byteLength > 80 && bytes[78] === 0x42 && bytes[79] === 0x4d) {
    // Classic Access/Northwind OLE-wrapped BMP header (78-byte prefix)
    mime = 'image/bmp';
    slice = bytes.subarray(78);
  }
  if (!mime) return null;
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < slice.length; i += chunk) {
    bin += String.fromCharCode(...slice.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(bin)}`;
}

function downloadBlobFile(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function detectValueType(val: CellValue, colMeta?: ColumnInfo): ValueEditType {
  if (val === null) return 'NULL';
  if (val instanceof Uint8Array) return 'BLOB';
  if (typeof val === 'bigint') return 'INTEGER';
  if (typeof val === 'number') return Number.isInteger(val) ? 'INTEGER' : 'REAL';
  const upper = colMeta?.type.toUpperCase() ?? '';
  if (upper.includes('BLOB')) return 'BLOB';
  if (upper.includes('INT')) return 'INTEGER';
  if (upper.includes('REAL') || upper.includes('FLOAT')) return 'REAL';
  return 'TEXT';
}

function formatCellPreview(val: CellValue): {
  text: string;
  kind: 'null' | 'blob' | 'number' | 'text';
} {
  if (val === null) return { text: 'NULL', kind: 'null' };
  if (val instanceof Uint8Array) return { text: `BLOB (${val.byteLength} B)`, kind: 'blob' };
  if (typeof val === 'number' || typeof val === 'bigint') return { text: String(val), kind: 'number' };
  return { text: val, kind: 'text' };
}

function tryPrettyJson(val: string): string | null {
  const trimmed = val.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return null;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

export function DataGrid({
  result,
  exportBaseName,
  editable = false,
  columnsMeta,
  onEditCell,
  onDeleteRow,
  onAddRowClick,
  onEditViewSql,
  totalRows,
  page = 1,
  pageSize = 50,
  onPageChange,
  onPageSizeChange,
  sortColumn,
  sortDirection,
  onSortChange,
  searchTerm,
  onSearchChange,
}: DataGridProps) {
  const [inspected, setInspected] = useState<InspectedCell | null>(null);
  const [modalDraft, setModalDraft] = useState('');
  const [modalBlob, setModalBlob] = useState<Uint8Array | null>(null);
  const [modalType, setModalType] = useState<ValueEditType>('TEXT');
  const [modalError, setModalError] = useState<string | null>(null);
  const blobFileInputRef = useRef<HTMLInputElement | null>(null);

  // Quick inline double-click edit state
  const [inlineEdit, setInlineEdit] = useState<{
    displayRowIdx: number;
    originalRowIndex: number;
    colIdx: number;
    value: string;
  } | null>(null);

  if (!result) {
    return (
      <div className="empty-grid">
        Select a table from the sidebar or run a SQL query to view results.
      </div>
    );
  }

  if (result.columns.length === 0) {
    return (
      <div className="empty-grid">
        Query executed in {result.executionTimeMs.toFixed(1)} ms
        {result.rowsAffected !== undefined ? ` — ${result.rowsAffected} row(s) affected.` : '.'}
      </div>
    );
  }

  const totalCount = totalRows ?? result.values.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const showPagination = onPageChange !== undefined;

  const openInspector = (
    colName: string,
    colIndex: number,
    originalRowIndex: number,
    displayRowNumber: number,
    value: CellValue
  ) => {
    setInspected({ column: colName, colIndex, originalRowIndex, displayRowNumber, value });
    setModalError(null);
    const detected = detectValueType(value, columnsMeta?.[colIndex]);
    setModalType(detected);
    if (value === null) {
      setModalDraft('');
      setModalBlob(null);
    } else if (value instanceof Uint8Array) {
      setModalBlob(value);
      setModalDraft(value.byteLength <= 4096 ? bytesToSpacedHex(value, 4096) : '');
    } else if (typeof value === 'string') {
      setModalDraft(value);
      setModalBlob(null);
    } else {
      setModalDraft(String(value));
      setModalBlob(null);
    }
  };

  const commitModalSave = () => {
    if (!inspected || !onEditCell) return;
    try {
      let nextVal: CellValue;
      if (modalType === 'NULL') {
        nextVal = null;
      } else if (modalType === 'BLOB') {
        if (modalBlob && modalDraft.trim() === '' && modalBlob.byteLength > 4096) {
          nextVal = modalBlob;
        } else {
          nextVal = parseHexInput(modalDraft);
        }
      } else if (modalType === 'INTEGER') {
        const n = Number(modalDraft.trim());
        if (modalDraft.trim() === '' || Number.isNaN(n)) {
          setModalError('Enter a valid integer or switch type to NULL / TEXT.');
          return;
        }
        nextVal = Math.trunc(n);
      } else if (modalType === 'REAL') {
        const n = Number(modalDraft.trim());
        if (modalDraft.trim() === '' || Number.isNaN(n)) {
          setModalError('Enter a valid decimal number or switch type to NULL / TEXT.');
          return;
        }
        nextVal = n;
      } else {
        nextVal = modalDraft;
      }

      onEditCell(inspected.originalRowIndex, inspected.colIndex, nextVal);
      setInspected(null);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to save cell.');
    }
  };

  const commitInlineEdit = () => {
    if (!inlineEdit || !onEditCell) {
      setInlineEdit(null);
      return;
    }
    const { originalRowIndex, colIdx, value } = inlineEdit;
    const colMeta = columnsMeta?.[colIdx];
    const upperType = colMeta?.type.toUpperCase() ?? '';

    let nextVal: CellValue = value;
    if (value.toUpperCase() === 'NULL' && colMeta && !colMeta.notnull) {
      nextVal = null;
    } else if (upperType.includes('INT') && value.trim() !== '' && !Number.isNaN(Number(value))) {
      nextVal = Math.trunc(Number(value));
    } else if (
      (upperType.includes('REAL') || upperType.includes('FLOAT')) &&
      value.trim() !== '' &&
      !Number.isNaN(Number(value))
    ) {
      nextVal = Number(value);
    }

    onEditCell(originalRowIndex, colIdx, nextVal);
    setInlineEdit(null);
  };

  return (
    <div className="datagrid-wrapper">
      <div className="datagrid-toolbar">
        <div className="datagrid-toolbar-left">
          {onSearchChange !== undefined && (
            <div className="search-box">
              <Search size={14} className="search-icon" />
              <input
                type="text"
                placeholder="Filter rows..."
                value={searchTerm ?? ''}
                onChange={(e) => onSearchChange(e.target.value)}
              />
              {searchTerm && (
                <button
                  type="button"
                  className="icon-btn-tiny"
                  onClick={() => onSearchChange('')}
                  aria-label="Clear filter"
                >
                  <X size={13} />
                </button>
              )}
            </div>
          )}
          <span className="meta-pill">
            {totalCount.toLocaleString()} row{totalCount === 1 ? '' : 's'}
          </span>
          <span className="meta-pill">{result.executionTimeMs.toFixed(1)} ms</span>
          {editable && (
            <span className="edit-hint">Double-click a cell to edit inline, or click to open editor</span>
          )}
          {!editable && onEditViewSql && (
            <span className="edit-hint">Read-only view — edit its SQL query to change output</span>
          )}
        </div>

        <div className="datagrid-toolbar-right">
          {onEditViewSql && (
            <button type="button" className="btn-primary btn-sm" onClick={onEditViewSql}>
              <Code2 size={13} />
              View / Edit SQL
            </button>
          )}
          {editable && onAddRowClick && (
            <button type="button" className="btn-primary btn-sm" onClick={onAddRowClick}>
              <Plus size={13} />
              Add Row
            </button>
          )}
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => exportAsCsv(result, `${exportBaseName}.csv`)}
          >
            <Download size={13} />
            CSV
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => exportAsJson(result, `${exportBaseName}.json`)}
          >
            <Download size={13} />
            JSON
          </button>
        </div>
      </div>

      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th className="row-num-col">#</th>
              {result.columns.map((col) => {
                const isSorted = sortColumn === col;
                return (
                  <th
                    key={col}
                    className={onSortChange ? 'sortable-th' : ''}
                    onClick={() => onSortChange?.(col)}
                  >
                    <div className="th-inner">
                      <span>{col}</span>
                      {onSortChange && (
                        <span className="sort-icon">
                          {isSorted ? (
                            sortDirection === 'ASC' ? (
                              <ArrowUp size={12} />
                            ) : (
                              <ArrowDown size={12} />
                            )
                          ) : (
                            <ArrowUpDown size={12} className="sort-idle" />
                          )}
                        </span>
                      )}
                    </div>
                  </th>
                );
              })}
              {editable && onDeleteRow && <th className="actions-col" />}
            </tr>
          </thead>
          <tbody>
            {result.values.length === 0 ? (
              <tr>
                <td
                  colSpan={result.columns.length + 1 + (editable && onDeleteRow ? 1 : 0)}
                  className="no-rows-cell"
                >
                  No rows yet.
                  {editable && onAddRowClick && (
                    <>
                      {' '}
                      <button type="button" className="link-btn" onClick={onAddRowClick}>
                        Insert the first row
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ) : (
              result.values.map((row, rowIdx) => {
                const absoluteRowNum = showPagination
                  ? (page - 1) * pageSize + rowIdx + 1
                  : rowIdx + 1;
                const originalRowIndex = result.rowIndices?.[rowIdx] ?? rowIdx;

                return (
                  <tr key={`${originalRowIndex}-${rowIdx}`}>
                    <td className="row-num-col">{absoluteRowNum}</td>
                    {row.map((cell, colIdx) => {
                      const preview = formatCellPreview(cell);
                      const isInlineEditing =
                        inlineEdit?.displayRowIdx === rowIdx && inlineEdit?.colIdx === colIdx;

                      if (isInlineEditing) {
                        return (
                          <td key={colIdx} className="inline-edit-cell">
                            <input
                              type="text"
                              className="inline-edit-input"
                              value={inlineEdit.value}
                              autoFocus
                              onChange={(e) =>
                                setInlineEdit({ ...inlineEdit, value: e.target.value })
                              }
                              onBlur={commitInlineEdit}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitInlineEdit();
                                } else if (e.key === 'Escape') {
                                  setInlineEdit(null);
                                }
                              }}
                            />
                          </td>
                        );
                      }

                      return (
                        <td
                          key={colIdx}
                          className={`cell-${preview.kind}`}
                          onClick={() =>
                            openInspector(
                              result.columns[colIdx],
                              colIdx,
                              originalRowIndex,
                              absoluteRowNum,
                              cell
                            )
                          }
                          onDoubleClick={(e) => {
                            if (!editable || !onEditCell || cell instanceof Uint8Array) return;
                            e.stopPropagation();
                            setInspected(null);
                            setInlineEdit({
                              displayRowIdx: rowIdx,
                              originalRowIndex,
                              colIdx,
                              value: cell === null ? '' : String(cell),
                            });
                          }}
                          title={
                            editable
                              ? 'Click to inspect/edit • Double-click for quick inline edit'
                              : 'Click to inspect cell value'
                          }
                        >
                          {preview.kind === 'null' ? (
                            <span className="null-badge">NULL</span>
                          ) : preview.kind === 'blob' ? (
                            <span className="blob-badge">{preview.text}</span>
                          ) : (
                            <span className="cell-text">{preview.text}</span>
                          )}
                        </td>
                      );
                    })}
                    {editable && onDeleteRow && (
                      <td className="actions-col">
                        <button
                          type="button"
                          className="icon-btn-tiny danger-hover"
                          title="Delete row"
                          onClick={() => onDeleteRow(originalRowIndex)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {showPagination && (
        <div className="pagination-bar">
          <div className="pagination-info">
            Page {page} of {totalPages}
          </div>
          <div className="pagination-controls">
            {onPageSizeChange && (
              <select
                value={pageSize}
                onChange={(e) => onPageSizeChange(Number(e.target.value))}
                className="page-size-select"
                aria-label="Rows per page"
              >
                <option value={25}>25 / page</option>
                <option value={50}>50 / page</option>
                <option value={100}>100 / page</option>
                <option value={250}>250 / page</option>
              </select>
            )}
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={page <= 1}
              onClick={() => onPageChange(page - 1)}
            >
              <ChevronLeft size={14} />
              Prev
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={page >= totalPages}
              onClick={() => onPageChange(page + 1)}
            >
              Next
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
      )}

      {inspected && (
        <div className="modal-backdrop" onClick={() => setInspected(null)}>
          <div className="cell-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cell-modal-header">
              <div>
                <strong>{inspected.column}</strong>
                <span className="meta-pill" style={{ marginLeft: 8 }}>
                  Row #{inspected.displayRowNumber}
                </span>
              </div>
              <button
                type="button"
                className="icon-btn-tiny"
                onClick={() => setInspected(null)}
                aria-label="Close cell inspector"
              >
                <X size={16} />
              </button>
            </div>

            {editable && onEditCell ? (
              <div className="modal-form">
                <div className="cell-type-bar">
                  <div className="cell-type-tabs">
                    {(['TEXT', 'INTEGER', 'REAL', 'BLOB', 'NULL'] as ValueEditType[]).map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`chip-btn ${modalType === t ? 'chip-active' : ''}`}
                        onClick={() => {
                          setModalType(t);
                          setModalError(null);
                        }}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                  {modalType === 'TEXT' && tryPrettyJson(modalDraft) && (
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => {
                        const formatted = tryPrettyJson(modalDraft);
                        if (formatted) setModalDraft(formatted);
                      }}
                    >
                      Format JSON
                    </button>
                  )}
                  {modalType === 'BLOB' && (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        ref={blobFileInputRef}
                        type="file"
                        style={{ display: 'none' }}
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          if (!file) return;
                          const buf = new Uint8Array(await file.arrayBuffer());
                          setModalBlob(buf);
                          setModalDraft(buf.byteLength <= 4096 ? bytesToSpacedHex(buf, 4096) : '');
                          setModalError(null);
                        }}
                      />
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={() => blobFileInputRef.current?.click()}
                      >
                        <Upload size={12} style={{ marginRight: 4 }} />
                        Upload File
                      </button>
                      {modalBlob && modalBlob.byteLength > 0 && (
                        <button
                          type="button"
                          className="chip-btn"
                          onClick={() =>
                            downloadBlobFile(modalBlob, `${inspected.column}_row${inspected.displayRowNumber}.bin`)
                          }
                        >
                          <Download size={12} style={{ marginRight: 4 }} />
                          Download
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {modalType === 'NULL' ? (
                  <div className="null-editor-notice">
                    This cell will be saved as SQL <code>NULL</code>.
                  </div>
                ) : modalType === 'BLOB' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {modalBlob && detectBlobImageDataUrl(modalBlob) && (
                      <div style={{ textAlign: 'center', padding: 8, background: 'var(--bg-subtle, rgba(255,255,255,0.03))', borderRadius: 6 }}>
                        <img
                          src={detectBlobImageDataUrl(modalBlob)!}
                          alt={`${inspected.column} preview`}
                          style={{ maxWidth: '100%', maxHeight: 180, objectFit: 'contain', borderRadius: 4 }}
                        />
                      </div>
                    )}
                    {modalBlob && modalBlob.byteLength > 4096 && modalDraft === '' ? (
                      <div className="null-editor-notice">
                        Binary BLOB ({modalBlob.byteLength.toLocaleString()} bytes). Upload a file to replace, or type hex bytes below to overwrite.
                      </div>
                    ) : null}
                    <textarea
                      className="cell-editor-textarea"
                      rows={6}
                      placeholder="Hex bytes (e.g. 48 65 6C 6C 6F) or X'48656C6C6F'"
                      value={modalDraft}
                      onChange={(e) => setModalDraft(e.target.value)}
                      spellCheck={false}
                    />
                  </div>
                ) : (
                  <textarea
                    className="cell-editor-textarea"
                    rows={8}
                    value={modalDraft}
                    onChange={(e) => setModalDraft(e.target.value)}
                    autoFocus
                    spellCheck={false}
                  />
                )}

                {modalError && <div className="modal-error">{modalError}</div>}

                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => setInspected(null)}
                  >
                    Cancel
                  </button>
                  <button type="button" className="btn-primary btn-sm" onClick={commitModalSave}>
                    <Check size={14} />
                    Save Cell
                  </button>
                </div>
              </div>
            ) : inspected.value instanceof Uint8Array ? (
              <div className="modal-form">
                {detectBlobImageDataUrl(inspected.value) && (
                  <div style={{ textAlign: 'center', padding: 8, background: 'var(--bg-subtle, rgba(255,255,255,0.03))', borderRadius: 6 }}>
                    <img
                      src={detectBlobImageDataUrl(inspected.value)!}
                      alt={`${inspected.column} preview`}
                      style={{ maxWidth: '100%', maxHeight: 220, objectFit: 'contain', borderRadius: 4 }}
                    />
                  </div>
                )}
                <pre className="cell-modal-body">
                  {`BLOB (${inspected.value.byteLength.toLocaleString()} bytes)\n\nHex preview:\n${bytesToSpacedHex(inspected.value, 256)}${inspected.value.byteLength > 256 ? ' ...' : ''}`}
                </pre>
                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() =>
                      downloadBlobFile(
                        inspected.value as Uint8Array,
                        `${inspected.column}_row${inspected.displayRowNumber}.bin`
                      )
                    }
                  >
                    <Download size={14} />
                    Download BLOB
                  </button>
                </div>
              </div>
            ) : (
              <pre className="cell-modal-body">
                {inspected.value === null
                  ? 'NULL'
                  : typeof inspected.value === 'string'
                    ? (tryPrettyJson(inspected.value) ?? inspected.value)
                    : String(inspected.value)}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
