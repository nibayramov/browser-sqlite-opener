import type { CellValue, ColumnInfo } from '../../types/sqlite';
import { getRowidAliasIndex, type MasterRow } from './sqliteParser';

export interface SerializableTable {
  name: string;
  sql: string;
  columns: ColumnInfo[];
  rows: CellValue[][];
}

export interface SerializableDatabaseInput {
  tables: SerializableTable[];
  views: MasterRow[];
  triggers: MasterRow[];
}

const PAGE_SIZE = 4096;
const USABLE_SIZE = PAGE_SIZE;

/**
 * Encodes a non-negative integer as a SQLite big-endian varint (1 to 9 bytes).
 */
export function encodeVarint(value: number): Uint8Array {
  let v = BigInt(Math.trunc(value));
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }

  if (v <= 0x7fn) {
    return new Uint8Array([Number(v)]);
  }

  // Check if 9 bytes are needed (value uses more than 56 bits)
  if (v > 0x00ffffffffffffffn) {
    const out = new Uint8Array(9);
    out[8] = Number(v & 0xffn);
    v >>= 8n;
    for (let i = 7; i >= 0; i--) {
      out[i] = Number((v & 0x7fn) | 0x80n);
      v >>= 7n;
    }
    return out;
  }

  const bytes: number[] = [];
  bytes.push(Number(v & 0x7fn));
  v >>= 7n;
  while (v > 0n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.reverse();
  return new Uint8Array(bytes);
}

function writeSignedIntBE(val: bigint, byteLen: number): Uint8Array {
  const out = new Uint8Array(byteLen);
  let v = val;
  for (let i = byteLen - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

const utf8Encoder = new TextEncoder();

/**
 * Encodes an array of CellValues into SQLite's binary record format.
 */
export function encodeRecord(values: CellValue[]): Uint8Array {
  const serialTypes: number[] = [];
  const bodyChunks: Uint8Array[] = [];

  for (const val of values) {
    if (val === null || val === undefined) {
      serialTypes.push(0);
    } else if (val instanceof Uint8Array) {
      serialTypes.push(12 + val.byteLength * 2);
      bodyChunks.push(val);
    } else if (typeof val === 'number') {
      if (Number.isInteger(val) && Number.isSafeInteger(val)) {
        if (val === 0) {
          serialTypes.push(8);
        } else if (val === 1) {
          serialTypes.push(9);
        } else if (val >= -128 && val <= 127) {
          serialTypes.push(1);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 1));
        } else if (val >= -32768 && val <= 32767) {
          serialTypes.push(2);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 2));
        } else if (val >= -8388608 && val <= 8388607) {
          serialTypes.push(3);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 3));
        } else if (val >= -2147483648 && val <= 2147483647) {
          serialTypes.push(4);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 4));
        } else if (val >= -140737488355328 && val <= 140737488355327) {
          serialTypes.push(5);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 6));
        } else {
          serialTypes.push(6);
          bodyChunks.push(writeSignedIntBE(BigInt(val), 8));
        }
      } else {
        serialTypes.push(7);
        const buf = new ArrayBuffer(8);
        new DataView(buf).setFloat64(0, val, false);
        bodyChunks.push(new Uint8Array(buf));
      }
    } else {
      const encoded = utf8Encoder.encode(String(val));
      serialTypes.push(13 + encoded.byteLength * 2);
      bodyChunks.push(encoded);
    }
  }

  const serialTypeBytes = serialTypes.map(encodeVarint);
  const stTotalLen = serialTypeBytes.reduce((sum, b) => sum + b.byteLength, 0);

  // Header size includes its own varint length
  let headerSize = stTotalLen + 1;
  while (encodeVarint(headerSize).byteLength + stTotalLen !== headerSize) {
    headerSize = encodeVarint(headerSize).byteLength + stTotalLen;
  }
  const headerSizeBytes = encodeVarint(headerSize);
  const bodyTotalLen = bodyChunks.reduce((sum, b) => sum + b.byteLength, 0);

  const out = new Uint8Array(headerSize + bodyTotalLen);
  let offset = 0;
  out.set(headerSizeBytes, offset);
  offset += headerSizeBytes.byteLength;

  for (const st of serialTypeBytes) {
    out.set(st, offset);
    offset += st.byteLength;
  }

  for (const chunk of bodyChunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}

interface EncodedCell {
  rowid: number;
  cellBytes: Uint8Array;
}

class PageAllocator {
  // 1-indexed pages: pages[0] is Page 1
  pages: Uint8Array[] = [new Uint8Array(PAGE_SIZE)];

  allocate(): { pageNum: number; page: Uint8Array } {
    const page = new Uint8Array(PAGE_SIZE);
    this.pages.push(page);
    return { pageNum: this.pages.length, page };
  }

  /**
   * Builds a Table Leaf cell (with overflow pages allocated if payload > U - 35).
   */
  buildTableLeafCell(rowid: number, payload: Uint8Array): EncodedCell {
    const X = USABLE_SIZE - 35;
    const payloadSizeVarint = encodeVarint(payload.byteLength);
    const rowidVarint = encodeVarint(rowid);

    if (payload.byteLength <= X) {
      const cellBytes = new Uint8Array(
        payloadSizeVarint.byteLength + rowidVarint.byteLength + payload.byteLength
      );
      let pos = 0;
      cellBytes.set(payloadSizeVarint, pos);
      pos += payloadSizeVarint.byteLength;
      cellBytes.set(rowidVarint, pos);
      pos += rowidVarint.byteLength;
      cellBytes.set(payload, pos);
      return { rowid, cellBytes };
    }

    // Spill onto overflow pages
    const M = Math.floor(((USABLE_SIZE - 12) * 32) / 255) - 23;
    const K = M + ((payload.byteLength - M) % (USABLE_SIZE - 4));
    const localSize = K <= X ? K : M;

    const overflowChunkCapacity = USABLE_SIZE - 4;
    const remaining = payload.subarray(localSize);
    const overflowPages: { pageNum: number; page: Uint8Array }[] = [];

    for (let off = 0; off < remaining.byteLength; off += overflowChunkCapacity) {
      const alloc = this.allocate();
      const chunk = remaining.subarray(off, Math.min(off + overflowChunkCapacity, remaining.byteLength));
      alloc.page.set(chunk, 4);
      overflowPages.push(alloc);
    }

    for (let i = 0; i < overflowPages.length; i++) {
      const nextNum = i + 1 < overflowPages.length ? overflowPages[i + 1].pageNum : 0;
      new DataView(overflowPages[i].page.buffer).setUint32(0, nextNum, false);
    }

    const firstOverflowPage = overflowPages[0].pageNum;
    const cellBytes = new Uint8Array(
      payloadSizeVarint.byteLength + rowidVarint.byteLength + localSize + 4
    );
    let pos = 0;
    cellBytes.set(payloadSizeVarint, pos);
    pos += payloadSizeVarint.byteLength;
    cellBytes.set(rowidVarint, pos);
    pos += rowidVarint.byteLength;
    cellBytes.set(payload.subarray(0, localSize), pos);
    pos += localSize;
    new DataView(cellBytes.buffer, cellBytes.byteOffset).setUint32(pos, firstOverflowPage, false);

    return { rowid, cellBytes };
  }

  /**
   * Writes a set of cells into one or more Table Leaf (0x0d) pages,
   * and builds Table Interior (0x05) pages if multiple leaf pages are needed.
   * If `fixedRootPageNum === 1`, writes the root directly onto Page 1 (with 100-byte DB header offset).
   */
  buildTableBTree(cells: EncodedCell[], fixedRootPageNum?: number): number {
    // Pack cells into leaf groups
    const leafGroups: EncodedCell[][] = [];
    let currentGroup: EncodedCell[] = [];
    let currentUsed = 0;

    // If fixedRootPageNum === 1 and everything fits on page 1, reserve 100 bytes for DB header
    const maxSinglePagePayload = (fixedRootPageNum === 1 ? USABLE_SIZE - 100 : USABLE_SIZE) - 8;
    const maxNormalLeafPayload = USABLE_SIZE - 8;

    // Quick check if all cells fit on a single page
    const totalIfSingle = cells.reduce((sum, c) => sum + c.cellBytes.byteLength + 2, 0);
    if (totalIfSingle <= maxSinglePagePayload) {
      const target =
        fixedRootPageNum === 1
          ? { pageNum: 1, page: this.pages[0] }
          : this.allocate();
      writeLeafPage(target.page, cells, target.pageNum === 1 ? 100 : 0);
      return target.pageNum;
    }

    for (const cell of cells) {
      const needed = cell.cellBytes.byteLength + 2;
      if (currentGroup.length > 0 && currentUsed + needed > maxNormalLeafPayload) {
        leafGroups.push(currentGroup);
        currentGroup = [];
        currentUsed = 0;
      }
      currentGroup.push(cell);
      currentUsed += needed;
    }
    if (currentGroup.length > 0) {
      leafGroups.push(currentGroup);
    }

    // Write each leaf page
    let levelNodes: { pageNum: number; maxRowid: number }[] = leafGroups.map((group) => {
      const alloc = this.allocate();
      writeLeafPage(alloc.page, group, 0);
      return {
        pageNum: alloc.pageNum,
        maxRowid: group[group.length - 1].rowid,
      };
    });

    // Build interior levels bottom-up until a single root remains
    while (levelNodes.length > 1) {
      const nextLevel: { pageNum: number; maxRowid: number }[] = [];
      const isTopCandidate = levelNodes.length <= 200; // fits easily in a single interior page

      // Pack interior cells: each cell = 4-byte leftChildPage + varint(key)
      let idx = 0;
      while (idx < levelNodes.length) {
        const usePage1 = fixedRootPageNum === 1 && isTopCandidate && idx === 0;
        const headerOffset = usePage1 ? 100 : 0;
        const maxInteriorSpace = USABLE_SIZE - headerOffset - 12;

        const interiorCells: { leftChild: number; key: number; bytes: Uint8Array }[] = [];
        let used = 0;

        while (idx < levelNodes.length - 1) {
          const node = levelNodes[idx];
          const keyVarint = encodeVarint(node.maxRowid);
          const cellBytes = new Uint8Array(4 + keyVarint.byteLength);
          new DataView(cellBytes.buffer).setUint32(0, node.pageNum, false);
          cellBytes.set(keyVarint, 4);

          if (interiorCells.length > 0 && used + cellBytes.byteLength + 2 > maxInteriorSpace) {
            break;
          }
          interiorCells.push({ leftChild: node.pageNum, key: node.maxRowid, bytes: cellBytes });
          used += cellBytes.byteLength + 2;
          idx++;
        }

        const rightMostNode = levelNodes[idx];
        idx++;

        const target =
          fixedRootPageNum === 1 && idx >= levelNodes.length && nextLevel.length === 0
            ? { pageNum: 1, page: this.pages[0] }
            : this.allocate();

        writeInteriorPage(
          target.page,
          interiorCells.map((c) => c.bytes),
          rightMostNode.pageNum,
          target.pageNum === 1 ? 100 : 0
        );

        nextLevel.push({
          pageNum: target.pageNum,
          maxRowid: rightMostNode.maxRowid,
        });
      }

      levelNodes = nextLevel;
    }

    return levelNodes[0].pageNum;
  }
}

function writeLeafPage(page: Uint8Array, cells: EncodedCell[], headerOffset: number): void {
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  let cellContentStart = USABLE_SIZE;
  const pointerOffsets: number[] = [];

  for (const cell of cells) {
    cellContentStart -= cell.cellBytes.byteLength;
    page.set(cell.cellBytes, cellContentStart);
    pointerOffsets.push(cellContentStart);
  }

  // Page header (8 bytes)
  view.setUint8(headerOffset + 0, 0x0d); // Table leaf page
  view.setUint16(headerOffset + 1, 0, false); // First freeblock
  view.setUint16(headerOffset + 3, cells.length, false); // Cell count
  view.setUint16(
    headerOffset + 5,
    cellContentStart === 65536 ? 0 : cellContentStart,
    false
  ); // Start of cell content area
  view.setUint8(headerOffset + 7, 0); // Fragmented free bytes

  // Cell pointer array
  const ptrBase = headerOffset + 8;
  for (let i = 0; i < pointerOffsets.length; i++) {
    view.setUint16(ptrBase + i * 2, pointerOffsets[i], false);
  }
}

function writeInteriorPage(
  page: Uint8Array,
  cellBytesList: Uint8Array[],
  rightMostChild: number,
  headerOffset: number
): void {
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  let cellContentStart = USABLE_SIZE;
  const pointerOffsets: number[] = [];

  for (const cellBytes of cellBytesList) {
    cellContentStart -= cellBytes.byteLength;
    page.set(cellBytes, cellContentStart);
    pointerOffsets.push(cellContentStart);
  }

  // Page header (12 bytes)
  view.setUint8(headerOffset + 0, 0x05); // Table interior page
  view.setUint16(headerOffset + 1, 0, false);
  view.setUint16(headerOffset + 3, cellBytesList.length, false);
  view.setUint16(headerOffset + 5, cellContentStart === 65536 ? 0 : cellContentStart, false);
  view.setUint8(headerOffset + 7, 0);
  view.setUint32(headerOffset + 8, rightMostChild, false);

  const ptrBase = headerOffset + 12;
  for (let i = 0; i < pointerOffsets.length; i++) {
    view.setUint16(ptrBase + i * 2, pointerOffsets[i], false);
  }
}

function compareSqliteValues(a: CellValue, b: CellValue): number {
  const rank = (v: CellValue) => {
    if (v === null) return 0;
    if (typeof v === 'number') return 1;
    if (typeof v === 'string') return 2;
    return 3;
  };
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (a === null || b === null) return 0;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  const ba = a as Uint8Array;
  const bb = b as Uint8Array;
  const len = Math.min(ba.byteLength, bb.byteLength);
  for (let i = 0; i < len; i++) {
    if (ba[i] !== bb[i]) return ba[i] - bb[i];
  }
  return ba.byteLength - bb.byteLength;
}

function writeIndexLeafPage(page: Uint8Array, cellBytesList: Uint8Array[]): void {
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  let cellContentStart = USABLE_SIZE;
  const pointerOffsets: number[] = [];

  for (const cellBytes of cellBytesList) {
    cellContentStart -= cellBytes.byteLength;
    page.set(cellBytes, cellContentStart);
    pointerOffsets.push(cellContentStart);
  }

  view.setUint8(0, 0x0a); // Index leaf page
  view.setUint16(1, 0, false);
  view.setUint16(3, cellBytesList.length, false);
  view.setUint16(5, cellContentStart === 65536 ? 0 : cellContentStart, false);
  view.setUint8(7, 0);

  for (let i = 0; i < pointerOffsets.length; i++) {
    view.setUint16(8 + i * 2, pointerOffsets[i], false);
  }
}

/**
 * Finds column indices declared with inline UNIQUE in a CREATE TABLE statement.
 */
function findUniqueColumnIndices(createSql: string, columns: ColumnInfo[]): number[] {
  const openIdx = createSql.indexOf('(');
  const closeIdx = createSql.lastIndexOf(')');
  if (openIdx === -1 || closeIdx === -1) return [];
  const body = createSql.slice(openIdx + 1, closeIdx);
  const uniqueIndices: number[] = [];

  for (const col of columns) {
    const escaped = col.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const colRegex = new RegExp(`(?:^|,)\\s*"?${escaped}"?\\b[^,]*\\bUNIQUE\\b`, 'i');
    if (colRegex.test(body)) {
      uniqueIndices.push(col.cid);
    }
  }
  return uniqueIndices;
}

/**
 * Serializes tables, views, and triggers into a spec-compliant SQLite 3 binary file.
 */
export function serializeSqliteDatabase(input: SerializableDatabaseInput): Uint8Array {
  const allocator = new PageAllocator();
  const masterEntries: CellValue[][] = [];
  const sequenceRows: { name: string; seq: number }[] = [];

  // 1. Write each table's B-Tree (and any UNIQUE autoindexes) starting from page 2+
  for (const table of input.tables) {
    const rowidAliasIdx = getRowidAliasIndex(table.columns);
    let nextAutoRowid = 1;

    const preparedRows = table.rows.map((row) => {
      let rowid: number;
      if (
        rowidAliasIdx >= 0 &&
        typeof row[rowidAliasIdx] === 'number' &&
        Number.isInteger(row[rowidAliasIdx])
      ) {
        rowid = row[rowidAliasIdx] as number;
        if (rowid >= nextAutoRowid) nextAutoRowid = rowid + 1;
      } else {
        rowid = nextAutoRowid++;
      }

      const recordValues = row.map((val, idx) => (idx === rowidAliasIdx ? null : val));
      return { rowid, recordValues, fullRow: row };
    });

    preparedRows.sort((a, b) => a.rowid - b.rowid);

    let prevRowid = -Infinity;
    for (const r of preparedRows) {
      if (r.rowid <= prevRowid) {
        r.rowid = prevRowid + 1;
      }
      prevRowid = r.rowid;
    }

    const cells = preparedRows.map((r) =>
      allocator.buildTableLeafCell(r.rowid, encodeRecord(r.recordValues))
    );

    const rootPage = allocator.buildTableBTree(cells);
    masterEntries.push(['table', table.name, table.name, rootPage, table.sql]);

    if (/\bAUTOINCREMENT\b/i.test(table.sql) && preparedRows.length > 0) {
      sequenceRows.push({ name: table.name, seq: preparedRows[preparedRows.length - 1].rowid });
    }

    // Build sqlite_autoindex_<table>_<n> for inline UNIQUE columns
    const uniqueColIndices = findUniqueColumnIndices(table.sql, table.columns);
    uniqueColIndices.forEach((colIdx, idxNum) => {
      const entries = preparedRows
        .map((r) => ({ key: r.fullRow[colIdx], rowid: r.rowid }))
        .sort((a, b) => {
          const cmp = compareSqliteValues(a.key, b.key);
          return cmp !== 0 ? cmp : a.rowid - b.rowid;
        });

      const indexCells = entries.map((e) => {
        const rec = encodeRecord([e.key, e.rowid]);
        const lenVarint = encodeVarint(rec.byteLength);
        const cell = new Uint8Array(lenVarint.byteLength + rec.byteLength);
        cell.set(lenVarint, 0);
        cell.set(rec, lenVarint.byteLength);
        return cell;
      });

      const idxPage = allocator.allocate();
      writeIndexLeafPage(idxPage.page, indexCells);
      masterEntries.push([
        'index',
        `sqlite_autoindex_${table.name}_${idxNum + 1}`,
        table.name,
        idxPage.pageNum,
        null,
      ]);
    });
  }

  // 2. Write sqlite_sequence if any table uses AUTOINCREMENT
  if (sequenceRows.length > 0) {
    const seqCells = sequenceRows.map((s, idx) =>
      allocator.buildTableLeafCell(idx + 1, encodeRecord([s.name, s.seq]))
    );
    const seqRoot = allocator.buildTableBTree(seqCells);
    masterEntries.push([
      'table',
      'sqlite_sequence',
      'sqlite_sequence',
      seqRoot,
      'CREATE TABLE sqlite_sequence(name,seq)',
    ]);
  }

  // 3. Append views and triggers (rootpage = 0)
  for (const view of input.views) {
    masterEntries.push(['view', view.name, view.tbl_name, 0, view.sql]);
  }
  for (const trigger of input.triggers) {
    masterEntries.push(['trigger', trigger.name, trigger.tbl_name, 0, trigger.sql]);
  }

  // 4. Build sqlite_master on Page 1
  const masterCells = masterEntries.map((entry, idx) =>
    allocator.buildTableLeafCell(idx + 1, encodeRecord(entry))
  );
  allocator.buildTableBTree(masterCells, 1);

  // 5. Write 100-byte SQLite3 database header onto Page 1
  const page1 = allocator.pages[0];
  const headerView = new DataView(page1.buffer, page1.byteOffset, 100);
  const magicBytes = utf8Encoder.encode('SQLite format 3\0');
  page1.set(magicBytes, 0);

  headerView.setUint16(16, PAGE_SIZE, false);
  headerView.setUint8(18, 1);
  headerView.setUint8(19, 1);
  headerView.setUint8(20, 0);
  headerView.setUint8(21, 64);
  headerView.setUint8(22, 32);
  headerView.setUint8(23, 32);
  headerView.setUint32(24, 1, false);
  headerView.setUint32(28, allocator.pages.length, false);
  headerView.setUint32(32, 0, false);
  headerView.setUint32(36, 0, false);
  headerView.setUint32(40, 1, false);
  headerView.setUint32(44, 4, false);
  headerView.setUint32(48, 0, false);
  headerView.setUint32(52, 0, false);
  headerView.setUint32(56, 1, false);
  headerView.setUint32(60, 0, false);
  headerView.setUint32(64, 0, false);
  headerView.setUint32(68, 0, false);
  headerView.setUint32(92, 1, false);
  headerView.setUint32(96, 3045000, false);

  // 6. Concatenate all pages into a single Uint8Array
  const totalBytes = new Uint8Array(allocator.pages.length * PAGE_SIZE);
  for (let i = 0; i < allocator.pages.length; i++) {
    totalBytes.set(allocator.pages[i], i * PAGE_SIZE);
  }

  return totalBytes;
}
