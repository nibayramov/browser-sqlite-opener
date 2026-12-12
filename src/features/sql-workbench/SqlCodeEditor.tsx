import { useEffect, useMemo, useRef } from 'react';
import { autocompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { sql as sqlLang, SQLite } from '@codemirror/lang-sql';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView, keymap, placeholder as cmPlaceholder } from '@codemirror/view';
import type { SchemaItem } from '../../lib/sqlite/core/types';

interface SqlCodeEditorProps {
  value: string;
  schema: SchemaItem[];
  onChange: (value: string) => void;
  onRun: (selectedSql?: string) => void;
  placeholder?: string;
}

const editorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--bg)',
    color: 'var(--text)',
    fontSize: '13px',
    fontFamily: 'var(--mono)',
    minHeight: '140px',
    maxHeight: '340px',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--mono)',
    lineHeight: '1.5',
  },
  '.cm-content': {
    padding: '10px 0',
    caretColor: 'var(--accent)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg)',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--border)',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(255, 255, 255, 0.03)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
});

function buildSqlSchemaMap(schema: SchemaItem[]): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const item of schema) {
    if (item.type === 'table' || item.type === 'view') {
      map[item.name] = item.columns ? item.columns.map((c) => c.name) : [];
    }
  }
  return map;
}

export function SqlCodeEditor({
  value,
  schema,
  onChange,
  onRun,
  placeholder,
}: SqlCodeEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sqlCompartmentRef = useRef(new Compartment());

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const onRunRef = useRef(onRun);
  onRunRef.current = onRun;

  const sqlSchema = useMemo(() => buildSqlSchemaMap(schema), [schema]);
  const initialSchemaRef = useRef(sqlSchema);
  initialSchemaRef.current = sqlSchema;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const runKeymap = Prec.highest(
      keymap.of([
        {
          key: 'Mod-Enter',
          run: (view) => {
            const sel = view.state.selection.main;
            const selectedText = sel.empty
              ? undefined
              : view.state.sliceDoc(sel.from, sel.to).trim();
            onRunRef.current(selectedText || undefined);
            return true;
          },
        },
      ])
    );

    const state = EditorState.create({
      doc: value,
      extensions: [
        history(),
        bracketMatching(),
        indentOnInput(),
        autocompletion(),
        oneDark,
        editorTheme,
        cmPlaceholder(placeholder ?? ''),
        sqlCompartmentRef.current.of(
          sqlLang({
            dialect: SQLite,
            schema: initialSchemaRef.current,
            upperCaseKeywords: true,
          })
        ),
        runKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Editor is mounted once; external doc & schema updates are dispatched below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reconfigure SQLite schema autocomplete when tables/columns change
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: sqlCompartmentRef.current.reconfigure(
        sqlLang({
          dialect: SQLite,
          schema: sqlSchema,
          upperCaseKeywords: true,
        })
      ),
    });
  }, [sqlSchema]);

  // Sync external value changes (tab switches, snippets, history clicks)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  return <div ref={hostRef} className="sql-cm-container" />;
}
