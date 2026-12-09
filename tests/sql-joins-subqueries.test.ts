import { afterAll, describe, test } from 'bun:test';
import { createDualDb } from './helpers';

describe('SQL JOINs and subqueries', () => {
  const dual = createDualDb(`
    CREATE TABLE departments (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE employees (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      dept_id INTEGER,
      manager_id INTEGER,
      salary INTEGER
    );
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      lead_id INTEGER
    );

    INSERT INTO departments (id, name) VALUES
      (1, 'Engineering'),
      (2, 'Design'),
      (3, 'Marketing');

    INSERT INTO employees (id, name, dept_id, manager_id, salary) VALUES
      (1, 'Leyla', 1, NULL, 120),
      (2, 'Murad', 1, 1, 95),
      (3, 'Rashad', 2, 1, 90),
      (4, 'Nigar', NULL, 2, 80);

    INSERT INTO projects (id, title, lead_id) VALUES
      (10, 'SQLite Lens', 1),
      (20, 'Design System', 3),
      (30, 'Orphan Project', NULL);
  `);

  afterAll(() => {
    dual.close();
  });

  test('INNER JOIN and implicit JOIN', () => {
    dual.assertQueryMatches(`
      SELECT e.id, e.name, d.name AS dept
      FROM employees e
      INNER JOIN departments d ON e.dept_id = d.id
      ORDER BY e.id;
    `);
    dual.assertQueryMatches(`
      SELECT e.name, d.name
      FROM employees e
      JOIN departments d ON e.dept_id = d.id
      WHERE e.salary >= 95
      ORDER BY e.id;
    `);
  });

  test('LEFT JOIN preserves unmatched left rows with NULLs', () => {
    dual.assertQueryMatches(`
      SELECT e.id, e.name, d.name AS dept
      FROM employees e
      LEFT JOIN departments d ON e.dept_id = d.id
      ORDER BY e.id;
    `);
    dual.assertQueryMatches(`
      SELECT d.id, d.name, e.name AS emp
      FROM departments d
      LEFT JOIN employees e ON d.id = e.dept_id
      ORDER BY d.id, e.id;
    `);
  });

  test('multi-way chained JOINs and self-JOINs', () => {
    dual.assertQueryMatches(`
      SELECT p.title, e.name AS lead_name, d.name AS dept_name
      FROM projects p
      LEFT JOIN employees e ON p.lead_id = e.id
      LEFT JOIN departments d ON e.dept_id = d.id
      ORDER BY p.id;
    `);
    dual.assertQueryMatches(`
      SELECT e.name AS emp, m.name AS manager
      FROM employees e
      LEFT JOIN employees m ON e.manager_id = m.id
      ORDER BY e.id;
    `);
  });

  test('IN (SELECT ...) and NOT IN (SELECT ...)', () => {
    dual.assertQueryMatches(`
      SELECT id, name
      FROM employees
      WHERE id IN (SELECT lead_id FROM projects WHERE lead_id IS NOT NULL)
      ORDER BY id;
    `);
    dual.assertQueryMatches(`
      SELECT id, name
      FROM departments
      WHERE id NOT IN (SELECT dept_id FROM employees WHERE dept_id IS NOT NULL)
      ORDER BY id;
    `);
  });

  test('uncorrelated EXISTS and NOT EXISTS', () => {
    dual.assertQueryMatches(`
      SELECT d.id, d.name
      FROM departments d
      WHERE EXISTS (SELECT 1 FROM employees WHERE dept_id = 1)
      ORDER BY d.id;
    `);
    dual.assertQueryMatches(`
      SELECT d.id, d.name
      FROM departments d
      WHERE NOT EXISTS (SELECT 1 FROM employees WHERE dept_id = 999)
      ORDER BY d.id;
    `);
  });

  test('uncorrelated scalar subqueries in SELECT and WHERE', () => {
    dual.assertQueryMatches(`
      SELECT
        e.id,
        e.name,
        (SELECT COUNT(*) FROM projects) AS total_projects
      FROM employees e
      ORDER BY e.id;
    `);
    dual.assertQueryMatches(`
      SELECT id, name, salary
      FROM employees
      WHERE salary > (SELECT AVG(salary) FROM employees)
      ORDER BY id;
    `);
  });

  test('correlated EXISTS, NOT EXISTS, IN, and scalar subqueries', () => {
    dual.assertQueryMatches(`
      SELECT d.id, d.name
      FROM departments d
      WHERE EXISTS (SELECT 1 FROM employees e WHERE e.dept_id = d.id)
      ORDER BY d.id;
    `);
    dual.assertQueryMatches(`
      SELECT d.id, d.name
      FROM departments d
      WHERE NOT EXISTS (SELECT 1 FROM employees e WHERE e.dept_id = d.id)
      ORDER BY d.id;
    `);
    dual.assertQueryMatches(`
      SELECT
        d.id,
        d.name,
        (SELECT COUNT(*) FROM employees e WHERE e.dept_id = d.id) AS headcount,
        (SELECT MAX(e.salary) FROM employees e WHERE e.dept_id = d.id) AS top_salary
      FROM departments d
      ORDER BY d.id;
    `);
    dual.assertQueryMatches(`
      SELECT e.id, e.name, e.salary
      FROM employees e
      WHERE e.salary >= (
        SELECT AVG(e2.salary)
        FROM employees e2
        WHERE e2.dept_id = e.dept_id
      )
      ORDER BY e.id;
    `);
    dual.assertQueryMatches(`
      SELECT e.id, e.name
      FROM employees e
      WHERE e.id IN (SELECT p.lead_id FROM projects p WHERE p.lead_id = e.id)
      ORDER BY e.id;
    `);
  });
});
