import { autocompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { SQLite, sql as sqlLang } from '@codemirror/lang-sql';
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import {
  placeholder as cmPlaceholder,
  EditorView,
  keymap,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { memo, useEffect, useMemo, useRef } from 'react';
import type { SchemaItem } from '../../lib/sqlite/core/types';

interface SqlCodeEditorProps {
  value: string;
  schema: SchemaItem[];
  onChange: (value: string) => void;
  onBlur?: () => void;
  onRun: (selectedSql?: string) => void;
  placeholder?: string;
}

const sqlHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword],
    color: 'var(--syntax-keyword)',
    fontWeight: '600',
  },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: 'var(--syntax-string)',
  },
  {
    tag: [tags.number, tags.integer, tags.float, tags.bool],
    color: 'var(--syntax-number)',
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: 'var(--syntax-comment)',
    fontStyle: 'italic',
  },
  {
    tag: [tags.typeName, tags.standard(tags.typeName)],
    color: 'var(--syntax-type)',
  },
  {
    tag: [tags.operator, tags.compareOperator, tags.logicOperator],
    color: 'var(--syntax-operator)',
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: 'var(--syntax-function)',
  },
  {
    tag: [tags.punctuation, tags.separator, tags.paren, tags.bracket],
    color: 'var(--syntax-punctuation)',
  },
  { tag: [tags.null], color: 'var(--text-muted)', fontWeight: '600' },
]);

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
    lineHeight: '1.55',
  },
  '.cm-content': {
    padding: '10px 0',
    caretColor: 'var(--accent)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '2px',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    {
      backgroundColor: 'var(--syntax-selection)',
    },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-elevated)',
    color: 'var(--text-subtle)',
    borderRight: '1px solid var(--border)',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--syntax-active-line)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--syntax-active-gutter)',
    color: 'var(--text-muted)',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'var(--accent-soft)',
    outline: '1px solid var(--accent-border)',
  },
  '.cm-placeholder': {
    color: 'var(--text-subtle)',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--bg-elevated)',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-md)',
    boxShadow: 'var(--shadow-toast)',
    color: 'var(--text)',
  },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--text)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
});

function buildSqlSchemaMap(schema: SchemaItem[]): {
  map: Record<string, string[]>;
  signature: string;
} {
  const map: Record<string, string[]> = {};
  const parts: string[] = [];
  for (let i = 0; i < schema.length; i++) {
    const item = schema[i];
    if (item.type === 'table' || item.type === 'view') {
      const cols = item.columns ? item.columns.map((c) => c.name) : [];
      map[item.name] = cols;
      parts.push(`${item.name}:${cols.join(',')}`);
    }
  }
  return { map, signature: parts.join('|') };
}

export const SqlCodeEditor = memo(function SqlCodeEditor({
  value,
  schema,
  onChange,
  onBlur,
  onRun,
  placeholder,
}: SqlCodeEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sqlCompartmentRef = useRef(new Compartment());

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const onBlurRef = useRef(onBlur);
  onBlurRef.current = onBlur;

  const onRunRef = useRef(onRun);
  onRunRef.current = onRun;

  const { map: sqlSchema, signature: schemaSignature } = useMemo(
    () => buildSqlSchemaMap(schema),
    [schema],
  );
  const initialValueRef = useRef(value);
  const initialPlaceholderRef = useRef(placeholder);
  const lastSignatureRef = useRef(schemaSignature);
  const latestSchemaMapRef = useRef(sqlSchema);
  latestSchemaMapRef.current = sqlSchema;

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
      ]),
    );

    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        history(),
        bracketMatching(),
        indentOnInput(),
        autocompletion(),
        syntaxHighlighting(sqlHighlightStyle),
        editorTheme,
        cmPlaceholder(initialPlaceholderRef.current ?? ''),
        sqlCompartmentRef.current.of(
          sqlLang({
            dialect: SQLite,
            schema: latestSchemaMapRef.current,
            upperCaseKeywords: true,
          }),
        ),
        runKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.domEventHandlers({
          blur: () => {
            onBlurRef.current?.();
          },
        }),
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

  // Only reconfigure CodeMirror autocomplete when table/column names actually change
  useEffect(() => {
    const view = viewRef.current;
    if (!view || lastSignatureRef.current === schemaSignature) return;
    lastSignatureRef.current = schemaSignature;
    view.dispatch({
      effects: sqlCompartmentRef.current.reconfigure(
        sqlLang({
          dialect: SQLite,
          schema: latestSchemaMapRef.current,
          upperCaseKeywords: true,
        }),
      ),
    });
  }, [schemaSignature]);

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
});
