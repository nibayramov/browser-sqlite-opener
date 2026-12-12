import { Database, queryTablePage, readSchema, type SQLQueryBindings } from '../lib/sqlite';
import {
  buildRowWhereClause,
  executeSqlStatements,
  formatColumnDef,
  quoteIdent,
} from '../services/sqlBuilder';
import type { WorkerRequest, WorkerResponse } from './protocol';

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse, transfer?: Transferable[]) => void;
}

const ctx = self as unknown as WorkerScope;

let db: Database | null = null;

function requireDb(): Database {
  if (!db) {
    throw new Error('No database is currently open.');
  }
  return db;
}

function closeCurrentDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

function handleRequest(req: WorkerRequest): {
  data: unknown;
  transfer?: Transferable[];
} {
  switch (req.type) {
    case 'openBytes': {
      const nextDb = Database.deserialize(req.bytes);
      closeCurrentDb();
      db = nextDb;
      return {
        data: {
          schema: readSchema(db),
          fileSize: req.bytes.byteLength,
        },
      };
    }

    case 'createEmpty': {
      const nextDb = new Database(':memory:');
      closeCurrentDb();
      db = nextDb;
      const bytes = db.serialize();
      return {
        data: {
          schema: readSchema(db),
          fileSize: bytes.byteLength,
        },
      };
    }

    case 'close': {
      closeCurrentDb();
      return { data: undefined };
    }

    case 'queryPage': {
      const activeDb = requireDb();
      const { tableName, limit, offset, sortColumn, sortDirection, searchTerm, columns } =
        req.query;
      const pageData = queryTablePage(activeDb, tableName, {
        limit,
        offset,
        sortColumn,
        sortDirection,
        searchTerm,
        columns,
      });
      return { data: pageData };
    }

    case 'executeSql': {
      const activeDb = requireDb();
      const { results, mutated } = executeSqlStatements(activeDb, req.sql);
      return {
        data: {
          results,
          mutated,
          schema: readSchema(activeDb),
        },
      };
    }

    case 'createTable': {
      const activeDb = requireDb();
      const colDefs = req.columns.map(formatColumnDef).join(', ');
      activeDb.run(`CREATE TABLE ${quoteIdent(req.tableName)} (${colDefs})`);
      return { data: { schema: readSchema(activeDb) } };
    }

    case 'addColumn': {
      const activeDb = requireDb();
      activeDb.run(
        `ALTER TABLE ${quoteIdent(req.tableName)} ADD COLUMN ${formatColumnDef(req.column)}`
      );
      return { data: { schema: readSchema(activeDb) } };
    }

    case 'dropObject': {
      const activeDb = requireDb();
      const keyword = req.kind === 'table' ? 'TABLE' : 'VIEW';
      activeDb.run(`DROP ${keyword} ${quoteIdent(req.name)}`);
      return { data: { schema: readSchema(activeDb) } };
    }

    case 'saveView': {
      const activeDb = requireDb();
      const cleanedSql = req.selectSql.trim().replace(/;+\s*$/, '');
      if (req.mode === 'edit' && req.previousName) {
        const previousName = req.previousName;
        const tx = activeDb.transaction(() => {
          activeDb.run(`DROP VIEW ${quoteIdent(previousName)}`);
          activeDb.run(`CREATE VIEW ${quoteIdent(req.name)} AS ${cleanedSql}`);
        });
        tx();
      } else {
        activeDb.run(`CREATE VIEW ${quoteIdent(req.name)} AS ${cleanedSql}`);
      }
      return { data: { schema: readSchema(activeDb) } };
    }

    case 'editCell': {
      const activeDb = requireDb();
      const targetCol = req.columns[req.colIndex];
      if (!targetCol) {
        throw new Error('Target column not found.');
      }
      const { whereSql, params, needsLimit } = buildRowWhereClause(req.columns, req.row);
      const limitClause = needsLimit ? ' LIMIT 1' : '';
      activeDb.run(
        `UPDATE ${quoteIdent(req.tableName)} SET ${quoteIdent(targetCol.name)} = ? WHERE ${whereSql}${limitClause}`,
        (req.newValue ?? null) as SQLQueryBindings,
        ...params
      );
      return { data: { schema: readSchema(activeDb) } };
    }

    case 'insertRow': {
      const activeDb = requireDb();
      const colList = req.columns.map((c) => quoteIdent(c.name)).join(', ');
      const placeholders = req.columns.map(() => '?').join(', ');
      activeDb.run(
        `INSERT INTO ${quoteIdent(req.tableName)} (${colList}) VALUES (${placeholders})`,
        ...req.values.map((v) => (v ?? null) as SQLQueryBindings)
      );
      return { data: { schema: readSchema(activeDb) } };
    }

    case 'deleteRow': {
      const activeDb = requireDb();
      const { whereSql, params, needsLimit } = buildRowWhereClause(req.columns, req.row);
      const limitClause = needsLimit ? ' LIMIT 1' : '';
      activeDb.run(
        `DELETE FROM ${quoteIdent(req.tableName)} WHERE ${whereSql}${limitClause}`,
        ...params
      );
      return { data: { schema: readSchema(activeDb) } };
    }

    case 'serialize': {
      const activeDb = requireDb();
      const bytes = activeDb.serialize();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return {
        data: { bytes: copy },
        transfer: [copy.buffer],
      };
    }
  }
}

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    const { data, transfer } = handleRequest(req);
    ctx.postMessage(
      { id: req.id, ok: true, data: data as WorkerResponse extends { ok: true; data: infer D } ? D : never },
      transfer
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Worker operation failed.';
    ctx.postMessage({ id: req.id, ok: false, error: message });
  }
};
