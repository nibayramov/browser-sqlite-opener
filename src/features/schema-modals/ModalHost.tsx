import { lazy, memo, Suspense, useMemo } from 'react';
import { useStore } from '../../stores/createStore';
import { dbStore } from '../../stores/dbStore';
import {
  closeAddColumnModal,
  closeAddRowModal,
  closeCreateTableModal,
  closeViewModal,
  uiStore,
} from '../../stores/uiStore';
import { workspaceStore } from '../../stores/workspaceStore';

const CreateTableModal = lazy(() =>
  import('./CreateTableModal').then((m) => ({ default: m.CreateTableModal })),
);
const AddColumnModal = lazy(() =>
  import('./AddColumnModal').then((m) => ({ default: m.AddColumnModal })),
);
const AddRowModal = lazy(() =>
  import('./AddRowModal').then((m) => ({ default: m.AddRowModal })),
);
const ViewModal = lazy(() =>
  import('./ViewModal').then((m) => ({ default: m.ViewModal })),
);

export const ModalHost = memo(function ModalHost() {
  const showCreateTable = useStore(uiStore, (s) => s.showCreateTable);
  const addColumnTarget = useStore(uiStore, (s) => s.addColumnTarget);
  const showAddRow = useStore(uiStore, (s) => s.showAddRow);
  const viewModalState = useStore(uiStore, (s) => s.viewModalState);

  const schema = useStore(dbStore, (s) => s.schema);
  const selectedObject = useStore(workspaceStore, (s) => s.selectedObject);

  const selectedSchemaItem = useMemo(
    () =>
      showAddRow ? schema.find((s) => s.name === selectedObject) : undefined,
    [showAddRow, schema, selectedObject],
  );

  const defaultTable = useMemo(
    () =>
      viewModalState ? schema.find((s) => s.type === 'table')?.name : undefined,
    [viewModalState, schema],
  );

  if (!showCreateTable && !addColumnTarget && !showAddRow && !viewModalState) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      {showCreateTable && <CreateTableModal onClose={closeCreateTableModal} />}

      {addColumnTarget && (
        <AddColumnModal
          tableName={addColumnTarget}
          onClose={closeAddColumnModal}
        />
      )}

      {showAddRow && selectedObject && selectedSchemaItem?.columns && (
        <AddRowModal
          tableName={selectedObject}
          columns={selectedSchemaItem.columns}
          onClose={closeAddRowModal}
        />
      )}

      {viewModalState && (
        <ViewModal
          mode={viewModalState.mode}
          initialName={
            viewModalState.mode === 'edit' ? viewModalState.name : ''
          }
          initialFullSql={
            viewModalState.mode === 'edit' ? viewModalState.sql : null
          }
          defaultTable={defaultTable}
          onClose={closeViewModal}
        />
      )}
    </Suspense>
  );
});
