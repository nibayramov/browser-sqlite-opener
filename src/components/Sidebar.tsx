import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Columns3,
  Eye,
  KeyRound,
  ListTree,
  Plus,
  Table2,
  Trash2,
  Zap,
} from 'lucide-react';
import type { SchemaItem } from '../lib/sqlite/core/types';

interface SidebarProps {
  schema: SchemaItem[];
  selectedObject: string | null;
  onSelectObject: (name: string) => void;
  onQuickQuery: (sql: string) => void;
  onOpenCreateTable: () => void;
  onOpenCreateView: () => void;
  onOpenAddColumn: (tableName: string) => void;
  onOpenEditView: (item: SchemaItem) => void;
  onDropTable: (tableName: string) => void;
  onDropView: (viewName: string) => void;
}

export function Sidebar({
  schema,
  selectedObject,
  onSelectObject,
  onQuickQuery,
  onOpenCreateTable,
  onOpenCreateView,
  onOpenAddColumn,
  onOpenEditView,
  onDropTable,
  onDropView,
}: SidebarProps) {
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [confirmDrop, setConfirmDrop] = useState<string | null>(null);

  const tables = schema.filter((item) => item.type === 'table');
  const views = schema.filter((item) => item.type === 'view');
  const indexes = schema.filter((item) => item.type === 'index');
  const triggers = schema.filter((item) => item.type === 'trigger');

  const toggleExpand = (name: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpandedItems((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  const renderSection = (
    title: string,
    items: SchemaItem[],
    icon: React.ReactNode,
    browsable: boolean,
    sectionKind: 'table' | 'view' | 'other' = 'other'
  ) => {
    if (items.length === 0) return null;

    return (
      <div className="sidebar-section">
        <div className="sidebar-section-header">
          <span>{title}</span>
          <span className="badge-count">{items.length}</span>
        </div>
        <ul className="schema-list">
          {items.map((item) => {
            const isSelected = selectedObject === item.name;
            const isExpanded = Boolean(expandedItems[item.name]);
            const hasColumns = Boolean(item.columns && item.columns.length > 0);
            const dropKey = `${item.type}:${item.name}`;
            const isConfirming = confirmDrop === dropKey;

            return (
              <li key={`${item.type}-${item.name}`}>
                <div
                  className={`schema-item ${isSelected ? 'active' : ''}`}
                  onClick={() => {
                    if (browsable) {
                      onSelectObject(item.name);
                    } else if (item.sql) {
                      onQuickQuery(`-- ${item.type.toUpperCase()}: ${item.name}\n${item.sql};`);
                    }
                  }}
                  title={item.sql ?? item.name}
                >
                  <div className="schema-item-left">
                    {hasColumns ? (
                      <button
                        type="button"
                        className="icon-btn-tiny"
                        onClick={(e) => toggleExpand(item.name, e)}
                        aria-label={`Toggle columns for ${item.name}`}
                      >
                        {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </button>
                    ) : (
                      <span className="icon-spacer" />
                    )}
                    <span className="schema-icon">{icon}</span>
                    <span className="schema-name">{item.name}</span>
                  </div>

                  <div className="schema-item-right">
                    {sectionKind === 'table' && (
                      <div className="schema-hover-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="icon-btn-tiny"
                          title={`Add column to ${item.name}`}
                          onClick={() => onOpenAddColumn(item.name)}
                        >
                          <Columns3 size={12} />
                        </button>
                        {isConfirming ? (
                          <button
                            type="button"
                            className="confirm-drop-btn"
                            onClick={() => {
                              setConfirmDrop(null);
                              onDropTable(item.name);
                            }}
                          >
                            Drop?
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="icon-btn-tiny danger-hover"
                            title={`Drop table ${item.name}`}
                            onClick={() => setConfirmDrop(dropKey)}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    )}
                    {sectionKind === 'view' && (
                      <div className="schema-hover-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="icon-btn-tiny"
                          title={`View / edit SQL for ${item.name}`}
                          onClick={() => onOpenEditView(item)}
                        >
                          <Code2 size={12} />
                        </button>
                        {isConfirming ? (
                          <button
                            type="button"
                            className="confirm-drop-btn"
                            onClick={() => {
                              setConfirmDrop(null);
                              onDropView(item.name);
                            }}
                          >
                            Drop?
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="icon-btn-tiny danger-hover"
                            title={`Drop view ${item.name}`}
                            onClick={() => setConfirmDrop(dropKey)}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    )}
                    {item.rowCount !== undefined && (
                      <span className="row-count">{item.rowCount.toLocaleString()}</span>
                    )}
                  </div>
                </div>

                {isExpanded && item.columns && (
                  <ul className="column-list">
                    {item.columns.map((col) => (
                      <li key={col.cid} className="column-item">
                        <span className="column-name">
                          {col.pk && <KeyRound size={11} className="pk-icon" />}
                          {col.name}
                        </span>
                        <span className="column-meta">
                          <span className="column-type">{col.type || 'ANY'}</span>
                          {col.notnull && <span className="nn-tag">NN</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <span className="sidebar-title">Schema</span>
        <div className="sidebar-top-actions">
          <button
            type="button"
            className="btn-secondary btn-xs"
            onClick={onOpenCreateTable}
            title="Create a new table"
          >
            <Plus size={12} />
            Table
          </button>
          <button
            type="button"
            className="btn-secondary btn-xs"
            onClick={onOpenCreateView}
            title="Create a new view"
          >
            <Plus size={12} />
            View
          </button>
        </div>
      </div>
      <div className="sidebar-scroll">
        {schema.length === 0 ? (
          <div className="sidebar-empty">
            No tables yet. Click <strong>+ Table</strong> to create one.
          </div>
        ) : (
          <>
            {renderSection('Tables', tables, <Table2 size={14} />, true, 'table')}
            {renderSection('Views', views, <Eye size={14} />, true, 'view')}
            {renderSection('Indexes', indexes, <ListTree size={14} />, false, 'other')}
            {renderSection('Triggers', triggers, <Zap size={14} />, false, 'other')}
          </>
        )}
      </div>
    </aside>
  );
}
