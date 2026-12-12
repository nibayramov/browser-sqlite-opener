import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Columns3,
  Eye,
  KeyRound,
  ListTree,
  Plus,
  Search,
  Table2,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type { SchemaItem } from '../../lib/sqlite/core/types';
import { useStore } from '../../stores/createStore';
import { dbStore, dropSchemaObject } from '../../stores/dbStore';
import {
  openAddColumnModal,
  openCreateTableModal,
  openCreateViewModal,
  openEditViewModal,
} from '../../stores/uiStore';
import {
  openQuickQuery,
  reconcileSelectedObject,
  selectSchemaObject,
  workspaceStore,
} from '../../stores/workspaceStore';

const TABLE_ICON = <Table2 size={14} />;
const VIEW_ICON = <Eye size={14} />;
const INDEX_ICON = <ListTree size={14} />;
const TRIGGER_ICON = <Zap size={14} />;

interface SchemaItemRowProps {
  item: SchemaItem;
  icon: React.ReactNode;
  browsable: boolean;
  sectionKind: 'table' | 'view' | 'other';
  isSelected: boolean;
  isExpanded: boolean;
  isConfirming: boolean;
  onToggleExpand: (name: string) => void;
  onRequestConfirmDrop: (dropKey: string) => void;
  onConfirmDrop: (kind: 'table' | 'view', name: string) => void;
}

const SchemaItemRow = memo(function SchemaItemRow({
  item,
  icon,
  browsable,
  sectionKind,
  isSelected,
  isExpanded,
  isConfirming,
  onToggleExpand,
  onRequestConfirmDrop,
  onConfirmDrop,
}: SchemaItemRowProps) {
  const hasColumns = Boolean(item.columns && item.columns.length > 0);
  const dropKey = `${item.type}:${item.name}`;

  return (
    <li>
      <div
        className={`group flex h-7 cursor-pointer items-center justify-between gap-1.5 border-l-2 pl-1.5 pr-2.5 transition-colors ${
          isSelected
            ? 'border-l-accent bg-accent-soft font-medium text-text'
            : 'border-l-transparent text-text hover:bg-bg-hover'
        }`}
        onClick={() => {
          if (browsable) {
            selectSchemaObject(item.name);
          } else if (item.sql) {
            openQuickQuery(`-- ${item.type.toUpperCase()}: ${item.name}\n${item.sql};`);
          }
        }}
        title={item.sql ?? item.name}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {hasColumns ? (
            <button
              type="button"
              className="icon-btn-tiny"
              onClick={(e) => {
                e.stopPropagation();
                onToggleExpand(item.name);
              }}
              aria-label={`Toggle columns for ${item.name}`}
            >
              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
          ) : (
            <span className="w-[17px] shrink-0" />
          )}
          <span
            className={`inline-flex shrink-0 ${isSelected ? 'text-accent' : 'text-text-muted'}`}
          >
            {icon}
          </span>
          <span className="truncate font-mono text-xs">{item.name}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {sectionKind === 'table' && (
            <div
              className="hidden items-center gap-0.5 group-hover:inline-flex"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="icon-btn-tiny"
                title={`Add column to ${item.name}`}
                onClick={() => openAddColumnModal(item.name)}
              >
                <Columns3 size={12} />
              </button>
              {isConfirming ? (
                <button
                  type="button"
                  className="cursor-pointer rounded border-0 bg-danger px-1.5 py-0.5 text-[11px] font-semibold text-text-on-accent"
                  onClick={() => onConfirmDrop('table', item.name)}
                >
                  Drop?
                </button>
              ) : (
                <button
                  type="button"
                  className="icon-btn-tiny hover:bg-danger-bg hover:text-danger"
                  title={`Drop table ${item.name}`}
                  onClick={() => onRequestConfirmDrop(dropKey)}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          )}
          {sectionKind === 'view' && (
            <div
              className="hidden items-center gap-0.5 group-hover:inline-flex"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="icon-btn-tiny"
                title={`View / edit SQL for ${item.name}`}
                onClick={() => openEditViewModal(item.name, item.sql)}
              >
                <Code2 size={12} />
              </button>
              {isConfirming ? (
                <button
                  type="button"
                  className="cursor-pointer rounded border-0 bg-danger px-1.5 py-0.5 text-[11px] font-semibold text-text-on-accent"
                  onClick={() => onConfirmDrop('view', item.name)}
                >
                  Drop?
                </button>
              ) : (
                <button
                  type="button"
                  className="icon-btn-tiny hover:bg-danger-bg hover:text-danger"
                  title={`Drop view ${item.name}`}
                  onClick={() => onRequestConfirmDrop(dropKey)}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          )}
          {item.rowCount !== undefined && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-text-muted">
              {item.rowCount.toLocaleString()}
            </span>
          )}
        </div>
      </div>

      {isExpanded && item.columns && (
        <ul className="m-0 ml-3.5 list-none border-l border-border pl-5">
          {item.columns.map((col) => (
            <li
              key={col.cid}
              className="flex items-center justify-between gap-1.5 px-2 py-0.5 text-[11px]"
            >
              <span className="flex items-center gap-1 truncate font-mono text-text">
                {col.pk && <KeyRound size={11} className="shrink-0 text-warning" />}
                {col.name}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <span className="font-mono text-[11px] text-text-muted">
                  {col.type || 'ANY'}
                </span>
                {col.notnull && (
                  <span className="rounded-sm border border-border px-1 text-[11px] leading-tight text-text-muted">
                    NN
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
});

export const Sidebar = memo(function Sidebar() {
  const schema = useStore(dbStore, (s) => s.schema);
  const selectedObject = useStore(workspaceStore, (s) => s.selectedObject);

  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [confirmDrop, setConfirmDrop] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const deferredFilter = useDeferredValue(filterText);

  useEffect(() => {
    if (!confirmDrop) return;
    const handleReset = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirmDrop(null);
    };
    window.addEventListener('keydown', handleReset);
    return () => window.removeEventListener('keydown', handleReset);
  }, [confirmDrop]);

  const { tables, views, indexes, triggers, totalMatches } = useMemo(() => {
    const q = deferredFilter.trim().toLowerCase();
    const t: SchemaItem[] = [];
    const v: SchemaItem[] = [];
    const idx: SchemaItem[] = [];
    const tr: SchemaItem[] = [];

    for (let i = 0; i < schema.length; i++) {
      const item = schema[i];
      if (
        q &&
        !item.name.toLowerCase().includes(q) &&
        !item.columns?.some((c) => c.name.toLowerCase().includes(q))
      ) {
        continue;
      }
      if (item.type === 'table') t.push(item);
      else if (item.type === 'view') v.push(item);
      else if (item.type === 'index') idx.push(item);
      else if (item.type === 'trigger') tr.push(item);
    }

    return {
      tables: t,
      views: v,
      indexes: idx,
      triggers: tr,
      totalMatches: t.length + v.length + idx.length + tr.length,
    };
  }, [schema, deferredFilter]);

  const handleToggleExpand = useCallback((name: string) => {
    setExpandedItems((prev) => ({ ...prev, [name]: !prev[name] }));
  }, []);

  const handleDrop = useCallback(async (kind: 'table' | 'view', name: string) => {
    setConfirmDrop(null);
    const nextSchema = await dropSchemaObject(kind, name);
    if (nextSchema) {
      reconcileSelectedObject(nextSchema);
    }
  }, []);

  const renderSection = (
    title: string,
    items: SchemaItem[],
    icon: React.ReactNode,
    browsable: boolean,
    sectionKind: 'table' | 'view' | 'other'
  ) => {
    if (items.length === 0) return null;

    return (
      <div className="mb-3">
        <div className="flex items-center justify-between px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
          <span>{title}</span>
          <span className="rounded-full border border-border bg-bg px-1.5 font-mono text-[11px] tabular-nums text-text-muted">
            {items.length}
          </span>
        </div>
        <ul className="m-0 list-none p-0">
          {items.map((item) => (
            <SchemaItemRow
              key={`${item.type}-${item.name}`}
              item={item}
              icon={icon}
              browsable={browsable}
              sectionKind={sectionKind}
              isSelected={selectedObject === item.name}
              isExpanded={Boolean(expandedItems[item.name])}
              isConfirming={confirmDrop === `${item.type}:${item.name}`}
              onToggleExpand={handleToggleExpand}
              onRequestConfirmDrop={setConfirmDrop}
              onConfirmDrop={handleDrop}
            />
          ))}
        </ul>
      </div>
    );
  };

  return (
    <aside className="flex min-h-0 w-[260px] shrink-0 flex-col border-r border-border bg-bg-elevated">
      <div className="flex items-center justify-between gap-1.5 border-b border-border px-3 py-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
          Schema
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="btn-secondary btn-xs"
            onClick={openCreateTableModal}
            title="Create a new table"
          >
            <Plus size={12} />
            Table
          </button>
          <button
            type="button"
            className="btn-secondary btn-xs"
            onClick={openCreateViewModal}
            title="Create a new view"
          >
            <Plus size={12} />
            View
          </button>
        </div>
      </div>

      {schema.length > 0 && (
        <div className="border-b border-border px-2.5 py-2">
          <div className="flex w-full items-center gap-1.5 rounded-md border border-border bg-bg px-2 py-1">
            <Search size={13} className="shrink-0 text-text-muted" />
            <input
              type="text"
              className="min-w-0 w-full border-0 bg-transparent text-xs text-text outline-none"
              placeholder="Filter tables & columns..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            {filterText && (
              <button
                type="button"
                className="icon-btn-tiny"
                onClick={() => setFilterText('')}
                aria-label="Clear schema filter"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto py-2">
        {schema.length === 0 ? (
          <div className="px-3 py-4 text-xs text-text-muted">
            No tables yet. Click <strong>+ Table</strong> to create one.
          </div>
        ) : totalMatches === 0 ? (
          <div className="px-3 py-4 text-xs text-text-muted">No matching schema objects.</div>
        ) : (
          <>
            {renderSection('Tables', tables, TABLE_ICON, true, 'table')}
            {renderSection('Views', views, VIEW_ICON, true, 'view')}
            {renderSection('Indexes', indexes, INDEX_ICON, false, 'other')}
            {renderSection('Triggers', triggers, TRIGGER_ICON, false, 'other')}
          </>
        )}
      </div>
    </aside>
  );
});
