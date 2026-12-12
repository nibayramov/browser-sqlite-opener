import {
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  Filter,
  KeyRound,
  ListTree,
  Table2,
  Trash2,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import type { SchemaItem } from '../../lib/sqlite/core/types';
import { useStore } from '../../stores/createStore';
import { dbStore, dropSchemaObject } from '../../stores/dbStore';
import { pushToast } from '../../stores/toastStore';
import {
  addSqlTab,
  reconcileSelectedObject,
  runActiveSql,
  selectSchemaObject,
} from '../../stores/workspaceStore';

interface IndexViewProps {
  item: SchemaItem;
}

export const IndexView = memo(function IndexView({ item }: IndexViewProps) {
  const schema = useStore(dbStore, (s) => s.schema);
  const [copied, setCopied] = useState(false);
  const [confirmDrop, setConfirmDrop] = useState(false);

  useEffect(() => {
    void item.name;
    setCopied(false);
    setConfirmDrop(false);
  }, [item.name]);

  useEffect(() => {
    if (!confirmDrop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirmDrop(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmDrop]);

  const targetTable = useMemo(() => {
    if (!item.tableName) return undefined;
    const key = item.tableName.toLowerCase();
    return schema.find(
      (s) => s.type === 'table' && s.name.toLowerCase() === key,
    );
  }, [schema, item.tableName]);

  const targetColMap = useMemo(() => {
    const map = new Map<string, NonNullable<SchemaItem['columns']>[number]>();
    if (targetTable?.columns) {
      for (const col of targetTable.columns) {
        map.set(col.name.toLowerCase(), col);
      }
    }
    return map;
  }, [targetTable]);

  const ddl = item.sql ? `${item.sql.trim().replace(/;+$/, '')};` : null;
  const indexColumns = item.indexColumns ?? [];

  const handleCopySql = useCallback(async () => {
    if (!ddl) return;
    try {
      await navigator.clipboard.writeText(ddl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      pushToast('error', 'Could not copy SQL to clipboard.');
    }
  }, [ddl]);

  const handleInspectPragma = useCallback(() => {
    const escaped = item.name.replace(/"/g, '""');
    addSqlTab(`PRAGMA index_info("${escaped}");`);
    void runActiveSql();
  }, [item.name]);

  const handleDropIndex = useCallback(async () => {
    setConfirmDrop(false);
    const nextSchema = await dropSchemaObject('index', item.name);
    if (nextSchema) {
      pushToast('success', `Dropped index "${item.name}"`);
      reconcileSelectedObject(nextSchema, targetTable?.name);
    }
  }, [item.name, targetTable?.name]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-bg-elevated px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <ListTree size={16} className="shrink-0 text-accent" />
          <h2 className="truncate font-mono text-sm font-semibold text-text">
            {item.name}
          </h2>
          {item.unique && (
            <span className="status-pill border-accent-border bg-accent-soft text-accent">
              UNIQUE
            </span>
          )}
          {item.partialWhere && (
            <span className="status-pill border-warning-border bg-warning-bg text-warning">
              PARTIAL
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {targetTable && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() => selectSchemaObject(targetTable.name)}
              title={`Browse table ${targetTable.name}`}
            >
              <Table2 size={13} />
              <span>Browse {targetTable.name}</span>
              <ArrowUpRight size={12} className="text-text-muted" />
            </button>
          )}
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={handleInspectPragma}
            title="Run PRAGMA index_info in a new SQL tab"
          >
            <Code2 size={13} />
            <span>PRAGMA index_info</span>
          </button>
          {confirmDrop ? (
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-danger px-2.5 py-1 text-xs font-semibold text-text-on-accent"
              onClick={() => void handleDropIndex()}
            >
              <Trash2 size={12} />
              <span>Confirm Drop?</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn-secondary btn-sm hover:border-danger-border hover:bg-danger-bg hover:text-danger"
              onClick={() => setConfirmDrop(true)}
              title={`Drop index ${item.name}`}
            >
              <Trash2 size={13} />
              <span>Drop</span>
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-5">
        <div className="mx-auto flex max-w-4xl flex-col gap-5">
          {/* Summary cards */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border border-border bg-bg-elevated px-3.5 py-2.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-text-muted">
                Target Table
              </div>
              <div className="mt-1 flex items-center gap-1.5 truncate font-mono text-xs font-semibold text-text">
                {targetTable ? (
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center gap-1 truncate border-0 bg-transparent p-0 font-mono text-xs font-semibold text-accent hover:underline"
                    onClick={() => selectSchemaObject(targetTable.name)}
                  >
                    <Table2 size={13} className="shrink-0" />
                    <span className="truncate">{targetTable.name}</span>
                  </button>
                ) : (
                  <span className="truncate">{item.tableName ?? '—'}</span>
                )}
              </div>
            </div>

            <div className="rounded-lg border border-border bg-bg-elevated px-3.5 py-2.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-text-muted">
                Indexed Columns
              </div>
              <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-text">
                {indexColumns.length}
              </div>
            </div>

            <div className="rounded-lg border border-border bg-bg-elevated px-3.5 py-2.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-text-muted">
                Uniqueness
              </div>
              <div className="mt-1 text-xs font-semibold text-text">
                {item.unique ? 'Unique' : 'Non-unique'}
              </div>
            </div>

            <div className="rounded-lg border border-border bg-bg-elevated px-3.5 py-2.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-text-muted">
                Table Rows
              </div>
              <div className="mt-1 font-mono text-xs font-semibold tabular-nums text-text">
                {targetTable?.rowCount !== undefined
                  ? targetTable.rowCount.toLocaleString()
                  : '—'}
              </div>
            </div>
          </div>

          {/* Indexed columns table */}
          <section className="overflow-hidden rounded-lg border border-border bg-bg-elevated">
            <div className="flex items-center justify-between border-b border-border px-3.5 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                Indexed Columns
              </span>
              <span className="meta-pill">{indexColumns.length}</span>
            </div>

            {indexColumns.length === 0 ? (
              <div className="px-4 py-5 text-xs text-text-muted">
                No indexed columns could be parsed from this index definition.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse font-mono text-xs">
                  <thead>
                    <tr className="border-b border-border bg-bg-subtle text-left font-sans text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                      <th className="w-12 px-3.5 py-2 text-right">#</th>
                      <th className="px-3.5 py-2">Column / Expression</th>
                      <th className="px-3.5 py-2">Type</th>
                      <th className="px-3.5 py-2">Order</th>
                      <th className="px-3.5 py-2">Collation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {indexColumns.map((col, idx) => {
                      const tableCol = col.isExpression
                        ? undefined
                        : targetColMap.get(col.name.toLowerCase());
                      return (
                        <tr
                          key={`${col.name}-${col.order ?? ''}-${col.collation ?? ''}`}
                          className="border-b border-border-subtle last:border-b-0 hover:bg-bg-hover"
                        >
                          <td className="px-3.5 py-2 text-right tabular-nums text-text-subtle">
                            {idx + 1}
                          </td>
                          <td className="px-3.5 py-2 text-text">
                            <span className="inline-flex items-center gap-1.5">
                              {tableCol?.pk && (
                                <KeyRound
                                  size={11}
                                  className="shrink-0 text-warning"
                                />
                              )}
                              <span>{col.name}</span>
                              {col.isExpression && (
                                <span className="rounded-sm border border-border px-1 font-sans text-[10px] text-text-muted">
                                  EXPR
                                </span>
                              )}
                              {tableCol?.notnull && (
                                <span className="rounded-sm border border-border px-1 font-sans text-[10px] text-text-muted">
                                  NN
                                </span>
                              )}
                            </span>
                          </td>
                          <td className="px-3.5 py-2 text-text-muted">
                            {tableCol
                              ? tableCol.type || 'ANY'
                              : col.isExpression
                                ? 'EXPR'
                                : '—'}
                          </td>
                          <td className="px-3.5 py-2">
                            <span
                              className={`rounded-sm border px-1.5 py-0.5 text-[11px] ${
                                col.order === 'DESC'
                                  ? 'border-warning-border bg-warning-bg text-warning'
                                  : 'border-border bg-bg text-text-muted'
                              }`}
                            >
                              {col.order ?? 'ASC'}
                            </span>
                          </td>
                          <td className="px-3.5 py-2 text-text-muted">
                            {col.collation ?? tableCol?.collation ?? 'BINARY'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Partial filter clause */}
          {item.partialWhere && (
            <section className="overflow-hidden rounded-lg border border-border bg-bg-elevated">
              <div className="flex items-center gap-1.5 border-b border-border px-3.5 py-2 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                <Filter size={12} className="text-warning" />
                <span>Partial Index Filter (WHERE)</span>
              </div>
              <pre className="m-0 overflow-x-auto bg-bg-inset px-4 py-3 font-mono text-xs text-text">
                {item.partialWhere}
              </pre>
            </section>
          )}

          {/* SQL Definition */}
          <section className="overflow-hidden rounded-lg border border-border bg-bg-elevated">
            <div className="flex items-center justify-between border-b border-border px-3.5 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                SQL Definition
              </span>
              {ddl && (
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  onClick={() => void handleCopySql()}
                >
                  {copied ? (
                    <Check size={12} className="text-success" />
                  ) : (
                    <Copy size={12} />
                  )}
                  <span>{copied ? 'Copied' : 'Copy SQL'}</span>
                </button>
              )}
            </div>
            <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-words bg-bg-inset px-4 py-3 font-mono text-xs leading-relaxed text-text">
              {ddl ?? '-- System-generated index (no SQL definition)'}
            </pre>
          </section>
        </div>
      </div>
    </div>
  );
});
