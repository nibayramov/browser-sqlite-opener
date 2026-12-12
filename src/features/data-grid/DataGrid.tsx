import { useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { CellValue, ColumnInfo, QueryResult } from '../../lib/sqlite/core/types';
import { coerceInlineCellValue, formatCellPreview } from '../../services/cellCodec';
import { exportAsCsv, exportAsJson } from '../../services/exportService';
import { CellInspectorModal, type InspectedCell } from './CellInspectorModal';
import { useVirtualRows } from './useVirtualRows';

const ROW_HEIGHT_PX = 31;

interface DataGridProps {
  result: QueryResult | null;
  exportBaseName: string;
  editable?: boolean;
  columnsMeta?: ColumnInfo[];
  onEditCell?: (originalRowIndex: number, colIndex: number, newValue: CellValue) => Promise<void> | void;
  onDeleteRow?: (originalRowIndex: number) => Promise<void> | void;
  onAddRowClick?: () => void;
  onEditViewSql?: () => void;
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
  const scrollRef = useRef<HTMLDivElement>(null);
  const [inspected, setInspected] = useState<InspectedCell | null>(null);
  const [inlineEdit, setInlineEdit] = useState<{
    displayRowIdx: number;
    originalRowIndex: number;
    colIdx: number;
    value: string;
  } | null>(null);

  const rowCount = result?.values.length ?? 0;
  const { startIndex, endIndex, paddingTop, paddingBottom } = useVirtualRows({
    scrollRef,
    totalCount: rowCount,
    rowHeight: ROW_HEIGHT_PX,
  });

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
  const colSpanCount = result.columns.length + 1 + (editable && onDeleteRow ? 1 : 0);

  const commitInlineEdit = () => {
    if (!inlineEdit || !onEditCell) {
      setInlineEdit(null);
      return;
    }
    const { originalRowIndex, colIdx, value } = inlineEdit;
    const nextVal = coerceInlineCellValue(value, columnsMeta?.[colIdx]);
    onEditCell(originalRowIndex, colIdx, nextVal);
    setInlineEdit(null);
  };

  const visibleRows = result.values.slice(startIndex, endIndex);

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
            <span className="edit-hint">
              Double-click a cell to edit inline, or click to open editor
            </span>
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

      <div ref={scrollRef} className="table-scroll">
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
                <td colSpan={colSpanCount} className="no-rows-cell">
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
              <>
                {paddingTop > 0 && (
                  <tr aria-hidden="true">
                    <td colSpan={colSpanCount} style={{ height: paddingTop, padding: 0, border: 0 }} />
                  </tr>
                )}
                {visibleRows.map((row, sliceIdx) => {
                  const rowIdx = startIndex + sliceIdx;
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
                              setInspected({
                                column: result.columns[colIdx],
                                colIndex: colIdx,
                                originalRowIndex,
                                displayRowNumber: absoluteRowNum,
                                value: cell,
                              })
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
                })}
                {paddingBottom > 0 && (
                  <tr aria-hidden="true">
                    <td
                      colSpan={colSpanCount}
                      style={{ height: paddingBottom, padding: 0, border: 0 }}
                    />
                  </tr>
                )}
              </>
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
        <CellInspectorModal
          inspected={inspected}
          editable={editable}
          colMeta={columnsMeta?.[inspected.colIndex]}
          onClose={() => setInspected(null)}
          onSave={onEditCell}
        />
      )}
    </div>
  );
}
