# SQLite Lens

A browser-based SQLite 3 database viewer, editor, and SQL runner built with React, TypeScript, and Vite. Everything runs 100% locally in the browser using a custom zero-dependency TypeScript SQLite 3 binary reader, writer, and SQL query engine—no WASM bundle or backend server required.

## Features

- **Zero-dependency SQLite 3 engine** (`src/lib/sqlite/`): Pure TypeScript B-Tree binary parser, writer, and SQL execution engine supporting `SELECT` (joins, CTEs, window functions, aggregates, subqueries, compound queries), `INSERT`/`UPDATE`/`DELETE` (constraints, `ON CONFLICT`, `RETURNING`), `CREATE`/`ALTER`/`DROP` for tables, views, indexes, and triggers, transactions (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`), and `PRAGMA` statements.
- **Browse & edit tables**: Paginated, sortable, searchable data grid with inline cell editing, row insertion/deletion, and schema management (create/drop tables, add columns, create/edit/drop views).
- **SQL query editor**: Multi-statement SQL execution with query history and quick-query shortcuts.
- **Local file & export support**: Drag-and-drop `.sqlite`, `.db`, `.sqlite3`, or `.db3` files, start from a new empty database or bundled sample databases (`test.sqlite` and `northwind.db`), and export query results as CSV/JSON or save modified databases back to valid `.sqlite` binary files.

## Getting Started

### Prerequisites

- [Bun](https://bun.sh/) (v1.1+)

### Install & Run

```bash
bun install
bun run dev
```

## Scripts

| Command | Description |
| --- | --- |
| `bun run dev` | Start the Vite development server |
| `bun run build` | Build the production bundle into `dist/` |
| `bun run preview` | Preview the production build locally |
| `bun test` | Run the Bun test suite (verified against native `bun:sqlite`) |
| `bun run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `bun run db:seed` | Regenerate `public/test.sqlite` |

## Project Structure

```text
src/
├── App.tsx
├── components/
│   ├── DataGrid.tsx
│   ├── Sidebar.tsx
│   ├── SqlEditor.tsx
│   └── TableModals.tsx
├── lib/
│   ├── exportUtils.ts
│   └── sqlite/
│       ├── sqlQueryEngine.ts
│       ├── sqliteEngine.ts
│       ├── sqliteParser.ts
│       └── sqliteWriter.ts
└── types/
    └── sqlite.ts
scripts/
├── generate-test-db.ts
└── sqlite-parser.test.ts
tests/
public/
```

## License

[MIT](./LICENSE)
