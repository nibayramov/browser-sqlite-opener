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
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type {
  CellValue,
  ColumnInfo,
  QueryResult,
} from '../../lib/sqlite/core/types';
import {
  coerceInlineCellValue,
  formatCellPreview,
} from '../../services/cellCodec';
import { exportAsCsv, exportAsJson } from '../../services/exportService';
import type { InspectedCell } from './CellInspectorModal';
import { useVirtualRows } from './useVirtualRows';

const CellInspectorModal = lazy(() =>
  import('./CellInspectorModal').then((m) => ({
    default: m.CellInspectorModal,
  })),
);

const ROW_HEIGHT_PX = 32;
const SEARCH_DEBOUNCE_MS = 150;

interface DataGridProps {
  result: QueryResult | null;
  exportBaseName: string;
  editable?: boolean;
  columnsMeta?: ColumnInfo[];
  onEditCell?: (
    originalRowIndex: number,
    colIndex: number,
    newValue: CellValue,
  ) => Promise<void> | void;
  onDeleteRow?: (originalRowIndex: number) => Promise<void> | void;
  onAddRowClick?: () => void;
  onEditViewSql?: () => void;
  totalRows?: number;
  page?: number;
  pageSize?: number;
  onPageChange?: (page: number) => void;
  onPrefetchPage?: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  sortColumn?: string | null;
  sortDirection?: 'ASC' | 'DESC';
  onSortChange?: (column: string) => void;
  searchTerm?: string;
  onSearchChange?: (term: string) => void;
}

interface InlineCellEditorProps {
  initialValue: string;
  onCommit: (value: string, dirty: boolean) => void;
  onCancel: () => void;
  onExpand: () => void;
}

/** Self-contained inline input so keystrokes only re-render this single cell. */
const InlineCellEditor = memo(function InlineCellEditor({
  initialValue,
  onCommit,
  onCancel,
  onExpand,
}: InlineCellEditorProps) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const dirtyRef = useRef(false);
  const committedRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const commitOnce = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCommit(value, dirtyRef.current);
  };

  return (
    <td className="inline-edit-cell relative">
      <input
        ref={inputRef}
        type="text"
        className="block h-8 w-full min-w-[90px] border-0 bg-bg py-0 pl-2.5 pr-7 font-mono text-xs text-text shadow-[inset_0_0_0_2px_var(--accent)] outline-none"
        value={value}
        onChange={(e) => {
          dirtyRef.current = true;
          setValue(e.target.value);
        }}
        onBlur={commitOnce}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitOnce();
          } else if (e.key === 'Escape') {
            committedRef.current = true;
            onCancel();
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
          committedRef.current = true;
          onExpand();
        }}
      >
        <Maximize2 size={11} />
      </button>
    </td>
  );
});

interface DataGridToolbarProps {
  result: QueryResult;
  exportBaseName: string;
  totalCount: number;
  editable: boolean;
  onAddRowClick?: () => void;
  onEditViewSql?: () => void;
  searchTerm?: string;
  onSearchChange?: (term: string) => void;
}

const DataGridToolbar = memo(function DataGridToolbar({
  result,
  exportBaseName,
  totalCount,
  editable,
  onAddRowClick,
  onEditViewSql,
  searchTerm,
  onSearchChange,
}: DataGridToolbarProps) {
  const [localSearch, setLocalSearch] = useState(searchTerm ?? '');
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setLocalSearch(searchTerm ?? '');
  }, [searchTerm]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    };
  }, []);

  const handleInputChange = (next: string) => {
    setLocalSearch(next);
    if (!onSearchChange) return;
    if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      onSearchChange(next);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleClear = () => {
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setLocalSearch('');
    onSearchChange?.('');
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border bg-bg-elevated px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        {onSearchChange !== undefined && (
          <div className="flex items-center gap-1.5 rounded-md border border-border bg-bg px-2 py-1">
            <Search size={14} className="text-text-muted" />
            <input
              type="text"
              className="w-[180px] border-0 bg-transparent text-xs text-text outline-none"
              placeholder="Filter rows..."
              value={localSearch}
              onChange={(e) => handleInputChange(e.target.value)}
            />
            {localSearch && (
              <button
                type="button"
                className="icon-btn-tiny"
                onClick={handleClear}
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
        <span className="meta-pill">
          {result.executionTimeMs.toFixed(1)} ms
        </span>
        {editable && (
          <span className="text-[11px] text-text-muted">
            Click a cell to edit inline, or double-click for full editor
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
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={onEditViewSql}
          >
            <Code2 size={13} />
            View / Edit SQL
          </button>
        )}
        {editable && onAddRowClick && (
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={onAddRowClick}
          >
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
  );
});

interface DataGridHeaderProps {
  columns: string[];
  sortColumn?: string | null;
  sortDirection?: 'ASC' | 'DESC';
  onSortChange?: (column: string) => void;
  showActionsCol: boolean;
}

const DataGridHeader = memo(function DataGridHeader({
  columns,
  sortColumn,
  sortDirection,
  onSortChange,
  showActionsCol,
}: DataGridHeaderProps) {
  return (
    <thead>
      <tr>
        <th className="row-num-col">#</th>
        {columns.map((col) => {
          const isSorted = sortColumn === col;
          return (
            <th
              key={col}
              className={
                onSortChange
                  ? 'cursor-pointer select-none hover:bg-bg-hover'
                  : ''
              }
              onClick={onSortChange ? () => onSortChange(col) : undefined}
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
                      <ArrowUpDown
                        size={12}
                        className="text-text-muted opacity-45"
                      />
                    )}
                  </span>
                )}
              </div>
            </th>
          );
        })}
        {showActionsCol && <th className="actions-col" />}
      </tr>
    </thead>
  );
});

interface DataGridRowProps {
  row: CellValue[];
  rowIdx: number;
  absoluteRowNum: number;
  editingColIdx: number | null;
  showActionsCol: boolean;
  onCommitInlineEdit: (value: string, dirty: boolean) => void;
  onCancelInlineEdit: () => void;
  onExpandInlineEdit: () => void;
}

const DataGridRow = memo(function DataGridRow({
  row,
  rowIdx,
  absoluteRowNum,
  editingColIdx,
  showActionsCol,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onExpandInlineEdit,
}: DataGridRowProps) {
  return (
    <tr data-row-idx={rowIdx}>
      <td className="row-num-col">{absoluteRowNum}</td>
      {row.map((cell, colIdx) => {
        if (editingColIdx === colIdx) {
          return (
            <InlineCellEditor
              // biome-ignore lint/suspicious/noArrayIndexKey: column positions are fixed per result set
              key={colIdx}
              initialValue={cell === null ? '' : String(cell)}
              onCommit={onCommitInlineEdit}
              onCancel={onCancelInlineEdit}
              onExpand={onExpandInlineEdit}
            />
          );
        }

        const preview = formatCellPreview(cell);
        return (
          <td
            // biome-ignore lint/suspicious/noArrayIndexKey: column positions are fixed per result set
            key={colIdx}
            data-col-idx={colIdx}
            className={preview.kind === 'number' ? 'cell-numeric' : undefined}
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
              preview.text
            )}
          </td>
        );
      })}
      {showActionsCol && (
        <td className="actions-col">
          <button
            type="button"
            data-action="delete-row"
            className="icon-btn-tiny hover:bg-danger-bg hover:text-danger"
            title="Delete row"
            aria-label="Delete row"
          >
            <Trash2 size={13} />
          </button>
        </td>
      )}
    </tr>
  );
});

interface DataGridPaginationProps {
  page: number;
  totalPages: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPrefetchPage?: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
}

const DataGridPagination = memo(function DataGridPagination({
  page,
  totalPages,
  pageSize,
  onPageChange,
  onPrefetchPage,
  onPageSizeChange,
}: DataGridPaginationProps) {
  return (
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
          onMouseEnter={() => {
            if (page > 1) onPrefetchPage?.(page - 1);
          }}
          onPointerDown={() => {
            if (page > 1) onPrefetchPage?.(page - 1);
          }}
          onClick={() => onPageChange(page - 1)}
        >
          <ChevronLeft size={14} />
          Prev
        </button>
        <button
          type="button"
          className="btn-secondary btn-sm"
          disabled={page >= totalPages}
          onMouseEnter={() => {
            if (page < totalPages) onPrefetchPage?.(page + 1);
          }}
          onPointerDown={() => {
            if (page < totalPages) onPrefetchPage?.(page + 1);
          }}
          onClick={() => onPageChange(page + 1)}
        >
          Next
          <ChevronRight size={14} />
        </button>
      </div>
    </div>
  );
});

export const DataGrid = memo(function DataGrid({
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
  onPrefetchPage,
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
  } | null>(null);

  const rowCount = result?.values.length ?? 0;
  const { startIndex, endIndex, paddingTop, paddingBottom } = useVirtualRows({
    scrollRef,
    totalCount: rowCount,
    rowHeight: ROW_HEIGHT_PX,
  });

  // Reset scroll synchronously before paint so page turns never flash the previous scroll offset.
  useLayoutEffect(() => {
    void exportBaseName;
    void page;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    setInlineEdit(null);
  }, [exportBaseName, page]);

  const showPagination = onPageChange !== undefined;
  const showActionsCol = editable && Boolean(onDeleteRow);

  const openInspectorForCell = useCallback(
    (rowIdx: number, colIdx: number) => {
      if (!result) return;
      const row = result.values[rowIdx];
      if (!row) return;
      const originalRowIndex = result.rowIndices?.[rowIdx] ?? rowIdx;
      const absoluteRowNum = showPagination
        ? (page - 1) * pageSize + rowIdx + 1
        : rowIdx + 1;
      setInlineEdit(null);
      setInspected({
        column: result.columns[colIdx],
        colIndex: colIdx,
        originalRowIndex,
        displayRowNumber: absoluteRowNum,
        value: row[colIdx],
      });
    },
    [result, showPagination, page, pageSize],
  );

  const handleCommitInlineEdit = useCallback(
    (value: string, dirty: boolean) => {
      setInlineEdit((current) => {
        if (current && dirty && onEditCell) {
          const nextVal = coerceInlineCellValue(
            value,
            columnsMeta?.[current.colIdx],
          );
          onEditCell(current.originalRowIndex, current.colIdx, nextVal);
        }
        return null;
      });
    },
    [onEditCell, columnsMeta],
  );

  const handleCancelInlineEdit = useCallback(() => {
    setInlineEdit(null);
  }, []);

  const handleExpandInlineEdit = useCallback(() => {
    if (!inlineEdit) return;
    openInspectorForCell(inlineEdit.displayRowIdx, inlineEdit.colIdx);
  }, [inlineEdit, openInspectorForCell]);

  // Delegated click handler avoids allocating per-cell closures across rows × columns.
  const handleTbodyClick = useCallback(
    (e: React.MouseEvent<HTMLTableSectionElement>) => {
      if (!result) return;
      const target = e.target as HTMLElement;

      const deleteBtn = target.closest<HTMLElement>(
        '[data-action="delete-row"]',
      );
      if (deleteBtn && onDeleteRow) {
        const tr = deleteBtn.closest<HTMLTableRowElement>('tr[data-row-idx]');
        if (!tr) return;
        const rowIdx = Number(tr.dataset.rowIdx);
        const originalRowIndex = result.rowIndices?.[rowIdx] ?? rowIdx;
        onDeleteRow(originalRowIndex);
        return;
      }

      const td = target.closest<HTMLTableCellElement>('td[data-col-idx]');
      if (!td) return;
      const tr = td.closest<HTMLTableRowElement>('tr[data-row-idx]');
      if (!tr) return;

      const rowIdx = Number(tr.dataset.rowIdx);
      const colIdx = Number(td.dataset.colIdx);
      const cell = result.values[rowIdx]?.[colIdx];
      if (cell === undefined) return;

      const canInlineEdit =
        editable && Boolean(onEditCell) && !(cell instanceof Uint8Array);
      if (canInlineEdit && !e.altKey && !e.metaKey) {
        const originalRowIndex = result.rowIndices?.[rowIdx] ?? rowIdx;
        setInlineEdit({ displayRowIdx: rowIdx, originalRowIndex, colIdx });
      } else {
        openInspectorForCell(rowIdx, colIdx);
      }
    },
    [result, editable, onEditCell, onDeleteRow, openInspectorForCell],
  );

  const handleTbodyDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLTableSectionElement>) => {
      const target = e.target as HTMLElement;
      const td = target.closest<HTMLTableCellElement>('td[data-col-idx]');
      if (!td) return;
      const tr = td.closest<HTMLTableRowElement>('tr[data-row-idx]');
      if (!tr) return;
      openInspectorForCell(
        Number(tr.dataset.rowIdx),
        Number(td.dataset.colIdx),
      );
    },
    [openInspectorForCell],
  );

  const handleCloseInspector = useCallback(() => {
    setInspected(null);
  }, []);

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
        {result.rowsAffected !== undefined
          ? ` — ${result.rowsAffected} row(s) affected.`
          : '.'}
      </div>
    );
  }

  const totalCount = totalRows ?? result.values.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const colSpanCount = result.columns.length + 1 + (showActionsCol ? 1 : 0);
  const visibleRows = result.values.slice(startIndex, endIndex);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DataGridToolbar
        result={result}
        exportBaseName={exportBaseName}
        totalCount={totalCount}
        editable={editable}
        onAddRowClick={onAddRowClick}
        onEditViewSql={onEditViewSql}
        searchTerm={searchTerm}
        onSearchChange={onSearchChange}
      />

      <div
        ref={scrollRef}
        className="data-grid-scroller flex-1 overflow-auto overscroll-contain [overflow-anchor:none]"
      >
        <table className="data-table">
          <DataGridHeader
            columns={result.columns}
            sortColumn={sortColumn}
            sortDirection={sortDirection}
            onSortChange={onSortChange}
            showActionsCol={showActionsCol}
          />
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: delegated click handler for grid cells */}
          <tbody
            onClick={handleTbodyClick}
            onDoubleClick={handleTbodyDoubleClick}
          >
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
                  <tr className="virtual-spacer-row">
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
                  const editingColIdx =
                    inlineEdit?.displayRowIdx === rowIdx
                      ? inlineEdit.colIdx
                      : null;

                  // Stable slot key reuses existing <tr>/<td> DOM nodes in-place on Next/Prev!
                  return (
                    <DataGridRow
                      // biome-ignore lint/suspicious/noArrayIndexKey: stable slot key reuses virtualized row DOM nodes
                      key={sliceIdx}
                      row={row}
                      rowIdx={rowIdx}
                      absoluteRowNum={absoluteRowNum}
                      editingColIdx={editingColIdx}
                      showActionsCol={showActionsCol}
                      onCommitInlineEdit={handleCommitInlineEdit}
                      onCancelInlineEdit={handleCancelInlineEdit}
                      onExpandInlineEdit={handleExpandInlineEdit}
                    />
                  );
                })}
                {paddingBottom > 0 && (
                  <tr className="virtual-spacer-row">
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
        <DataGridPagination
          page={page}
          totalPages={totalPages}
          pageSize={pageSize}
          onPageChange={onPageChange}
          onPrefetchPage={onPrefetchPage}
          onPageSizeChange={onPageSizeChange}
        />
      )}

      {inspected && (
        <Suspense fallback={null}>
          <CellInspectorModal
            inspected={inspected}
            editable={editable}
            colMeta={columnsMeta?.[inspected.colIndex]}
            onClose={handleCloseInspector}
            onSave={onEditCell}
          />
        </Suspense>
      )}
    </div>
  );
});
