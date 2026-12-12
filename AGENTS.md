# Agent Instructions

## Commit Message Convention

All commits must follow the [Conventional Commits](https://www.conventionalcommits.org/) specification:

```text
<type>(<optional-scope>): <short description>

[optional body]

[optional footer(s)]
```

### Commit Types

| Type       | When to use                                                                    |
| ---------- | ------------------------------------------------------------------------------ |
| `feat`     | A new feature or user-facing capability                                        |
| `fix`      | A bug fix                                                                      |
| `perf`     | A performance improvement (e.g., B-Tree indexing, query execution, pagination) |
| `refactor` | Code restructuring that neither fixes a bug nor adds a feature                 |
| `test`     | Adding or updating tests                                                       |
| `docs`     | Documentation-only changes (`README.md`, `AGENTS.md`, comments)                |
| `style`    | Formatting, whitespace, or CSS/visual tweaks with no logic change              |
| `chore`    | Maintenance tasks, dependency updates, config, or `.gitignore` changes         |
| `build`    | Changes to the build system or bundling (`vite.config.ts`, `tsconfig.json`)    |
| `ci`       | Continuous integration workflows or scripts                                    |

### Suggested Scopes

Scopes are optional and should be lowercase:

- `sqlite` — files in `src/lib/sqlite/` (parser, writer, query engine, pagination engine)
- `ui` — React components in `src/components/` or `src/App.tsx`
- `export` — CSV/JSON/binary export utilities in `src/lib/exportUtils.ts`
- `tests` — test suites in `tests/` or `scripts/`
- `deps` — dependency changes in `package.json` / `bun.lock`

### Writing Rules

1. Use the **imperative, present tense** in the subject (`add`, `fix`, `move` — not `added`, `fixes`, `moving`).
2. Keep the subject line under **72 characters**, lowercase, with **no trailing period**.
3. For breaking changes, append `!` after the type/scope (e.g., `feat(sqlite)!: ...`) and explain the migration in a `BREAKING CHANGE:` footer.
4. Keep commits **atomic**—group related changes together and avoid mixing unrelated refactors with feature work.

### Examples

```text
feat(sqlite): add support for window functions and FILTER clauses
fix(ui): preserve scroll position when editing cells in DataGrid
perf(sqlite): stream B-Tree leaf pages for paginated star-join views
refactor(sqlite): move SQLite modules into src/lib/sqlite
test(tests): add regression tests for Northwind aggregate queries
docs: add README and MIT license for public release
chore: configure .gitignore and Bun TypeScript types
```

## Pre-Commit Checklist

Before committing code, verify that all checks and tests pass with zero errors or warnings:

```bash
bun check
bun run typecheck
bun test
bun run build
```

- **`bun check`**: Runs Biome (`biome check --write`) to format and lint the codebase. Fix all errors, warnings, and notices properly (e.g. via TypeScript types and narrowing) rather than suppressing them with `biome-ignore`.
- **`bun run typecheck`**: Runs `tsc --noEmit` to verify strict TypeScript compilation.
- **`bun test`**: Runs the full test suite across `tests/` and `scripts/`.
- **`bun run build`**: Verifies the production Vite bundle builds cleanly.
