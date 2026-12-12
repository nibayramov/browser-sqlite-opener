import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  Maximize2,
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

const ROW_HEIGHT_PX = 32;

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
    dirty: boolean;
  } | null>(null);

  const rowCount = result?.values.length ?? 0;
  const { startIndex, endIndex, paddingTop, paddingBottom } = useVirtualRows({
    scrollRef,
    totalCount: rowCount,
    rowHeight: ROW_HEIGHT_PX,
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [exportBaseName, page]);

  if (!result) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-text-muted">
        Select a table from the sidebar or run a SQL query to view results.
      </div>
    );
  }

  if (result.columns.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-text-muted">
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
    if (!inlineEdit.dirty) {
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
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border bg-bg-elevated px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          {onSearchChange !== undefined && (
            <div className="flex items-center gap-1.5 rounded-md border border-border bg-bg px-2 py-1">
              <Search size={14} className="text-text-muted" />
              <input
                type="text"
                className="w-[180px] border-0 bg-transparent text-xs text-text outline-none"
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
            <span className="text-[11px] text-text-muted">
              Click a cell to edit inline, or expand for full editor
            </span>
          )}
          {!editable && onEditViewSql && (
            <span className="text-[11px] text-text-muted">
              Read-only view — edit its SQL query to change output
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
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

      <div ref={scrollRef} className="flex-1 overflow-auto overscroll-contain [overflow-anchor:none]">
        <table className="data-table">
          <thead>
            <tr>
              <th className="row-num-col">#</th>
              {result.columns.map((col) => {
                const isSorted = sortColumn === col;
                return (
                  <th
                    key={col}
                    className={
                      onSortChange ? 'cursor-pointer select-none hover:bg-bg-hover' : ''
                    }
                    onClick={() => onSortChange?.(col)}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span>{col}</span>
                      {onSortChange && (
                        <span className="inline-flex text-accent">
                          {isSorted ? (
                            sortDirection === 'ASC' ? (
                              <ArrowUp size={12} />
                            ) : (
                              <ArrowDown size={12} />
                            )
                          ) : (
                            <ArrowUpDown size={12} className="text-text-muted opacity-45" />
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
                      <button
                        type="button"
                        className="cursor-pointer border-0 bg-transparent p-0 font-inherit text-accent underline"
                        onClick={onAddRowClick}
                      >
                        Insert the first row
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ) : (
              <>
                {paddingTop > 0 && (
                  <tr aria-hidden="true" className="virtual-spacer-row">
                    <td
                      colSpan={colSpanCount}
                      style={{ height: paddingTop, padding: 0, border: 0 }}
                    />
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

                        const canInlineEdit =
                          editable && Boolean(onEditCell) && !(cell instanceof Uint8Array);

                        const openModal = () => {
                          setInlineEdit(null);
                          setInspected({
                            column: result.columns[colIdx],
                            colIndex: colIdx,
                            originalRowIndex,
                            displayRowNumber: absoluteRowNum,
                            value: cell,
                          });
                        };

                        if (isInlineEditing) {
                          return (
                            <td key={colIdx} className="inline-edit-cell relative">
                              <input
                                type="text"
                                className="block h-8 w-full min-w-[90px] border-0 bg-bg py-0 pl-2.5 pr-7 font-mono text-xs text-text shadow-[inset_0_0_0_2px_var(--accent)] outline-none"
                                value={inlineEdit.value}
                                autoFocus
                                onChange={(e) =>
                                  setInlineEdit({
                                    ...inlineEdit,
                                    value: e.target.value,
                                    dirty: true,
                                  })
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
                              <button
                                type="button"
                                className="icon-btn-tiny absolute right-1 top-1/2 -translate-y-1/2 bg-bg/90"
                                title="Open full editor"
                                aria-label="Open full editor"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openModal();
                                }}
                              >
                                <Maximize2 size={11} />
                              </button>
                            </td>
                          );
                        }

                        return (
                          <td
                            key={colIdx}
                            className={`group relative ${preview.kind === 'number' ? 'cell-numeric' : ''}`}
                            onClick={() => {
                              if (canInlineEdit) {
                                setInlineEdit({
                                  displayRowIdx: rowIdx,
                                  originalRowIndex,
                                  colIdx,
                                  value: cell === null ? '' : String(cell),
                                  dirty: false,
                                });
                              } else {
                                openModal();
                              }
                            }}
                            title={
                              canInlineEdit
                                ? 'Click to edit inline'
                                : cell instanceof Uint8Array
                                  ? 'Click to inspect/edit BLOB'
                                  : 'Click to inspect cell value'
                            }
                          >
                            {preview.kind === 'null' ? (
                              <span className="rounded bg-cell-null-bg px-1.5 py-0.5 text-[11px] font-medium text-text-muted">
                                NULL
                              </span>
                            ) : preview.kind === 'blob' ? (
                              <span className="rounded bg-cell-blob-bg px-1.5 py-0.5 text-[11px] font-medium text-cell-blob-text">
                                {preview.text}
                              </span>
                            ) : (
                              <span>{preview.text}</span>
                            )}
                            {canInlineEdit && (
                              <button
                                type="button"
                                className="icon-btn-tiny absolute right-1 top-1/2 -translate-y-1/2 bg-bg-elevated/95 opacity-0 transition-opacity group-hover:opacity-100"
                                title="Open full editor"
                                aria-label="Open full editor"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openModal();
                                }}
                              >
                                <Maximize2 size={11} />
                              </button>
                            )}
                          </td>
                        );
                      })}
                      {editable && onDeleteRow && (
                        <td className="actions-col">
                          <button
                            type="button"
                            className="icon-btn-tiny hover:bg-danger-bg hover:text-danger"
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
                  <tr aria-hidden="true" className="virtual-spacer-row">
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
        <div className="flex items-center justify-between border-t border-border bg-bg-elevated px-3 py-2 text-xs">
          <div className="tabular-nums text-text-muted">
            Page {page} of {totalPages}
          </div>
          <div className="flex items-center gap-2">
            {onPageSizeChange && (
              <select
                value={pageSize}
                onChange={(e) => onPageSizeChange(Number(e.target.value))}
                className="rounded-md border border-border bg-bg px-2 py-1 text-xs tabular-nums text-text outline-none focus:border-accent"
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
