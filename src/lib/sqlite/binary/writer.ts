import type { CellValue, ColumnInfo } from '../core/types';
import { compareSqliteStorageOrder, getColumnAffinity, UTF8_ENCODER } from '../core/values';
import { getRowidAliasIndex, parseTableConstraints } from '../schema/constraints';
import {
  COL_HINT_ANY,
  COL_HINT_BLOB,
  COL_HINT_INT,
  COL_HINT_REAL,
  COL_HINT_ROWID,
  COL_HINT_TEXT,
  encodeRecord,
  prepareEncodedRecord,
  tryEncodeInlineCellDirect,
  varintByteLen,
  writePreparedRecordInto,
  writeVarintInto,
} from './recordCodec';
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

// Reusable scratch buffers for forward-packed leaf page assembly (zero per-row/per-page allocs).
// 8192 bytes lets tryEncodeInlineCellDirect speculatively write the next cell at `scratchPos < 4096`
// without overflowing before checking page capacity.
const LEAF_PAGE_SCRATCH = new Uint8Array(8192);
const LEAF_PTR_SCRATCH = new Uint16Array(1024);
const INTERIOR_PAGE_SCRATCH = new Uint8Array(PAGE_SIZE);

function buildColumnHints(columns: ColumnInfo[], rowidAliasIdx: number): Uint8Array {
  const hints = new Uint8Array(columns.length);
  for (let i = 0; i < columns.length; i++) {
    if (i === rowidAliasIdx) {
      hints[i] = COL_HINT_ROWID;
      continue;
    }
    const aff = getColumnAffinity(columns[i].type);
    if (aff === 'TEXT') hints[i] = COL_HINT_TEXT;
    else if (aff === 'INTEGER') hints[i] = COL_HINT_INT;
    else if (aff === 'REAL') hints[i] = COL_HINT_REAL;
    else if (aff === 'BLOB') hints[i] = COL_HINT_BLOB;
    else hints[i] = COL_HINT_ANY;
  }
  return hints;
}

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

function flushScratchLeafPage(
  buf: Uint8Array,
  curBase: number,
  cellCount: number,
  scratchPos: number
): void {
  const contentStart = USABLE_SIZE - scratchPos;
  buf.set(LEAF_PAGE_SCRATCH.subarray(0, scratchPos), curBase + contentStart);
  let ptrPos = curBase + 8;
  for (let i = 0; i < cellCount; i++) {
    const off = contentStart + LEAF_PTR_SCRATCH[i];
    buf[ptrPos] = (off >>> 8) & 0xff;
    buf[ptrPos + 1] = off & 0xff;
    ptrPos += 2;
  }
  finalizeLeafPageHeader(buf, cellCount, contentStart, curBase);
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

    const buf = this.buffer;
    for (let i = 0; i < overflowPageNums.length; i++) {
      const nextNum = i + 1 < overflowPageNums.length ? overflowPageNums[i + 1] : 0;
      const off = (overflowPageNums[i] - 1) * PAGE_SIZE;
      buf[off] = (nextNum >>> 24) & 0xff;
      buf[off + 1] = (nextNum >>> 16) & 0xff;
      buf[off + 2] = (nextNum >>> 8) & 0xff;
      buf[off + 3] = nextNum & 0xff;
    }

    const firstOverflowPage = overflowPageNums[0];
    const cellBytes = new Uint8Array(pLen + rLen + localSize + 4);
    let pos = writeVarintInto(cellBytes, 0, payload.byteLength);
    pos = writeVarintInto(cellBytes, pos, rowid);
    cellBytes.set(payload.subarray(0, localSize), pos);
    pos += localSize;
    cellBytes[pos] = (firstOverflowPage >>> 24) & 0xff;
    cellBytes[pos + 1] = (firstOverflowPage >>> 16) & 0xff;
    cellBytes[pos + 2] = (firstOverflowPage >>> 8) & 0xff;
    cellBytes[pos + 3] = firstOverflowPage & 0xff;

    return { rowid, cellBytes };
  }

  /**
   * Streams table rows directly into Table Leaf (0x0d) pages using forward-packed
   * 4 KB scratch pages (1 memcpy per leaf page) and zero per-row allocations for inline cells.
   * When `rowids === null`, streams optimistically assuming strictly ascending rowids and
   * returns `null` (rewinding `pageCount`) if an out-of-order/non-integer rowid is encountered.
   */
  buildTableBTreeStreaming(
    rows: CellValue[][],
    colHints: Uint8Array,
    rowidAliasIdx: number,
    rowids: Float64Array | null,
    order: Int32Array | null
  ): { rootPage: number; maxRowid: number } | null {
    const count = rows.length;
    if (count === 0) {
      const alloc = this.allocate();
      finalizeLeafPageHeader(alloc.page, 0, USABLE_SIZE, 0);
      return { rootPage: alloc.pageNum, maxRowid: 0 };
    }

    const savedPageCount = this.pageCount;
    const X = USABLE_SIZE - 35;
    const levelNodes: { pageNum: number; maxRowid: number }[] = [];

    let { pageNum: curPageNum, pageOffset: curBase } = this.allocateOffset();
    let cellCount = 0;
    let scratchPos = 0;
    let lastRowidInPage = 0;
    let prevRowid = -Infinity;

    for (let idx = 0; idx < count; idx++) {
      const srcIdx = order ? order[idx] : idx;
      const row = rows[srcIdx];
      let rowid: number;
      if (rowids !== null) {
        rowid = rowids[srcIdx];
      } else if (rowidAliasIdx >= 0) {
        const v = row[rowidAliasIdx];
        if (
          typeof v !== 'number' ||
          ((v | 0) !== v && !Number.isInteger(v)) ||
          v <= prevRowid
        ) {
          this.pageCount = savedPageCount;
          return null;
        }
        rowid = v;
        prevRowid = v;
      } else {
        rowid = idx + 1;
      }

      const directLen = tryEncodeInlineCellDirect(
        LEAF_PAGE_SCRATCH,
        scratchPos,
        rowid,
        row,
        colHints,
        X
      );

      if (directLen >= 0) {
        const ptrEnd = 8 + (cellCount + 1) * 2;
        if (cellCount > 0 && ptrEnd > USABLE_SIZE - (scratchPos + directLen)) {
          flushScratchLeafPage(this.buffer, curBase, cellCount, scratchPos);
          levelNodes.push({ pageNum: curPageNum, maxRowid: lastRowidInPage });
          const next = this.allocateOffset();
          curPageNum = next.pageNum;
          curBase = next.pageOffset;
          LEAF_PAGE_SCRATCH.copyWithin(0, scratchPos, scratchPos + directLen);
          LEAF_PTR_SCRATCH[0] = 0;
          scratchPos = directLen;
          cellCount = 1;
          lastRowidInPage = rowid;
        } else {
          LEAF_PTR_SCRATCH[cellCount++] = scratchPos;
          scratchPos += directLen;
          lastRowidInPage = rowid;
        }
      } else {
        const len = prepareEncodedRecord(row, rowidAliasIdx);
        if (len <= X) {
          const cellLen =
            (len < 0x80 ? 1 : varintByteLen(len)) +
            (rowid >= 0 && rowid < 0x80 ? 1 : varintByteLen(rowid)) +
            len;
          const ptrEnd = 8 + (cellCount + 1) * 2;
          if (cellCount > 0 && ptrEnd > USABLE_SIZE - (scratchPos + cellLen)) {
            flushScratchLeafPage(this.buffer, curBase, cellCount, scratchPos);
            levelNodes.push({ pageNum: curPageNum, maxRowid: lastRowidInPage });
            const next = this.allocateOffset();
            curPageNum = next.pageNum;
            curBase = next.pageOffset;
            cellCount = 0;
            scratchPos = 0;
          }
          LEAF_PTR_SCRATCH[cellCount++] = scratchPos;
          let pos = writeVarintInto(LEAF_PAGE_SCRATCH, scratchPos, len);
          pos = writeVarintInto(LEAF_PAGE_SCRATCH, pos, rowid);
          writePreparedRecordInto(LEAF_PAGE_SCRATCH, pos);
          scratchPos += cellLen;
          lastRowidInPage = rowid;
        } else {
          const overflowBuf = new Uint8Array(len);
          writePreparedRecordInto(overflowBuf, 0);
          const overflowCell = this.buildTableLeafCell(rowid, overflowBuf);
          const cellLen = overflowCell.cellBytes.byteLength;
          const ptrEnd = 8 + (cellCount + 1) * 2;
          if (cellCount > 0 && ptrEnd > USABLE_SIZE - (scratchPos + cellLen)) {
            flushScratchLeafPage(this.buffer, curBase, cellCount, scratchPos);
            levelNodes.push({ pageNum: curPageNum, maxRowid: lastRowidInPage });
            const next = this.allocateOffset();
            curPageNum = next.pageNum;
            curBase = next.pageOffset;
            cellCount = 0;
            scratchPos = 0;
          }
          LEAF_PTR_SCRATCH[cellCount++] = scratchPos;
          LEAF_PAGE_SCRATCH.set(overflowCell.cellBytes, scratchPos);
          scratchPos += cellLen;
          lastRowidInPage = rowid;
        }
      }
    }

    flushScratchLeafPage(this.buffer, curBase, cellCount, scratchPos);
    levelNodes.push({ pageNum: curPageNum, maxRowid: lastRowidInPage });

    return {
      rootPage: this.buildInteriorLevels(levelNodes),
      maxRowid: lastRowidInPage,
    };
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
        const ptrBase = headerOffset + 12;

        // Assemble interior page directly in INTERIOR_PAGE_SCRATCH with zero per-cell allocations
        let cellContentStart = USABLE_SIZE;
        let cellCount = 0;

        while (idx < levelNodes.length - 1) {
          const node = levelNodes[idx];
          const keyLen = varintByteLen(node.maxRowid);
          const cellLen = 4 + keyLen;
          if (cellCount > 0 && ptrBase + (cellCount + 1) * 2 > cellContentStart - cellLen) {
            break;
          }
          cellContentStart -= cellLen;
          const p = node.pageNum;
          INTERIOR_PAGE_SCRATCH[cellContentStart] = (p >>> 24) & 0xff;
          INTERIOR_PAGE_SCRATCH[cellContentStart + 1] = (p >>> 16) & 0xff;
          INTERIOR_PAGE_SCRATCH[cellContentStart + 2] = (p >>> 8) & 0xff;
          INTERIOR_PAGE_SCRATCH[cellContentStart + 3] = p & 0xff;
          writeVarintInto(INTERIOR_PAGE_SCRATCH, cellContentStart + 4, node.maxRowid);

          const ptrPos = ptrBase + cellCount * 2;
          INTERIOR_PAGE_SCRATCH[ptrPos] = (cellContentStart >>> 8) & 0xff;
          INTERIOR_PAGE_SCRATCH[ptrPos + 1] = cellContentStart & 0xff;
          cellCount++;
          idx++;
        }

        const rightMostNode = levelNodes[idx];
        idx++;

        const isFinalPage1 =
          fixedRootPageNum === 1 && idx >= levelNodes.length && nextLevel.length === 0;
        const target = isFinalPage1
          ? { pageNum: 1, pageOffset: 0 }
          : this.allocateOffset();

        const actualHeaderOffset = target.pageNum === 1 ? 100 : 0;
        const dst = this.buffer;
        const base = target.pageOffset;

        // Copy cell content area and cell pointer array into target page
        dst.set(
          INTERIOR_PAGE_SCRATCH.subarray(cellContentStart, USABLE_SIZE),
          base + cellContentStart
        );
        if (cellCount > 0) {
          dst.set(
            INTERIOR_PAGE_SCRATCH.subarray(ptrBase, ptrBase + cellCount * 2),
            base + actualHeaderOffset + 12
          );
        }

        const startVal = cellContentStart === 65536 ? 0 : cellContentStart;
        const rm = rightMostNode.pageNum;
        dst[base + actualHeaderOffset] = 0x05;
        dst[base + actualHeaderOffset + 1] = 0;
        dst[base + actualHeaderOffset + 2] = 0;
        dst[base + actualHeaderOffset + 3] = (cellCount >>> 8) & 0xff;
        dst[base + actualHeaderOffset + 4] = cellCount & 0xff;
        dst[base + actualHeaderOffset + 5] = (startVal >>> 8) & 0xff;
        dst[base + actualHeaderOffset + 6] = startVal & 0xff;
        dst[base + actualHeaderOffset + 7] = 0;
        dst[base + actualHeaderOffset + 8] = (rm >>> 24) & 0xff;
        dst[base + actualHeaderOffset + 9] = (rm >>> 16) & 0xff;
        dst[base + actualHeaderOffset + 10] = (rm >>> 8) & 0xff;
        dst[base + actualHeaderOffset + 11] = rm & 0xff;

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
  let estPages = 2; // Page 1 + safety margin
  const tableAliasIndices = new Int32Array(input.tables.length);
  for (let t = 0; t < input.tables.length; t++) {
    const tbl = input.tables[t];
    const aliasIdx = getRowidAliasIndex(tbl.columns);
    tableAliasIndices[t] = aliasIdx;
    const rc = tbl.rows.length;
    if (rc === 0) {
      estPages += 1;
      continue;
    }
    const sampleCount = rc < 16 ? rc : 16;
    const step = rc < 16 ? 1 : Math.floor(rc / 16);
    let sampleSum = 0;
    for (let s = 0; s < sampleCount; s++) {
      sampleSum += prepareEncodedRecord(tbl.rows[s * step], aliasIdx) + 6;
    }
    const avgCellBytes = sampleSum / sampleCount;
    const leafPages = Math.max(1, Math.ceil((rc * avgCellBytes * 1.12) / (USABLE_SIZE - 8)));
    estPages += leafPages + Math.ceil(leafPages / 350) + 1;
  }

  const allocator = new PageAllocator(Math.max(16, estPages + 6));
  const masterEntries: CellValue[][] = [];
  const sequenceRows: { name: string; seq: number }[] = [];

  // 1. Write each table's B-Tree (and any UNIQUE autoindexes) starting from page 2+
  for (let t = 0; t < input.tables.length; t++) {
    const table = input.tables[t];
    const rowidAliasIdx = tableAliasIndices[t];
    const rows = table.rows;
    const rowCount = rows.length;
    const colHints = buildColumnHints(table.columns, rowidAliasIdx);

    let rowids: Float64Array | null = null;
    let order: Int32Array | null = null;
    let streamed = allocator.buildTableBTreeStreaming(rows, colHints, rowidAliasIdx, null, null);

    if (streamed === null) {
      rowids = new Float64Array(rowCount);
      let nextAutoRowid = 1;
      let isStrictlyAscending = true;
      let prevRid = -Infinity;

      for (let i = 0; i < rowCount; i++) {
        let rowid: number;
        if (rowidAliasIdx >= 0) {
          const v = rows[i][rowidAliasIdx];
          if (typeof v === 'number' && ((v | 0) === v || Number.isInteger(v))) {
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

      if (!isStrictlyAscending && rowCount > 1) {
        order = new Int32Array(rowCount);
        for (let i = 0; i < rowCount; i++) order[i] = i;
        order.sort((a, b) => rowids![a] - rowids![b]);

        let prev = -Infinity;
        for (let i = 0; i < rowCount; i++) {
          const idx = order[i];
          if (rowids[idx] <= prev) {
            rowids[idx] = prev + 1;
          }
          prev = rowids[idx];
        }
      }

      streamed = allocator.buildTableBTreeStreaming(rows, colHints, rowidAliasIdx, rowids, order)!;
    }

    masterEntries.push(['table', table.name, table.name, streamed.rootPage, table.sql]);

    if (/\bAUTOINCREMENT\b/i.test(table.sql) && rowCount > 0) {
      sequenceRows.push({ name: table.name, seq: streamed.maxRowid });
    }

    // Build sqlite_autoindex_<table>_<n> for inline UNIQUE columns
    const uniqueColIndices = findUniqueColumnIndices(table.sql, table.columns);
    uniqueColIndices.forEach((colIdx, idxNum) => {
      const entries = new Array<{ key: CellValue; rowid: number }>(rowCount);
      for (let i = 0; i < rowCount; i++) {
        const srcIdx = order ? order[i] : i;
        const rid =
          rowids !== null
            ? rowids[srcIdx]
            : rowidAliasIdx >= 0
              ? (rows[srcIdx][rowidAliasIdx] as number)
              : srcIdx + 1;
        entries[i] = { key: rows[srcIdx][colIdx], rowid: rid };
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
