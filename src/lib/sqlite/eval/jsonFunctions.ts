import type { CellValue } from '../core/types';

type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

type PathStep =
  | { kind: 'key'; key: string }
  | { kind: 'index'; index: number; fromEnd?: boolean; append?: boolean };

function parseJsonStrict(val: CellValue, fnName: string): JsonValue {
  if (typeof val !== 'string') {
    throw new Error(`malformed JSON in ${fnName}`);
  }
  try {
    return JSON.parse(val) as JsonValue;
  } catch {
    throw new Error(`malformed JSON in ${fnName}`);
  }
}

function parseJsonPath(pathRaw: string): PathStep[] {
  if (!pathRaw.startsWith('$')) {
    throw new Error(`JSON path error near '${pathRaw}'`);
  }
  const steps: PathStep[] = [];
  let i = 1;
  const n = pathRaw.length;
  while (i < n) {
    const ch = pathRaw[i];
    if (ch === '.') {
      i++;
      if (i >= n) throw new Error(`JSON path error near '${pathRaw}'`);
      if (pathRaw[i] === '"') {
        i++;
        let key = '';
        while (i < n && pathRaw[i] !== '"') {
          if (pathRaw[i] === '\\' && i + 1 < n) {
            i++;
          }
          key += pathRaw[i++];
        }
        if (i >= n || pathRaw[i] !== '"') {
          throw new Error(`JSON path error near '${pathRaw}'`);
        }
        i++;
        steps.push({ kind: 'key', key });
      } else {
        const start = i;
        while (i < n && pathRaw[i] !== '.' && pathRaw[i] !== '[') i++;
        const key = pathRaw.slice(start, i);
        if (!key) throw new Error(`JSON path error near '${pathRaw}'`);
        steps.push({ kind: 'key', key });
      }
    } else if (ch === '[') {
      i++;
      const close = pathRaw.indexOf(']', i);
      if (close === -1) throw new Error(`JSON path error near '${pathRaw}'`);
      const inner = pathRaw.slice(i, close).trim();
      i = close + 1;
      if (inner === '#') {
        steps.push({ kind: 'index', index: 0, append: true });
      } else if (inner.startsWith('#-')) {
        const offset = Number(inner.slice(2));
        if (!Number.isInteger(offset) || offset < 0) {
          throw new Error(`JSON path error near '${pathRaw}'`);
        }
        steps.push({ kind: 'index', index: offset, fromEnd: true });
      } else {
        const idx = Number(inner);
        if (!Number.isInteger(idx) || idx < 0) {
          throw new Error(`JSON path error near '${pathRaw}'`);
        }
        steps.push({ kind: 'index', index: idx });
      }
    } else {
      throw new Error(`JSON path error near '${pathRaw}'`);
    }
  }
  return steps;
}

function normalizeArrowPath(pathVal: CellValue): PathStep[] {
  if (typeof pathVal === 'number' || typeof pathVal === 'bigint') {
    const idx = Number(pathVal);
    if (!Number.isInteger(idx) || idx < 0)
      return [{ kind: 'index', index: -1 }];
    return [{ kind: 'index', index: idx }];
  }
  const s = String(pathVal);
  if (s.startsWith('$')) {
    return parseJsonPath(s);
  }
  return [{ kind: 'key', key: s }];
}

function resolvePath(
  root: JsonValue,
  steps: PathStep[],
): { found: boolean; value: JsonValue } {
  let cur: JsonValue = root;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.kind === 'key') {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
        return { found: false, value: null };
      }
      if (!Object.hasOwn(cur, step.key)) {
        return { found: false, value: null };
      }
      cur = cur[step.key];
    } else {
      if (!Array.isArray(cur)) return { found: false, value: null };
      if (step.append) return { found: false, value: null };
      const idx = step.fromEnd ? cur.length - step.index : step.index;
      if (idx < 0 || idx >= cur.length) return { found: false, value: null };
      cur = cur[idx];
    }
  }
  return { found: true, value: cur };
}

function jsonValueToSql(val: JsonValue): CellValue {
  if (val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number' || typeof val === 'string') return val;
  return JSON.stringify(val);
}

function sqlToJsonValue(val: CellValue): JsonValue {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'string') return val;
  throw new Error('JSON cannot hold BLOB values');
}

function jsonTypeName(val: JsonValue): string {
  if (val === null) return 'null';
  if (val === true) return 'true';
  if (val === false) return 'false';
  if (typeof val === 'number')
    return Number.isInteger(val) ? 'integer' : 'real';
  if (typeof val === 'string') return 'text';
  if (Array.isArray(val)) return 'array';
  return 'object';
}

function cloneJson(val: JsonValue): JsonValue {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(cloneJson);
  const out: { [key: string]: JsonValue } = {};
  for (const k of Object.keys(val)) {
    out[k] = cloneJson(val[k]);
  }
  return out;
}

function mutateJsonPath(
  root: JsonValue,
  steps: PathStep[],
  newVal: JsonValue,
  mode: 'set' | 'insert' | 'replace',
): JsonValue {
  if (steps.length === 0) {
    if (mode === 'insert') return root;
    return newVal;
  }

  let cur: JsonValue = root;
  for (let i = 0; i < steps.length - 1; i++) {
    const step = steps[i];
    if (step.kind === 'key') {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur))
        return root;
      if (!Object.hasOwn(cur, step.key)) return root;
      cur = cur[step.key];
    } else {
      if (!Array.isArray(cur) || step.append) return root;
      const idx = step.fromEnd ? cur.length - step.index : step.index;
      if (idx < 0 || idx >= cur.length) return root;
      cur = cur[idx];
    }
  }

  const last = steps[steps.length - 1];
  if (last.kind === 'key') {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur))
      return root;
    const exists = Object.hasOwn(cur, last.key);
    if (mode === 'insert' && exists) return root;
    if (mode === 'replace' && !exists) return root;
    cur[last.key] = newVal;
  } else {
    if (!Array.isArray(cur)) return root;
    if (last.append) {
      if (mode === 'replace') return root;
      cur.push(newVal);
      return root;
    }
    const idx = last.fromEnd ? cur.length - last.index : last.index;
    const exists = idx >= 0 && idx < cur.length;
    if (mode === 'insert' && exists) return root;
    if (mode === 'replace' && !exists) return root;
    if (exists) {
      cur[idx] = newVal;
    }
  }
  return root;
}

function removeJsonPath(root: JsonValue, steps: PathStep[]): JsonValue {
  if (steps.length === 0) return root;
  let cur: JsonValue = root;
  for (let i = 0; i < steps.length - 1; i++) {
    const step = steps[i];
    if (step.kind === 'key') {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur))
        return root;
      if (!Object.hasOwn(cur, step.key)) return root;
      cur = cur[step.key];
    } else {
      if (!Array.isArray(cur) || step.append) return root;
      const idx = step.fromEnd ? cur.length - step.index : step.index;
      if (idx < 0 || idx >= cur.length) return root;
      cur = cur[idx];
    }
  }

  const last = steps[steps.length - 1];
  if (last.kind === 'key') {
    if (cur !== null && typeof cur === 'object' && !Array.isArray(cur)) {
      delete cur[last.key];
    }
  } else if (Array.isArray(cur) && !last.append) {
    const idx = last.fromEnd ? cur.length - last.index : last.index;
    if (idx >= 0 && idx < cur.length) {
      cur.splice(idx, 1);
    }
  }
  return root;
}

function mergePatch(target: JsonValue, patch: JsonValue): JsonValue {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return cloneJson(patch);
  }
  const base: { [key: string]: JsonValue } =
    target !== null && typeof target === 'object' && !Array.isArray(target)
      ? (cloneJson(target) as { [key: string]: JsonValue })
      : {};
  for (const key of Object.keys(patch)) {
    const pv = patch[key];
    if (pv === null) {
      delete base[key];
    } else {
      base[key] = mergePatch(Object.hasOwn(base, key) ? base[key] : null, pv);
    }
  }
  return base;
}

export function evalJsonArrow(
  jsonVal: CellValue,
  pathVal: CellValue,
  extractText: boolean,
): CellValue {
  if (jsonVal === null || pathVal === null) return null;
  const parsed = parseJsonStrict(jsonVal, extractText ? '->>' : '->');
  const steps = normalizeArrowPath(pathVal);
  const res = resolvePath(parsed, steps);
  if (!res.found) return null;
  return extractText ? jsonValueToSql(res.value) : JSON.stringify(res.value);
}

export function evalJsonFunc(
  fn: string,
  args: CellValue[],
): CellValue | undefined {
  switch (fn) {
    case 'JSON': {
      const v = args[0] ?? null;
      if (v === null) return null;
      const parsed = parseJsonStrict(v, 'json');
      return JSON.stringify(parsed);
    }
    case 'JSON_VALID': {
      const v = args[0] ?? null;
      if (v === null) return null;
      if (typeof v !== 'string') return 0;
      try {
        JSON.parse(v);
        return 1;
      } catch {
        return 0;
      }
    }
    case 'JSON_ERROR_POSITION': {
      const v = args[0] ?? null;
      if (v === null) return null;
      if (typeof v !== 'string') return 1;
      try {
        JSON.parse(v);
        return 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        const m = msg.match(/position\s+(\d+)/i);
        return m ? Number(m[1]) + 1 : 1;
      }
    }
    case 'JSON_TYPE': {
      const v = args[0] ?? null;
      if (v === null) return null;
      const parsed = parseJsonStrict(v, 'json_type');
      if (args.length < 2) return jsonTypeName(parsed);
      const pathVal = args[1];
      if (pathVal === null) return null;
      const res = resolvePath(parsed, parseJsonPath(String(pathVal)));
      return res.found ? jsonTypeName(res.value) : null;
    }
    case 'JSON_EXTRACT': {
      const v = args[0] ?? null;
      if (v === null) return null;
      const parsed = parseJsonStrict(v, 'json_extract');
      if (args.length < 2) return null;
      if (args.length === 2) {
        if (args[1] === null) return null;
        const res = resolvePath(parsed, parseJsonPath(String(args[1])));
        return res.found ? jsonValueToSql(res.value) : null;
      }
      const out: JsonValue[] = [];
      for (let i = 1; i < args.length; i++) {
        if (args[i] === null) {
          out.push(null);
        } else {
          const res = resolvePath(parsed, parseJsonPath(String(args[i])));
          out.push(res.found ? res.value : null);
        }
      }
      return JSON.stringify(out);
    }
    case 'JSON_ARRAY': {
      const arr = args.map(sqlToJsonValue);
      return JSON.stringify(arr);
    }
    case 'JSON_OBJECT': {
      if (args.length % 2 !== 0) {
        throw new Error('json_object() requires an even number of arguments');
      }
      const obj: { [key: string]: JsonValue } = {};
      for (let i = 0; i < args.length; i += 2) {
        const key = args[i];
        if (key === null || key === undefined) {
          throw new Error('json_object() labels must be TEXT');
        }
        obj[String(key)] = sqlToJsonValue(args[i + 1] ?? null);
      }
      return JSON.stringify(obj);
    }
    case 'JSON_ARRAY_LENGTH': {
      const v = args[0] ?? null;
      if (v === null) return null;
      const parsed = parseJsonStrict(v, 'json_array_length');
      let target = parsed;
      if (args.length >= 2) {
        if (args[1] === null) return null;
        const res = resolvePath(parsed, parseJsonPath(String(args[1])));
        if (!res.found) return null;
        target = res.value;
      }
      return Array.isArray(target) ? target.length : 0;
    }
    case 'JSON_QUOTE': {
      const v = args[0] ?? null;
      if (v === null) return 'null';
      if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'string') return JSON.stringify(v);
      throw new Error('JSON cannot hold BLOB values');
    }
    case 'JSON_SET':
    case 'JSON_INSERT':
    case 'JSON_REPLACE': {
      const v = args[0] ?? null;
      if (v === null) return null;
      if ((args.length - 1) % 2 !== 0) {
        throw new Error(`${fn.toLowerCase()}() requires path/value pairs`);
      }
      let root = cloneJson(parseJsonStrict(v, fn.toLowerCase()));
      const mode =
        fn === 'JSON_SET' ? 'set' : fn === 'JSON_INSERT' ? 'insert' : 'replace';
      for (let i = 1; i < args.length; i += 2) {
        if (args[i] === null) continue;
        const steps = parseJsonPath(String(args[i]));
        root = mutateJsonPath(
          root,
          steps,
          sqlToJsonValue(args[i + 1] ?? null),
          mode,
        );
      }
      return JSON.stringify(root);
    }
    case 'JSON_REMOVE': {
      const v = args[0] ?? null;
      if (v === null) return null;
      let root = cloneJson(parseJsonStrict(v, 'json_remove'));
      for (let i = 1; i < args.length; i++) {
        if (args[i] === null) continue;
        const steps = parseJsonPath(String(args[i]));
        if (steps.length === 0) return null;
        root = removeJsonPath(root, steps);
      }
      return JSON.stringify(root);
    }
    case 'JSON_PATCH': {
      const target = args[0] ?? null;
      const patch = args[1] ?? null;
      if (target === null || patch === null) return null;
      const tVal = parseJsonStrict(target, 'json_patch');
      const pVal = parseJsonStrict(patch, 'json_patch');
      return JSON.stringify(mergePatch(tVal, pVal));
    }
    default:
      return undefined;
  }
}
