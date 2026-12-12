import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const publicDir = join(import.meta.dir, '..', 'public');
mkdirSync(publicDir, { recursive: true });

const dbPath = join(publicDir, 'test.sqlite');
if (existsSync(dbPath)) {
  rmSync(dbPath);
}

const db = new Database(dbPath, { create: true });

db.exec(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'engineer', 'designer', 'viewer')),
    is_active INTEGER NOT NULL DEFAULT 1,
    metadata_json TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('planning', 'active', 'paused', 'completed')),
    budget REAL NOT NULL,
    started_at TEXT,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    assignee_id INTEGER,
    title TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 2,
    status TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'review', 'done')),
    estimated_hours REAL,
    due_date TEXT,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE TABLE activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    action TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE INDEX idx_tasks_project_status ON tasks(project_id, status);
  CREATE INDEX idx_activity_created_at ON activity_logs(created_at);

  CREATE VIEW v_project_summary AS
  SELECT
    p.id AS project_id,
    p.name AS project_name,
    p.status,
    p.budget,
    u.username AS owner,
    COUNT(t.id) AS total_tasks,
    SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) AS completed_tasks,
    ROUND(COALESCE(SUM(t.estimated_hours), 0), 1) AS total_hours
  FROM projects p
  JOIN users u ON u.id = p.owner_id
  LEFT JOIN tasks t ON t.project_id = p.id
  GROUP BY p.id;
`);

const insertUser = db.prepare(`
  INSERT INTO users (username, email, role, is_active, metadata_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const users = [
  [
    'leyla_a',
    'leyla@example.com',
    'admin',
    1,
    JSON.stringify({ team: 'Core', tz: 'Asia/Baku' }),
    '2026-01-12T09:15:00Z',
  ],
  [
    'murad_dev',
    'murad@example.com',
    'engineer',
    1,
    JSON.stringify({ team: 'Platform', langs: ['ts', 'rust'] }),
    '2026-01-18T11:30:00Z',
  ],
  [
    'nigar_ux',
    'nigar@example.com',
    'designer',
    1,
    JSON.stringify({ team: 'Product', figma: true }),
    '2026-02-02T14:20:00Z',
  ],
  [
    'rashad_k',
    'rashad@example.com',
    'engineer',
    1,
    JSON.stringify({ team: 'Data', langs: ['sql', 'python'] }),
    '2026-02-19T08:45:00Z',
  ],
  ['aydan_m', 'aydan@example.com', 'viewer', 0, null, '2026-03-05T16:10:00Z'],
] as const;

for (const u of users) {
  insertUser.run(...u);
}

const insertProject = db.prepare(`
  INSERT INTO projects (owner_id, name, status, budget, started_at)
  VALUES (?, ?, ?, ?, ?)
`);

const projects = [
  [1, 'SQLite Browser Lens', 'active', 18500.0, '2026-04-01'],
  [2, 'Edge Cache Gateway', 'active', 42000.5, '2026-03-15'],
  [3, 'Design System v3', 'completed', 12800.0, '2026-01-25'],
  [4, 'Telemetry Pipeline', 'planning', 27500.0, null],
] as const;

for (const p of projects) {
  insertProject.run(...p);
}

const insertTask = db.prepare(`
  INSERT INTO tasks (project_id, assignee_id, title, priority, status, estimated_hours, due_date)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const tasks = [
  [1, 2, 'Integrate sql.js WASM loader', 1, 'done', 6.5, '2026-04-10'],
  [1, 3, 'Design schema explorer sidebar', 2, 'done', 8.0, '2026-04-14'],
  [1, 2, 'Add CSV and JSON export', 2, 'in_progress', 4.0, '2026-04-22'],
  [1, 4, 'Implement SQL query history', 3, 'todo', 3.5, '2026-04-28'],
  [2, 2, 'Benchmark Bun HTTP server throughput', 1, 'done', 12.0, '2026-03-29'],
  [2, 4, 'Add Prometheus metrics endpoint', 2, 'review', 5.5, '2026-04-18'],
  [2, null, 'Write failover runbook', 3, 'todo', 4.0, null],
  [3, 3, 'Publish color tokens package', 1, 'done', 10.0, '2026-02-20'],
  [3, 1, 'Audit WCAG AA contrast ratios', 2, 'done', 6.0, '2026-03-01'],
  [4, 4, 'Draft ingestion schema RFC', 1, 'in_progress', 7.5, '2026-05-05'],
] as const;

for (const t of tasks) {
  insertTask.run(...t);
}

const insertLog = db.prepare(`
  INSERT INTO activity_logs (user_id, action, details, created_at)
  VALUES (?, ?, ?, ?)
`);

const logs = [
  [
    1,
    'project.created',
    'Created project SQLite Browser Lens',
    '2026-04-01T10:00:00Z',
  ],
  [
    2,
    'task.completed',
    'Finished integrating sql.js WASM loader',
    '2026-04-10T17:42:00Z',
  ],
  [
    3,
    'task.completed',
    'Completed schema explorer design',
    '2026-04-14T15:18:00Z',
  ],
  [
    4,
    'query.executed',
    'Ran analytical aggregation on v_project_summary',
    '2026-04-16T09:05:00Z',
  ],
  [
    null,
    'system.vacuum',
    'Scheduled database maintenance completed',
    '2026-04-17T02:00:00Z',
  ],
] as const;

for (const l of logs) {
  insertLog.run(...l);
}

db.close();
console.log(`Generated test SQLite database at: ${dbPath}`);
