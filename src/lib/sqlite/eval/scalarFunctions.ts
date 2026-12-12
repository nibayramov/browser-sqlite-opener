import type { CellValue } from '../core/types';
import {
  bytesToHex,
  compareValues,
  isTruthy,
  toSqliteNumber,
  UTF8_ENCODER,
} from '../core/values';
import { getActiveCustomRegistry, invokeCustomScalar } from './customFunctions';
import {
  evalSqliteDate,
  evalSqliteDateTime,
  evalSqliteJulianDay,
  evalSqliteStrftime,
  evalSqliteTime,
  evalSqliteUnixEpoch,
} from './dateTime';
import { evalJsonFunc } from './jsonFunctions';

export function likeMatch(
  value: CellValue,
  pattern: CellValue,
  escapeVal?: CellValue,
): boolean {
  if (value === null || pattern === null) return false;
  const str = String(value);
  const pat = String(pattern);
  if (escapeVal !== undefined && escapeVal !== null) {
    const escStr = String(escapeVal);
    if (escStr.length > 0) {
      const esc = escStr[0];
      let regexStr = '^';
      for (let i = 0; i < pat.length; i++) {
        const ch = pat[i];
        if (ch === esc && i + 1 < pat.length) {
          regexStr += pat[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        } else if (ch === '%') {
          regexStr += '[\\s\\S]*';
        } else if (ch === '_') {
          regexStr += '.';
        } else {
          regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
      }
      regexStr += '$';
      return new RegExp(regexStr, 'i').test(str);
    }
  }
  const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regexStr =
    '^' + escaped.replace(/%/g, '[\\s\\S]*').replace(/_/g, '.') + '$';
  return new RegExp(regexStr, 'i').test(str);
}

export function globMatch(value: CellValue, pattern: CellValue): boolean {
  if (value === null || pattern === null) return false;
  const str = String(value);
  const pat = String(pattern);
  let regexStr = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      regexStr += '[\\s\\S]*';
    } else if (ch === '?') {
      regexStr += '.';
    } else if (ch === '[') {
      const close = pat.indexOf(']', i + 1);
      if (close !== -1) {
        let cls = pat.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        regexStr += `[${cls}]`;
        i = close;
      } else {
        regexStr += '\\[';
      }
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexStr += '$';
  return new RegExp(regexStr).test(str);
}

function toStrictMathNumber(v: CellValue | undefined): number | null {
  if (v === null || v === undefined || v instanceof Uint8Array) return null;
  if (typeof v === 'number') return Number.isNaN(v) ? null : v;
  const trimmed = String(v).trim();
  if (trimmed === '') return null;
  const n = Number(trimmed);
  return Number.isNaN(n) ? null : n;
}

export function evalScalarFunc(fn: string, args: CellValue[]): CellValue {
  const customReg = getActiveCustomRegistry();
  if (customReg) {
    const customEntry = customReg.findScalar(fn, args.length);
    if (customEntry) {
      return invokeCustomScalar(customReg, customEntry, args);
    }
  }
  switch (fn) {
    case 'COALESCE':
    case 'IFNULL':
      return args.find((a) => a !== null) ?? null;
    case 'NULLIF':
      return args.length >= 2 && compareValues(args[0], args[1]) === 0
        ? null
        : (args[0] ?? null);
    case 'IIF':
      return isTruthy(args[0] ?? null) ? (args[1] ?? null) : (args[2] ?? null);
    case 'LIKELY':
    case 'UNLIKELY':
      return args[0] ?? null;
    case 'MIN': {
      if (args.length === 0) return null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === null || args[i] === undefined) return null;
      }
      let m = args[0];
      for (let i = 1; i < args.length; i++) {
        if (compareValues(args[i], m) < 0) m = args[i];
      }
      return m;
    }
    case 'MAX': {
      if (args.length === 0) return null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === null || args[i] === undefined) return null;
      }
      let m = args[0];
      for (let i = 1; i < args.length; i++) {
        if (compareValues(args[i], m) > 0) m = args[i];
      }
      return m;
    }
    case 'ROUND': {
      if (args[0] === null || args[0] === undefined) return null;
      const digits =
        args[1] !== undefined && args[1] !== null
          ? Math.trunc(toSqliteNumber(args[1]))
          : 0;
      const factor = 10 ** digits;
      const scaled = toSqliteNumber(args[0]) * factor;
      const rounded =
        (scaled < 0 ? -Math.round(-scaled) : Math.round(scaled)) / factor;
      return Object.is(rounded, -0) ? 0 : rounded;
    }
    case 'ABS': {
      const v = args[0];
      if (v === null || v === undefined) return null;
      if (typeof v === 'bigint') return v < 0n ? -v : v;
      return Math.abs(toSqliteNumber(v));
    }
    case 'SIGN': {
      const n = toStrictMathNumber(args[0]);
      if (n === null) return null;
      return n > 0 ? 1 : n < 0 ? -1 : 0;
    }
    case 'MOD': {
      const a = toStrictMathNumber(args[0]);
      const b = toStrictMathNumber(args[1]);
      if (a === null || b === null || b === 0) return null;
      const r = a % b;
      return Object.is(r, -0) ? 0 : r;
    }
    case 'CEIL':
    case 'CEILING': {
      const n = toStrictMathNumber(args[0]);
      if (n === null) return null;
      const r = Math.ceil(n);
      return Object.is(r, -0) ? 0 : r;
    }
    case 'FLOOR': {
      const n = toStrictMathNumber(args[0]);
      if (n === null) return null;
      const r = Math.floor(n);
      return Object.is(r, -0) ? 0 : r;
    }
    case 'TRUNC': {
      const n = toStrictMathNumber(args[0]);
      if (n === null) return null;
      const r = Math.trunc(n);
      return Object.is(r, -0) ? 0 : r;
    }
    case 'POWER':
    case 'POW': {
      const a = toStrictMathNumber(args[0]);
      const b = toStrictMathNumber(args[1]);
      if (a === null || b === null) return null;
      const r = a ** b;
      return Number.isNaN(r) ? null : r;
    }
    case 'SQRT': {
      const n = toStrictMathNumber(args[0]);
      return n === null || n < 0 ? null : Math.sqrt(n);
    }
    case 'EXP': {
      const n = toStrictMathNumber(args[0]);
      return n === null ? null : Math.exp(n);
    }
    case 'LN': {
      const n = toStrictMathNumber(args[0]);
      return n === null || n <= 0 ? null : Math.log(n);
    }
    case 'LOG': {
      const a = toStrictMathNumber(args[0]);
      if (a === null) return null;
      if (args.length >= 2) {
        const x = toStrictMathNumber(args[1]);
        if (x === null) return null;
        return a <= 0 || a === 1 || x <= 0 ? null : Math.log(x) / Math.log(a);
      }
      return a <= 0 ? null : Math.log10(a);
    }
    case 'LOG10': {
      const n = toStrictMathNumber(args[0]);
      return n === null || n <= 0 ? null : Math.log10(n);
    }
    case 'LOG2': {
      const n = toStrictMathNumber(args[0]);
      return n === null || n <= 0 ? null : Math.log2(n);
    }
    case 'SIN': {
      const n = toStrictMathNumber(args[0]);
      return n === null ? null : Math.sin(n);
    }
    case 'COS': {
      const n = toStrictMathNumber(args[0]);
      return n === null ? null : Math.cos(n);
    }
    case 'TAN': {
      const n = toStrictMathNumber(args[0]);
      return n === null ? null : Math.tan(n);
    }
    case 'PI':
      return Math.PI;
    case 'LOWER':
      return args[0] === null ? null : String(args[0]).toLowerCase();
    case 'UPPER':
      return args[0] === null ? null : String(args[0]).toUpperCase();
    case 'LENGTH':
      if (args[0] === null) return null;
      return args[0] instanceof Uint8Array
        ? args[0].byteLength
        : String(args[0]).length;
    case 'TRIM':
    case 'LTRIM':
    case 'RTRIM': {
      if (args[0] === null || args[0] === undefined) return null;
      const s = String(args[0]);
      const chars = args.length >= 2 ? args[1] : ' ';
      if (chars === null) return null;
      const charSet = new Set(String(chars));
      let lo = 0;
      let hi = s.length;
      if (fn !== 'RTRIM') {
        while (lo < hi && charSet.has(s[lo])) lo++;
      }
      if (fn !== 'LTRIM') {
        while (hi > lo && charSet.has(s[hi - 1])) hi--;
      }
      return s.slice(lo, hi);
    }
    case 'REPLACE': {
      if (
        args[0] === null ||
        args[1] === null ||
        args[2] === null ||
        args[0] === undefined ||
        args[1] === undefined ||
        args[2] === undefined
      ) {
        return null;
      }
      const s = String(args[0]);
      const target = String(args[1]);
      if (target === '') return s;
      return s.split(target).join(String(args[2]));
    }
    case 'INSTR': {
      if (
        args[0] === null ||
        args[1] === null ||
        args[0] === undefined ||
        args[1] === undefined
      )
        return null;
      return String(args[0]).indexOf(String(args[1])) + 1;
    }
    case 'CHAR': {
      return args
        .filter((a) => a !== null && a !== undefined)
        .map((a) => String.fromCodePoint(Math.trunc(Number(a))))
        .join('');
    }
    case 'UNICODE': {
      if (args[0] === null || args[0] === undefined) return null;
      const s = String(args[0]);
      return s.length === 0 ? null : (s.codePointAt(0) ?? null);
    }
    case 'PRINTF':
    case 'FORMAT': {
      if (args[0] === null || args[0] === undefined) return null;
      const fmt = String(args[0]);
      let argIdx = 1;
      return fmt.replace(
        /%(%|([-+0 #]*)(\d*)(?:\.(\d+))?([sdifuxXc]))/g,
        (match, spec, flags = '', widthStr = '', precStr = '', type = '') => {
          if (spec === '%') return '%';
          const val = args[argIdx++];
          if (type === 's') {
            const s = val === null || val === undefined ? '' : String(val);
            return precStr ? s.slice(0, Number(precStr)) : s;
          }
          if (type === 'c') {
            return val === null || val === undefined
              ? ''
              : String(val).slice(0, 1);
          }
          const num = val === null || val === undefined ? 0 : Number(val);
          if (type === 'd' || type === 'i' || type === 'u') {
            const intVal = Math.trunc(num);
            const sign = intVal < 0 ? '-' : '';
            let digits = String(Math.abs(intVal));
            const width = widthStr ? Number(widthStr) : 0;
            const padChar = flags.includes('0') ? '0' : ' ';
            if (width > digits.length + sign.length) {
              if (padChar === '0') {
                digits = digits.padStart(width - sign.length, '0');
              } else {
                return (sign + digits).padStart(width, ' ');
              }
            }
            return sign + digits;
          }
          if (type === 'f') {
            const prec = precStr !== '' ? Number(precStr) : 6;
            return num.toFixed(prec);
          }
          if (type === 'x' || type === 'X') {
            const hex = Math.trunc(num).toString(16);
            return type === 'X' ? hex.toUpperCase() : hex;
          }
          return match;
        },
      );
    }
    case 'SUBSTR':
    case 'SUBSTRING': {
      if (args[0] === null || args[0] === undefined) return null;
      const isBlob = args[0] instanceof Uint8Array;
      const totalLen = isBlob
        ? (args[0] as Uint8Array).length
        : String(args[0]).length;
      let start = Math.trunc(Number(args[1] ?? 1));
      let len =
        args[2] !== undefined && args[2] !== null
          ? Math.trunc(Number(args[2]))
          : undefined;
      if (start === 0) {
        if (len !== undefined) len = len >= 0 ? len - 1 : 0;
        start = 1;
      }
      let sliceStart = 0;
      let sliceEnd = totalLen;
      if (start > 0) {
        const idx = start - 1;
        if (len === undefined) {
          sliceStart = idx;
        } else if (len >= 0) {
          sliceStart = idx;
          sliceEnd = idx + len;
        } else {
          sliceStart = Math.max(0, idx + len);
          sliceEnd = idx;
        }
      } else {
        const idx = totalLen + start;
        if (len === undefined) {
          sliceStart = Math.max(0, idx);
        } else if (len >= 0) {
          const end = idx + len;
          if (end <= 0) {
            return isBlob ? new Uint8Array(0) : '';
          }
          sliceStart = Math.max(0, idx);
          sliceEnd = end;
        } else {
          sliceStart = Math.max(0, idx + len);
          sliceEnd = Math.max(0, idx);
        }
      }
      return isBlob
        ? (args[0] as Uint8Array).slice(sliceStart, sliceEnd)
        : String(args[0]).slice(sliceStart, sliceEnd);
    }
    case 'TYPEOF': {
      const v = args[0];
      if (v === null) return 'null';
      if (v instanceof Uint8Array) return 'blob';
      if (typeof v === 'bigint') return 'integer';
      if (typeof v === 'number')
        return Number.isInteger(v) ? 'integer' : 'real';
      return 'text';
    }
    case 'HEX': {
      const v = args[0];
      if (v === null || v === undefined) return '';
      if (v instanceof Uint8Array) return bytesToHex(v);
      return bytesToHex(UTF8_ENCODER.encode(String(v)));
    }
    case 'ZEROBLOB': {
      const len = Math.max(0, Math.trunc(Number(args[0] ?? 0)));
      return new Uint8Array(len);
    }
    case 'QUOTE': {
      const v = args[0];
      if (v === null || v === undefined) return 'NULL';
      if (v instanceof Uint8Array) return `X'${bytesToHex(v)}'`;
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'number') return String(v);
      return `'${String(v).replace(/'/g, "''")}'`;
    }
    case 'DATETIME':
      return evalSqliteDateTime(args[0] ?? null, args.slice(1));
    case 'DATE':
      return evalSqliteDate(args[0] ?? null, args.slice(1));
    case 'TIME':
      return evalSqliteTime(args[0] ?? null, args.slice(1));
    case 'UNIXEPOCH':
      return evalSqliteUnixEpoch(args[0] ?? null, args.slice(1));
    case 'JULIANDAY':
      return evalSqliteJulianDay(args[0] ?? null, args.slice(1));
    case 'STRFTIME':
      return evalSqliteStrftime(
        args[0] ?? null,
        args[1] ?? null,
        args.slice(2),
      );
    case 'CURRENT_DATE':
      return evalSqliteDate('now');
    case 'CURRENT_TIME':
      return evalSqliteTime('now');
    case 'CURRENT_TIMESTAMP':
      return evalSqliteDateTime('now');
    default: {
      if (fn === 'JSON' || fn.startsWith('JSON_')) {
        const jsonRes = evalJsonFunc(fn, args);
        if (jsonRes !== undefined) return jsonRes;
      }
      throw new Error(`Unsupported SQL function: ${fn}`);
    }
  }
}
