import type { CellValue, ColumnInfo } from '../core/types';
import { compareSqliteStorageOrder, UTF8_ENCODER } from '../core/values';
import { getRowidAliasIndex, parseTableConstraints } from '../schema/constraints';
import { encodeRecord, prepareEncodedRecord, varintByteLen, writePreparedRecordInto, writeVarintInto } from './recordCodec';
import type { MasterRow } from './types';
import { encodeVarint } from './varint';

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

interface EncodedCell {
  rowid: number;
  cellBytes: Uint8Array;
}

function finalizeLeafPageHeader(
  page: Uint8Array,
  cellCount: number,
  cellContentStart: number,
  headerOffset: number
): void {
  page[headerOffset] = 0x0d; // Table leaf page
  page[headerOffset + 1] = 0;
  page[headerOffset + 2] = 0;
  page[headerOffset + 3] = (cellCount >>> 8) & 0xff;
  page[headerOffset + 4] = cellCount & 0xff;
  const startVal = cellContentStart === 65536 ? 0 : cellContentStart;
  page[headerOffset + 5] = (startVal >>> 8) & 0xff;
  page[headerOffset + 6] = startVal & 0xff;
  page[headerOffset + 7] = 0;
}

class PageAllocator {
  // Contiguous growable buffer storing 1-indexed pages (Page 1 at offset 0)
  buffer: Uint8Array;
  pageCount = 1;

  constructor(initialPages = 16) {
    this.buffer = new Uint8Array(Math.max(2, initialPages) * PAGE_SIZE);
  }

  getPageView(pageNum: number): Uint8Array {
    const off = (pageNum - 1) * PAGE_SIZE;
    return this.buffer.subarray(off, off + PAGE_SIZE);
  }

  private ensurePageCapacity(neededPages: number): void {
    const neededBytes = neededPages * PAGE_SIZE;
    if (neededBytes <= this.buffer.byteLength) return;
    let nextBytes = this.buffer.byteLength * 2;
    while (nextBytes < neededBytes) nextBytes *= 2;
    const grown = new Uint8Array(nextBytes);
    grown.set(this.buffer.subarray(0, this.pageCount * PAGE_SIZE));
    this.buffer = grown;
  }

  allocate(): { pageNum: number; page: Uint8Array } {
    const pageNum = ++this.pageCount;
    this.ensurePageCapacity(pageNum);
    return { pageNum, page: this.getPageView(pageNum) };
  }

  allocateOffset(): { pageNum: number; pageOffset: number } {
    const pageNum = ++this.pageCount;
    this.ensurePageCapacity(pageNum);
    return { pageNum, pageOffset: (pageNum - 1) * PAGE_SIZE };
  }

  /**
   * Builds a Table Leaf cell (with overflow pages allocated if payload > U - 35).
   */
  buildTableLeafCell(rowid: number, payload: Uint8Array): EncodedCell {
    const X = USABLE_SIZE - 35;
    const pLen = varintByteLen(payload.byteLength);
    const rLen = varintByteLen(rowid);

    if (payload.byteLength <= X) {
      const cellBytes = new Uint8Array(pLen + rLen + payload.byteLength);
      let pos = writeVarintInto(cellBytes, 0, payload.byteLength);
      pos = writeVarintInto(cellBytes, pos, rowid);
      cellBytes.set(payload, pos);
      return { rowid, cellBytes };
    }

    // Spill onto overflow pages
    const M = Math.floor(((USABLE_SIZE - 12) * 32) / 255) - 23;
    const K = M + ((payload.byteLength - M) % (USABLE_SIZE - 4));
    const localSize = K <= X ? K : M;

    const overflowChunkCapacity = USABLE_SIZE - 4;
    const remaining = payload.subarray(localSize);
    const overflowPageNums: number[] = [];

    for (let off = 0; off < remaining.byteLength; off += overflowChunkCapacity) {
      const { pageNum, pageOffset } = this.allocateOffset();
      const chunk = remaining.subarray(off, Math.min(off + overflowChunkCapacity, remaining.byteLength));
      this.buffer.set(chunk, pageOffset + 4);
      overflowPageNums.push(pageNum);
    }

    const bufView = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
    for (let i = 0; i < overflowPageNums.length; i++) {
      const nextNum = i + 1 < overflowPageNums.length ? overflowPageNums[i + 1] : 0;
      bufView.setUint32((overflowPageNums[i] - 1) * PAGE_SIZE, nextNum, false);
    }

    const firstOverflowPage = overflowPageNums[0];
    const cellBytes = new Uint8Array(pLen + rLen + localSize + 4);
    let pos = writeVarintInto(cellBytes, 0, payload.byteLength);
    pos = writeVarintInto(cellBytes, pos, rowid);
    cellBytes.set(payload.subarray(0, localSize), pos);
    pos += localSize;
    new DataView(cellBytes.buffer, cellBytes.byteOffset).setUint32(pos, firstOverflowPage, false);

    return { rowid, cellBytes };
  }

  /**
   * Streams sorted table rows directly into Table Leaf (0x0d) pages with zero per-row
   * Uint8Array allocations for inline cells, then builds interior pages bottom-up.
   */
  buildTableBTreeStreaming(
    rows: CellValue[][],
    rowids: Float64Array,
    order: Int32Array | null,
    rowidAliasIdx: number
  ): number {
    const count = rows.length;
    if (count === 0) {
      const alloc = this.allocate();
      finalizeLeafPageHeader(alloc.page, 0, USABLE_SIZE, 0);
      return alloc.pageNum;
    }

    const X = USABLE_SIZE - 35;
    const levelNodes: { pageNum: number; maxRowid: number }[] = [];

    let { pageNum: curPageNum, pageOffset: curBase } = this.allocateOffset();
    let buf = this.buffer;
    let cellCount = 0;
    let cellContentStart = USABLE_SIZE;
    let lastRowidInPage = 0;

    for (let idx = 0; idx < count; idx++) {
      const srcIdx = order ? order[idx] : idx;
      const row = rows[srcIdx];
      const rowid = rowids[srcIdx];
      const len = prepareEncodedRecord(row, rowidAliasIdx);

      if (len <= X) {
        const cellLen = (len < 0x80 ? 1 : varintByteLen(len)) + (rowid >= 0 && rowid < 0x80 ? 1 : varintByteLen(rowid)) + len;
        const ptrEnd = 8 + (cellCount + 1) * 2;
        if (cellCount > 0 && ptrEnd > cellContentStart - cellLen) {
          finalizeLeafPageHeader(buf, cellCount, cellContentStart, curBase);
          levelNodes.push({ pageNum: curPageNum, maxRowid: lastRowidInPage });
          const next = this.allocateOffset();
          curPageNum = next.pageNum;
          curBase = next.pageOffset;
          buf = this.buffer;
          cellCount = 0;
          cellContentStart = USABLE_SIZE;
        }
        cellContentStart -= cellLen;
        let pos = writeVarintInto(buf, curBase + cellContentStart, len);
        pos = writeVarintInto(buf, pos, rowid);
        writePreparedRecordInto(buf, pos);
        const ptrPos = curBase + 8 + cellCount * 2;
        buf[ptrPos] = (cellContentStart >>> 8) & 0xff;
        buf[ptrPos + 1] = cellContentStart & 0xff;
        cellCount++;
        lastRowidInPage = rowid;
      } else {
        const overflowBuf = new Uint8Array(len);
        writePreparedRecordInto(overflowBuf, 0);
        const overflowCell = this.buildTableLeafCell(rowid, overflowBuf);
        buf = this.buffer;
        const cellLen = overflowCell.cellBytes.byteLength;
        const ptrEnd = 8 + (cellCount + 1) * 2;
        if (cellCount > 0 && ptrEnd > cellContentStart - cellLen) {
          finalizeLeafPageHeader(buf, cellCount, cellContentStart, curBase);
          levelNodes.push({ pageNum: curPageNum, maxRowid: lastRowidInPage });
          const next = this.allocateOffset();
          curPageNum = next.pageNum;
          curBase = next.pageOffset;
          buf = this.buffer;
          cellCount = 0;
          cellContentStart = USABLE_SIZE;
        }
        cellContentStart -= cellLen;
        buf.set(overflowCell.cellBytes, curBase + cellContentStart);
        const ptrPos = curBase + 8 + cellCount * 2;
        buf[ptrPos] = (cellContentStart >>> 8) & 0xff;
        buf[ptrPos + 1] = cellContentStart & 0xff;
        cellCount++;
        lastRowidInPage = rowid;
      }
    }

    finalizeLeafPageHeader(buf, cellCount, cellContentStart, curBase);
    levelNodes.push({ pageNum: curPageNum, maxRowid: lastRowidInPage });

    return this.buildInteriorLevels(levelNodes);
  }

  private buildInteriorLevels(
    initialNodes: { pageNum: number; maxRowid: number }[],
    fixedRootPageNum?: number
  ): number {
    let levelNodes = initialNodes;

    while (levelNodes.length > 1) {
      const nextLevel: { pageNum: number; maxRowid: number }[] = [];
      const isTopCandidate = levelNodes.length <= 200;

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
            ? { pageNum: 1, page: this.getPageView(1) }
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

  /**
   * Writes a set of cells into one or more Table Leaf (0x0d) pages,
   * and builds Table Interior (0x05) pages if multiple leaf pages are needed.
   * If `fixedRootPageNum === 1`, writes the root directly onto Page 1 (with 100-byte DB header offset).
   */
  buildTableBTree(cells: EncodedCell[], fixedRootPageNum?: number): number {
    const leafGroups: EncodedCell[][] = [];
    let currentGroup: EncodedCell[] = [];
    let currentUsed = 0;

    const maxSinglePagePayload = (fixedRootPageNum === 1 ? USABLE_SIZE - 100 : USABLE_SIZE) - 8;
    const maxNormalLeafPayload = USABLE_SIZE - 8;

    const totalIfSingle = cells.reduce((sum, c) => sum + c.cellBytes.byteLength + 2, 0);
    if (totalIfSingle <= maxSinglePagePayload) {
      const target =
        fixedRootPageNum === 1
          ? { pageNum: 1, page: this.getPageView(1) }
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

    const levelNodes: { pageNum: number; maxRowid: number }[] = leafGroups.map((group) => {
      const alloc = this.allocate();
      writeLeafPage(alloc.page, group, 0);
      return {
        pageNum: alloc.pageNum,
        maxRowid: group[group.length - 1].rowid,
      };
    });

    return this.buildInteriorLevels(levelNodes, fixedRootPageNum);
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

  view.setUint8(headerOffset + 0, 0x0d);
  view.setUint16(headerOffset + 1, 0, false);
  view.setUint16(headerOffset + 3, cells.length, false);
  view.setUint16(
    headerOffset + 5,
    cellContentStart === 65536 ? 0 : cellContentStart,
    false
  );
  view.setUint8(headerOffset + 7, 0);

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

  view.setUint8(headerOffset + 0, 0x05);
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

function writeIndexLeafPage(page: Uint8Array, cellBytesList: Uint8Array[]): void {
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  let cellContentStart = USABLE_SIZE;
  const pointerOffsets: number[] = [];

  for (const cellBytes of cellBytesList) {
    cellContentStart -= cellBytes.byteLength;
    page.set(cellBytes, cellContentStart);
    pointerOffsets.push(cellContentStart);
  }

  view.setUint8(0, 0x0a);
  view.setUint16(1, 0, false);
  view.setUint16(3, cellBytesList.length, false);
  view.setUint16(5, cellContentStart === 65536 ? 0 : cellContentStart, false);
  view.setUint8(7, 0);

  for (let i = 0; i < pointerOffsets.length; i++) {
    view.setUint16(8 + i * 2, pointerOffsets[i], false);
  }
}

/**
 * Finds column indices declared with single-column UNIQUE constraints in a CREATE TABLE statement.
 */
function findUniqueColumnIndices(createSql: string, columns: ColumnInfo[]): number[] {
  const { uniqueGroups } = parseTableConstraints(createSql);
  const uniqueIndices: number[] = [];
  for (const group of uniqueGroups) {
    if (group.length !== 1) continue;
    const targetLower = group[0].toLowerCase();
    const col = columns.find((c) => c.name.toLowerCase() === targetLower);
    if (col && !uniqueIndices.includes(col.cid)) {
      uniqueIndices.push(col.cid);
    }
  }
  return uniqueIndices;
}

/**
 * Serializes tables, views, and triggers into a spec-compliant SQLite 3 binary file.
 */
export function serializeSqliteDatabase(input: SerializableDatabaseInput): Uint8Array {
  let estRows = 0;
  for (let i = 0; i < input.tables.length; i++) estRows += input.tables[i].rows.length;
  const allocator = new PageAllocator(Math.max(16, Math.ceil(estRows / 80) + 16));
  const masterEntries: CellValue[][] = [];
  const sequenceRows: { name: string; seq: number }[] = [];

  // 1. Write each table's B-Tree (and any UNIQUE autoindexes) starting from page 2+
  for (const table of input.tables) {
    const rowidAliasIdx = getRowidAliasIndex(table.columns);
    const rows = table.rows;
    const rowCount = rows.length;
    const rowids = new Float64Array(rowCount);
    let nextAutoRowid = 1;
    let isStrictlyAscending = true;
    let prevRid = -Infinity;

    for (let i = 0; i < rowCount; i++) {
      let rowid: number;
      if (rowidAliasIdx >= 0) {
        const v = rows[i][rowidAliasIdx];
        if (typeof v === 'number' && Number.isInteger(v)) {
          rowid = v;
          if (rowid >= nextAutoRowid) nextAutoRowid = rowid + 1;
        } else {
          rowid = nextAutoRowid++;
        }
      } else {
        rowid = nextAutoRowid++;
      }
      rowids[i] = rowid;
      if (rowid <= prevRid) isStrictlyAscending = false;
      prevRid = rowid;
    }

    let order: Int32Array | null = null;
    if (!isStrictlyAscending && rowCount > 1) {
      order = new Int32Array(rowCount);
      for (let i = 0; i < rowCount; i++) order[i] = i;
      order.sort((a, b) => rowids[a] - rowids[b]);

      let prev = -Infinity;
      for (let i = 0; i < rowCount; i++) {
        const idx = order[i];
        if (rowids[idx] <= prev) {
          rowids[idx] = prev + 1;
        }
        prev = rowids[idx];
      }
    }

    const rootPage = allocator.buildTableBTreeStreaming(rows, rowids, order, rowidAliasIdx);
    masterEntries.push(['table', table.name, table.name, rootPage, table.sql]);

    if (/\bAUTOINCREMENT\b/i.test(table.sql) && rowCount > 0) {
      const lastIdx = order ? order[rowCount - 1] : rowCount - 1;
      sequenceRows.push({ name: table.name, seq: rowids[lastIdx] });
    }

    // Build sqlite_autoindex_<table>_<n> for inline UNIQUE columns
    const uniqueColIndices = findUniqueColumnIndices(table.sql, table.columns);
    uniqueColIndices.forEach((colIdx, idxNum) => {
      const entries = new Array<{ key: CellValue; rowid: number }>(rowCount);
      for (let i = 0; i < rowCount; i++) {
        const srcIdx = order ? order[i] : i;
        entries[i] = { key: rows[srcIdx][colIdx], rowid: rowids[srcIdx] };
      }
      entries.sort((a, b) => {
        const cmp = compareSqliteStorageOrder(a.key, b.key);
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
  const page1 = allocator.getPageView(1);
  const headerView = new DataView(page1.buffer, page1.byteOffset, 100);
  const magicBytes = UTF8_ENCODER.encode('SQLite format 3\0');
  page1.set(magicBytes, 0);

  headerView.setUint16(16, PAGE_SIZE, false);
  headerView.setUint8(18, 1);
  headerView.setUint8(19, 1);
  headerView.setUint8(20, 0);
  headerView.setUint8(21, 64);
  headerView.setUint8(22, 32);
  headerView.setUint8(23, 32);
  headerView.setUint32(24, 1, false);
  headerView.setUint32(28, allocator.pageCount, false);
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

  // 6. Return exact-length view over the single contiguous page buffer (zero final copy!)
  return allocator.buffer.subarray(0, allocator.pageCount * PAGE_SIZE);
}
