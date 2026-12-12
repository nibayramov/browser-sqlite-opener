import type { CellValue, QueryResult } from '../lib/sqlite/core/types';

function formatCellForExport(val: CellValue): string {
  if (val === null) return '';
  if (val instanceof Uint8Array) {
    return `<BLOB ${val.byteLength} bytes>`;
  }
  return String(val);
}

export function exportAsCsv(result: QueryResult, filename: string): void {
  const escapeCsv = (str: string) => {
    if (/[",\n\r]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines: string[] = [];
  lines.push(result.columns.map(escapeCsv).join(','));
  for (const row of result.values) {
    lines.push(
      row.map((cell) => escapeCsv(formatCellForExport(cell))).join(','),
    );
  }

  downloadBlob(
    new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' }),
    filename,
  );
}

export function exportAsJson(result: QueryResult, filename: string): void {
  const objects = result.values.map((row) => {
    const obj: Record<string, string | number | null> = {};
    result.columns.forEach((col, i) => {
      const val = row[i];
      obj[col] =
        val instanceof Uint8Array
          ? `<BLOB ${val.byteLength} bytes>`
          : typeof val === 'bigint'
            ? val.toString()
            : val;
    });
    return obj;
  });

  downloadBlob(
    new Blob([JSON.stringify(objects, null, 2)], {
      type: 'application/json;charset=utf-8;',
    }),
    filename,
  );
}

export function exportDatabaseBytes(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  downloadBlob(new Blob([copy], { type: 'application/x-sqlite3' }), filename);
}

export function downloadBinaryBytes(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  downloadBlob(
    new Blob([copy.buffer], { type: 'application/octet-stream' }),
    filename,
  );
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
