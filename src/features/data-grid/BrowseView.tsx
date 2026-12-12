import { memo, useCallback, useMemo } from 'react';
import type { CellValue } from '../../lib/sqlite/core/types';
import { useStore } from '../../stores/createStore';
import { dbStore, deleteRowInDb, editCellInDb } from '../../stores/dbStore';
import { openAddRowModal, openEditViewModal } from '../../stores/uiStore';
import {
  prefetchBrowsePage,
  setBrowsePage,
  setBrowsePageSize,
  setBrowseSearchTerm,
  toggleSortColumn,
  workspaceStore,
} from '../../stores/workspaceStore';
import { DataGrid } from './DataGrid';
import { IndexView } from './IndexView';

export const BrowseView = memo(function BrowseView() {
  const schema = useStore(dbStore, (s) => s.schema);
  const selectedObject = useStore(workspaceStore, (s) => s.selectedObject);
  const browseResult = useStore(workspaceStore, (s) => s.browseResult);
  const totalRows = useStore(workspaceStore, (s) => s.totalRows);
  const page = useStore(workspaceStore, (s) => s.page);
  const pageSize = useStore(workspaceStore, (s) => s.pageSize);
  const sortColumn = useStore(workspaceStore, (s) => s.sortColumn);
  const sortDirection = useStore(workspaceStore, (s) => s.sortDirection);
  const searchTerm = useStore(workspaceStore, (s) => s.searchTerm);

  const selectedSchemaItem = useMemo(
    () => schema.find((s) => s.name === selectedObject),
    [schema, selectedObject],
  );
  const isSelectedEditableTable = selectedSchemaItem?.type === 'table';

  const handleEditCell = useCallback(
    (rowIndex: number, colIndex: number, newValue: CellValue) => {
      const { browseResult: currentResult, selectedObject: currentObj } =
        workspaceStore.getState();
      const currentItem = dbStore
        .getState()
        .schema.find((s) => s.name === currentObj);
      const pageIdx = currentResult?.rowIndices
        ? currentResult.rowIndices.indexOf(rowIndex)
        : rowIndex;
      const row = pageIdx >= 0 ? currentResult?.values[pageIdx] : undefined;
      if (!currentObj || !currentItem?.columns || !row) return;
      return editCellInDb({
        tableName: currentObj,
        columns: currentItem.columns,
        row,
        colIndex,
        newValue,
      });
    },
    [],
  );

  const handleDeleteRow = useCallback((rowIndex: number) => {
    const { browseResult: currentResult, selectedObject: currentObj } =
      workspaceStore.getState();
    const currentItem = dbStore
      .getState()
      .schema.find((s) => s.name === currentObj);
    const pageIdx = currentResult?.rowIndices
      ? currentResult.rowIndices.indexOf(rowIndex)
      : rowIndex;
    const row = pageIdx >= 0 ? currentResult?.values[pageIdx] : undefined;
    if (!currentObj || !currentItem?.columns || !row) return;
    return deleteRowInDb({
      tableName: currentObj,
      columns: currentItem.columns,
      row,
    });
  }, []);

  const handleEditViewSql = useMemo(() => {
    if (selectedSchemaItem?.type !== 'view') return undefined;
    const { name, sql } = selectedSchemaItem;
    return () => openEditViewModal(name, sql);
  }, [selectedSchemaItem]);

  if (selectedSchemaItem?.type === 'index') {
    return <IndexView item={selectedSchemaItem} />;
  }

  return (
    <DataGrid
      result={browseResult}
      exportBaseName={selectedObject ?? 'table'}
      editable={isSelectedEditableTable}
      columnsMeta={selectedSchemaItem?.columns}
      onEditCell={handleEditCell}
      onDeleteRow={handleDeleteRow}
      onAddRowClick={openAddRowModal}
      onEditViewSql={handleEditViewSql}
      totalRows={totalRows}
      page={page}
      pageSize={pageSize}
      onPageChange={setBrowsePage}
      onPrefetchPage={prefetchBrowsePage}
      onPageSizeChange={setBrowsePageSize}
      sortColumn={sortColumn}
      sortDirection={sortDirection}
      onSortChange={toggleSortColumn}
      searchTerm={searchTerm}
      onSearchChange={setBrowseSearchTerm}
    />
  );
});
