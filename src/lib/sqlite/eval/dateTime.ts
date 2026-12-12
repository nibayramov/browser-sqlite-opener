import type { CellValue } from '../core/types';

export function evalSqliteDateBase(
  val: CellValue,
  modifiers: CellValue[] = [],
): Date | null {
  if (val === null || val === undefined) return null;
  const modStrs = modifiers
    .filter((m) => m !== null && m !== undefined)
    .map((m) => String(m).trim().toLowerCase());
  const hasUnixEpochMod = modStrs.includes('unixepoch');

  let d: Date;
  if (
    hasUnixEpochMod &&
    (typeof val === 'number' || /^-?\d+(\.\d+)?$/.test(String(val).trim()))
  ) {
    d = new Date(Number(val) * 1000);
  } else if (typeof val === 'number') {
    d = new Date((val - 2440587.5) * 86400000);
  } else {
    const s = String(val).trim();
    if (s.toLowerCase() === 'now') {
      d = new Date();
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      d = new Date(`${s}T00:00:00.000Z`);
    } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
      d = new Date(s.replace(' ', 'T') + 'Z');
    } else if (/^\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
      d = new Date(`2000-01-01T${s}Z`);
    } else {
      d = new Date(s);
    }
  }
  if (Number.isNaN(d.getTime())) return null;

  for (const mod of modStrs) {
    if (mod === 'unixepoch') continue;
    if (mod === 'start of month') {
      d.setUTCDate(1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (mod === 'start of year') {
      d.setUTCMonth(0, 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (mod === 'start of day') {
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (mod === 'localtime') {
      d = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
      continue;
    }
    if (mod === 'utc') {
      d = new Date(d.getTime() + d.getTimezoneOffset() * 60000);
      continue;
    }
    const wkMatch = mod.match(/^weekday\s+(\d)$/);
    if (wkMatch) {
      const target = Number(wkMatch[1]) % 7;
      const cur = d.getUTCDay();
      const diff = (target - cur + 7) % 7;
      d.setUTCDate(d.getUTCDate() + diff);
      continue;
    }
    const deltaMatch = mod.match(
      /^([+-]?\d+(?:\.\d+)?)\s+(year|years|month|months|day|days|hour|hours|minute|minutes|second|seconds)$/,
    );
    if (deltaMatch) {
      const amt = Number(deltaMatch[1]);
      const unit = deltaMatch[2].replace(/s$/, '');
      if (unit === 'year')
        d.setUTCFullYear(d.getUTCFullYear() + Math.trunc(amt));
      else if (unit === 'month')
        d.setUTCMonth(d.getUTCMonth() + Math.trunc(amt));
      else if (unit === 'day') d = new Date(d.getTime() + amt * 86400000);
      else if (unit === 'hour') d = new Date(d.getTime() + amt * 3600000);
      else if (unit === 'minute') d = new Date(d.getTime() + amt * 60000);
      else if (unit === 'second') d = new Date(d.getTime() + amt * 1000);
    }
  }
  return d;
}

function formatUtcDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function formatUtcTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function evalSqliteDateTime(
  val: CellValue,
  modifiers: CellValue[] = [],
): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? `${formatUtcDate(d)} ${formatUtcTime(d)}` : null;
}

export function evalSqliteDate(
  val: CellValue,
  modifiers: CellValue[] = [],
): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? formatUtcDate(d) : null;
}

export function evalSqliteTime(
  val: CellValue,
  modifiers: CellValue[] = [],
): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? formatUtcTime(d) : null;
}

export function evalSqliteUnixEpoch(
  val: CellValue,
  modifiers: CellValue[] = [],
): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? Math.trunc(d.getTime() / 1000) : null;
}

export function evalSqliteJulianDay(
  val: CellValue,
  modifiers: CellValue[] = [],
): CellValue {
  const d = evalSqliteDateBase(val, modifiers);
  return d ? d.getTime() / 86400000 + 2440587.5 : null;
}

export function evalSqliteStrftime(
  fmt: CellValue,
  val: CellValue,
  modifiers: CellValue[] = [],
): CellValue {
  if (fmt === null || val === null) return null;
  const dt = evalSqliteDateBase(val, modifiers);
  if (!dt) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const Y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = pad(dt.getUTCMonth() + 1);
  const d = pad(dt.getUTCDate());
  const H = pad(dt.getUTCHours());
  const M = pad(dt.getUTCMinutes());
  const S = pad(dt.getUTCSeconds());
  const w = String(dt.getUTCDay());
  const s = String(Math.trunc(dt.getTime() / 1000));
  return String(fmt)
    .replace(/%%/g, '\0')
    .replace(/%Y/g, Y)
    .replace(/%m/g, m)
    .replace(/%d/g, d)
    .replace(/%H/g, H)
    .replace(/%M/g, M)
    .replace(/%S/g, S)
    .replace(/%w/g, w)
    .replace(/%s/g, s)
    .replace(/\0/g, '%');
}
