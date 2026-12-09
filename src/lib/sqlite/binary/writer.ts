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
import { lastVarintLen, readVarintFast } from './varint';

export interface SerializableTable {
  name: string;
  sql: string;
  columns: ColumnInfo[];
  rows: CellValue[][];
}

export interface CachedBTreeLayout {
  rootPage: number;
  minPage: number;
  maxPage: number;
  hasOverflow: boolean;
  interiorPages: number[];
}

export interface CachedTableLayout extends CachedBTreeLayout {
  autoIndexLayouts: { name: string; layout: CachedBTreeLayout }[];
}

export interface ReusableTableSource {
  name: string;
  sql: string;
  rootPage: number;
  layout?: CachedTableLayout;
  autoIndexEntries: { name: string; rootPage: number }[];
  autoIncSeq?: number;
}

export interface SerializableDatabaseInput {
  tables: SerializableTable[];
  reusableTables?: ReusableTableSource[];
  sourceBytes?: Uint8Array;
  views: MasterRow[];
  triggers: MasterRow[];
  userVersion?: number;
  applicationId?: number;
}

export interface SerializedDatabaseResult {
  bytes: Uint8Array;
  tableRootPages: Map<string, number>;
  autoIndexRootPages: Map<string, number>;
  tableLayouts: Map<string, CachedTableLayout>;
}

const PAGE_SIZE = 4096;
const USABLE_SIZE = PAGE_SIZE;
const TABLE_MAX_LOCAL = USABLE_SIZE - 35; // 4061
const INDEX_MAX_LOCAL = Math.floor(((USABLE_SIZE - 12) * 64) / 255) - 23; // 999
const MIN_LOCAL = Math.floor(((USABLE_SIZE - 12) * 32) / 255) - 23; // 489

// Reusable scratch buffers for forward-packed leaf page assembly (zero per-row/per-page allocs).
// 8192 bytes lets tryEncodeInlineCellDirect speculatively write the next cell at `scratchPos < 4096`
// without overflowing before checking page capacity.
const LEAF_PAGE_SCRATCH = new Uint8Array(8192);
const LEAF_PTR_SCRATCH = new Uint16Array(1024);
const INTERIOR_PAGE_SCRATCH = new Uint8Array(PAGE_SIZE);

function readUint32BE(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function writeUint32BE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

function computeLocalPayloadSize(payloadSize: number, maxLocal: number): number {
  const K = MIN_LOCAL + ((payloadSize - MIN_LOCAL) % (USABLE_SIZE - 4));
  return K <= maxLocal ? K : MIN_LOCAL;
}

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

function patchOverflowChainDelta(buf: Uint8Array, firstOldPage: number, delta: number): number {
  const firstNew = firstOldPage + delta;
  let curNew = firstNew;
  while (curNew !== 0) {
    const base = (curNew - 1) * PAGE_SIZE;
    const nextOld = readUint32BE(buf, base);
    if (nextOld === 0) break;
    const nextNew = nextOld + delta;
    writeUint32BE(buf, base, nextNew);
    curNew = nextNew;
  }
  return firstNew;
}

function patchBTreeOverflowPointersDelta(buf: Uint8Array, pageNum: number, delta: number): void {
  const base = (pageNum - 1) * PAGE_SIZE;
  const pageType = buf[base];
  const cellCount = (buf[base + 3] << 8) | buf[base + 4];

  if (pageType === 0x05) {
    const ptrStart = base + 12;
    for (let i = 0; i < cellCount; i++) {
      const cellRel = (buf[ptrStart + i * 2] << 8) | buf[ptrStart + i * 2 + 1];
      const childPage = readUint32BE(buf, base + cellRel);
      patchBTreeOverflowPointersDelta(buf, childPage, delta);
    }
    const rightMost = readUint32BE(buf, base + 8);
    patchBTreeOverflowPointersDelta(buf, rightMost, delta);
  } else if (pageType === 0x02) {
    const ptrStart = base + 12;
    for (let i = 0; i < cellCount; i++) {
      const cellRel = (buf[ptrStart + i * 2] << 8) | buf[ptrStart + i * 2 + 1];
      const cellPos = base + cellRel;
      const childPage = readUint32BE(buf, cellPos);
      const payloadSize = readVarintFast(buf, cellPos + 4);
      if (payloadSize > INDEX_MAX_LOCAL) {
        const localSize = computeLocalPayloadSize(payloadSize, INDEX_MAX_LOCAL);
        const ovOff = cellPos + 4 + lastVarintLen + localSize;
        const oldOv = readUint32BE(buf, ovOff);
        if (oldOv !== 0) {
          writeUint32BE(buf, ovOff, patchOverflowChainDelta(buf, oldOv, delta));
        }
      }
      patchBTreeOverflowPointersDelta(buf, childPage, delta);
    }
    const rightMost = readUint32BE(buf, base + 8);
    patchBTreeOverflowPointersDelta(buf, rightMost, delta);
  } else if (pageType === 0x0d) {
    const ptrStart = base + 8;
    for (let i = 0; i < cellCount; i++) {
      const cellRel = (buf[ptrStart + i * 2] << 8) | buf[ptrStart + i * 2 + 1];
      let pos = base + cellRel;
      const payloadSize = readVarintFast(buf, pos);
      pos += lastVarintLen;
      readVarintFast(buf, pos); // rowid
      pos += lastVarintLen;
      if (payloadSize > TABLE_MAX_LOCAL) {
        const localSize = computeLocalPayloadSize(payloadSize, TABLE_MAX_LOCAL);
        const ovOff = pos + localSize;
        const oldOv = readUint32BE(buf, ovOff);
        if (oldOv !== 0) {
          writeUint32BE(buf, ovOff, patchOverflowChainDelta(buf, oldOv, delta));
        }
      }
    }
  } else if (pageType === 0x0a) {
    const ptrStart = base + 8;
    for (let i = 0; i < cellCount; i++) {
      const cellRel = (buf[ptrStart + i * 2] << 8) | buf[ptrStart + i * 2 + 1];
      let pos = base + cellRel;
      const payloadSize = readVarintFast(buf, pos);
      pos += lastVarintLen;
      if (payloadSize > INDEX_MAX_LOCAL) {
        const localSize = computeLocalPayloadSize(payloadSize, INDEX_MAX_LOCAL);
        const ovOff = pos + localSize;
        const oldOv = readUint32BE(buf, ovOff);
        if (oldOv !== 0) {
          writeUint32BE(buf, ovOff, patchOverflowChainDelta(buf, oldOv, delta));
        }
      }
    }
  }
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
   * Copies a contiguous self-serialized B-Tree block in a single Uint8Array.set(),
   * patching only interior page pointers (and overflow pointers if hasOverflow is true).
   */
  copyContiguousBTree(srcBytes: Uint8Array, layout: CachedBTreeLayout): CachedBTreeLayout {
    const span = layout.maxPage - layout.minPage + 1;
    const newMinPage = this.pageCount + 1;
    const prevPageCount = this.pageCount;
    this.pageCount = prevPageCount + span;
    this.ensurePageCapacity(this.pageCount);

    const delta = newMinPage - layout.minPage;
    this.buffer.set(
      srcBytes.subarray((layout.minPage - 1) * PAGE_SIZE, layout.maxPage * PAGE_SIZE),
      (newMinPage - 1) * PAGE_SIZE
    );

    const buf = this.buffer;
    const newInteriorPages = new Array<number>(layout.interiorPages.length);
    for (let idx = 0; idx < layout.interiorPages.length; idx++) {
      const newIntPage = layout.interiorPages[idx] + delta;
      newInteriorPages[idx] = newIntPage;
      const base = (newIntPage - 1) * PAGE_SIZE;
      const rm = readUint32BE(buf, base + 8);
      writeUint32BE(buf, base + 8, rm + delta);
      const cellCount = (buf[base + 3] << 8) | buf[base + 4];
      const ptrStart = base + 12;
      for (let i = 0; i < cellCount; i++) {
        const cellRel = (buf[ptrStart + i * 2] << 8) | buf[ptrStart + i * 2 + 1];
        const left = readUint32BE(buf, base + cellRel);
        writeUint32BE(buf, base + cellRel, left + delta);
      }
    }

    const newRootPage = layout.rootPage + delta;
    if (layout.hasOverflow && delta !== 0) {
      patchBTreeOverflowPointersDelta(buf, newRootPage, delta);
    }

    return {
      rootPage: newRootPage,
      minPage: newMinPage,
      maxPage: newMinPage + span - 1,
      hasOverflow: layout.hasOverflow,
      interiorPages: newInteriorPages,
    };
  }

  /**
   * Copies an arbitrary (potentially non-contiguous) B-Tree (table or index) from `srcBytes`
   * starting at `srcRootPage`, remapping all interior child pointers and overflow chains.
   * Produces a contiguous layout so subsequent exports hit `copyContiguousBTree`.
   */
  copyGeneralBTree(
    srcBytes: Uint8Array,
    srcRootPage: number,
    pageMap: Int32Array
  ): CachedBTreeLayout {
    const minPage = this.pageCount + 1;
    const interiorPages: number[] = [];
    let hasOverflow = false;

    const copyOverflowChain = (oldFirstOverflow: number): number => {
      hasOverflow = true;
      let oldPage = oldFirstOverflow;
      let firstNew = 0;
      let prevNewBase = -1;

      while (oldPage !== 0) {
        const { pageNum: newPage, pageOffset: newBase } = this.allocateOffset();
        const oldBase = (oldPage - 1) * PAGE_SIZE;
        this.buffer.set(srcBytes.subarray(oldBase, oldBase + PAGE_SIZE), newBase);
        const nextOld = readUint32BE(srcBytes, oldBase);

        if (firstNew === 0) {
          firstNew = newPage;
        } else {
          writeUint32BE(this.buffer, prevNewBase, newPage);
        }
        prevNewBase = newBase;
        oldPage = nextOld;
      }

      if (prevNewBase >= 0) {
        writeUint32BE(this.buffer, prevNewBase, 0);
      }
      return firstNew;
    };

    const copyPage = (oldPageNum: number): number => {
      const existing = pageMap[oldPageNum];
      if (existing !== 0) return existing;

      const { pageNum: newPageNum, pageOffset: newBase } = this.allocateOffset();
      pageMap[oldPageNum] = newPageNum;
      const oldBase = (oldPageNum - 1) * PAGE_SIZE;
      this.buffer.set(srcBytes.subarray(oldBase, oldBase + PAGE_SIZE), newBase);

      const pageType = srcBytes[oldBase];
      const cellCount = (srcBytes[oldBase + 3] << 8) | srcBytes[oldBase + 4];

      if (pageType === 0x05) {
        interiorPages.push(newPageNum);
        const oldRm = readUint32BE(srcBytes, oldBase + 8);
        const newRm = copyPage(oldRm);
        writeUint32BE(this.buffer, newBase + 8, newRm);

        const ptrStart = oldBase + 12;
        for (let i = 0; i < cellCount; i++) {
          const cellRel = (srcBytes[ptrStart + i * 2] << 8) | srcBytes[ptrStart + i * 2 + 1];
          const oldLeft = readUint32BE(srcBytes, oldBase + cellRel);
          const newLeft = copyPage(oldLeft);
          writeUint32BE(this.buffer, newBase + cellRel, newLeft);
        }
      } else if (pageType === 0x02) {
        interiorPages.push(newPageNum);
        const oldRm = readUint32BE(srcBytes, oldBase + 8);
        const newRm = copyPage(oldRm);
        writeUint32BE(this.buffer, newBase + 8, newRm);

        const ptrStart = oldBase + 12;
        for (let i = 0; i < cellCount; i++) {
          const cellRel = (srcBytes[ptrStart + i * 2] << 8) | srcBytes[ptrStart + i * 2 + 1];
          const oldLeft = readUint32BE(srcBytes, oldBase + cellRel);
          const newLeft = copyPage(oldLeft);
          writeUint32BE(this.buffer, newBase + cellRel, newLeft);

          const payloadSize = readVarintFast(srcBytes, oldBase + cellRel + 4);
          if (payloadSize > INDEX_MAX_LOCAL) {
            const localSize = computeLocalPayloadSize(payloadSize, INDEX_MAX_LOCAL);
            const ovRelOff = cellRel + 4 + lastVarintLen + localSize;
            const oldOv = readUint32BE(srcBytes, oldBase + ovRelOff);
            if (oldOv !== 0) {
              const newOv = copyOverflowChain(oldOv);
              writeUint32BE(this.buffer, newBase + ovRelOff, newOv);
            }
          }
        }
      } else if (pageType === 0x0d) {
        const ptrStart = oldBase + 8;
        for (let i = 0; i < cellCount; i++) {
          const cellRel = (srcBytes[ptrStart + i * 2] << 8) | srcBytes[ptrStart + i * 2 + 1];
          let pos = oldBase + cellRel;
          const payloadSize = readVarintFast(srcBytes, pos);
          pos += lastVarintLen;
          readVarintFast(srcBytes, pos); // rowid
          pos += lastVarintLen;
          if (payloadSize > TABLE_MAX_LOCAL) {
            const localSize = computeLocalPayloadSize(payloadSize, TABLE_MAX_LOCAL);
            const ovRelOff = pos - oldBase + localSize;
            const oldOv = readUint32BE(srcBytes, oldBase + ovRelOff);
            if (oldOv !== 0) {
              const newOv = copyOverflowChain(oldOv);
              writeUint32BE(this.buffer, newBase + ovRelOff, newOv);
            }
          }
        }
      } else if (pageType === 0x0a) {
        const ptrStart = oldBase + 8;
        for (let i = 0; i < cellCount; i++) {
          const cellRel = (srcBytes[ptrStart + i * 2] << 8) | srcBytes[ptrStart + i * 2 + 1];
          let pos = oldBase + cellRel;
          const payloadSize = readVarintFast(srcBytes, pos);
          pos += lastVarintLen;
          if (payloadSize > INDEX_MAX_LOCAL) {
            const localSize = computeLocalPayloadSize(payloadSize, INDEX_MAX_LOCAL);
            const ovRelOff = pos - oldBase + localSize;
            const oldOv = readUint32BE(srcBytes, oldBase + ovRelOff);
            if (oldOv !== 0) {
              const newOv = copyOverflowChain(oldOv);
              writeUint32BE(this.buffer, newBase + ovRelOff, newOv);
            }
          }
        }
      }

      return newPageNum;
    };

    const rootPage = copyPage(srcRootPage);
    return {
      rootPage,
      minPage,
      maxPage: this.pageCount,
      hasOverflow,
      interiorPages,
    };
  }

  /**
   * Builds a Table Leaf cell (with overflow pages allocated if payload > U - 35).
   */
  buildTableLeafCell(rowid: number, payload: Uint8Array): EncodedCell {
    const pLen = varintByteLen(payload.byteLength);
    const rLen = varintByteLen(rowid);

    if (payload.byteLength <= TABLE_MAX_LOCAL) {
      const cellBytes = new Uint8Array(pLen + rLen + payload.byteLength);
      let pos = writeVarintInto(cellBytes, 0, payload.byteLength);
      pos = writeVarintInto(cellBytes, pos, rowid);
      cellBytes.set(payload, pos);
      return { rowid, cellBytes };
    }

    const localSize = computeLocalPayloadSize(payload.byteLength, TABLE_MAX_LOCAL);
    const firstOverflowPage = this.allocateOverflowChain(payload.subarray(localSize));

    const cellBytes = new Uint8Array(pLen + rLen + localSize + 4);
    let pos = writeVarintInto(cellBytes, 0, payload.byteLength);
    pos = writeVarintInto(cellBytes, pos, rowid);
    cellBytes.set(payload.subarray(0, localSize), pos);
    pos += localSize;
    writeUint32BE(cellBytes, pos, firstOverflowPage);

    return { rowid, cellBytes };
  }

  private allocateOverflowChain(remaining: Uint8Array): number {
    const overflowChunkCapacity = USABLE_SIZE - 4;
    const overflowPageNums: number[] = [];

    for (let off = 0; off < remaining.byteLength; off += overflowChunkCapacity) {
      const { pageNum, pageOffset } = this.allocateOffset();
      const chunk = remaining.subarray(
        off,
        Math.min(off + overflowChunkCapacity, remaining.byteLength)
      );
      this.buffer.set(chunk, pageOffset + 4);
      overflowPageNums.push(pageNum);
    }

    const buf = this.buffer;
    for (let i = 0; i < overflowPageNums.length; i++) {
      const nextNum = i + 1 < overflowPageNums.length ? overflowPageNums[i + 1] : 0;
      writeUint32BE(buf, (overflowPageNums[i] - 1) * PAGE_SIZE, nextNum);
    }

    return overflowPageNums[0];
  }

  /**
   * Builds an Index cell (with overflow pages allocated if payload > INDEX_MAX_LOCAL).
   */
  buildIndexCell(payload: Uint8Array): { cellBytes: Uint8Array; hasOverflow: boolean } {
    const pLen = varintByteLen(payload.byteLength);
    if (payload.byteLength <= INDEX_MAX_LOCAL) {
      const cellBytes = new Uint8Array(pLen + payload.byteLength);
      const pos = writeVarintInto(cellBytes, 0, payload.byteLength);
      cellBytes.set(payload, pos);
      return { cellBytes, hasOverflow: false };
    }

    const localSize = computeLocalPayloadSize(payload.byteLength, INDEX_MAX_LOCAL);
    const firstOverflowPage = this.allocateOverflowChain(payload.subarray(localSize));

    const cellBytes = new Uint8Array(pLen + localSize + 4);
    let pos = writeVarintInto(cellBytes, 0, payload.byteLength);
    cellBytes.set(payload.subarray(0, localSize), pos);
    pos += localSize;
    writeUint32BE(cellBytes, pos, firstOverflowPage);
    return { cellBytes, hasOverflow: true };
  }

  /**
   * Builds a single- or multi-page Index B-Tree (0x0a leaf + 0x02 interior pages).
   */
  buildIndexBTree(
    cells: Uint8Array[],
    minPage: number,
    hasOverflow: boolean
  ): CachedBTreeLayout {
    const maxLeafPayload = USABLE_SIZE - 8;
    let totalLeafBytes = 0;
    for (let i = 0; i < cells.length; i++) totalLeafBytes += cells[i].byteLength + 2;

    if (totalLeafBytes <= maxLeafPayload) {
      const alloc = this.allocate();
      writeIndexLeafPage(alloc.page, cells);
      return {
        rootPage: alloc.pageNum,
        minPage,
        maxPage: this.pageCount,
        hasOverflow,
        interiorPages: [],
      };
    }

    const childPages: number[] = [];
    let separators: Uint8Array[] = [];
    let currentCells: Uint8Array[] = [];
    let currentUsed = 0;

    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      const needed = c.byteLength + 2;
      if (currentCells.length > 0 && currentUsed + needed > maxLeafPayload) {
        if (i === cells.length - 1 && currentCells.length > 1) {
          const promoted = currentCells.pop()!;
          const alloc = this.allocate();
          writeIndexLeafPage(alloc.page, currentCells);
          childPages.push(alloc.pageNum);
          separators.push(promoted);
          currentCells = [c];
          currentUsed = needed;
        } else {
          const alloc = this.allocate();
          writeIndexLeafPage(alloc.page, currentCells);
          childPages.push(alloc.pageNum);
          separators.push(c);
          currentCells = [];
          currentUsed = 0;
        }
      } else {
        currentCells.push(c);
        currentUsed += needed;
      }
    }

    const lastLeaf = this.allocate();
    writeIndexLeafPage(lastLeaf.page, currentCells);
    childPages.push(lastLeaf.pageNum);

    const interiorPages: number[] = [];
    let levelChildren = childPages;
    const maxInteriorPayload = USABLE_SIZE - 12;

    while (levelChildren.length > 1) {
      const nextChildren: number[] = [];
      const nextSeparators: Uint8Array[] = [];
      let curCells: Uint8Array[] = [];
      let curUsed = 0;

      for (let i = 0; i < separators.length; i++) {
        const sep = separators[i];
        const intCell = new Uint8Array(4 + sep.byteLength);
        writeUint32BE(intCell, 0, levelChildren[i]);
        intCell.set(sep, 4);
        const needed = intCell.byteLength + 2;

        if (curCells.length > 0 && curUsed + needed > maxInteriorPayload) {
          const alloc = this.allocate();
          writeIndexInteriorPage(alloc.page, curCells, levelChildren[i]);
          interiorPages.push(alloc.pageNum);
          nextChildren.push(alloc.pageNum);
          nextSeparators.push(sep);
          curCells = [];
          curUsed = 0;
        } else {
          curCells.push(intCell);
          curUsed += needed;
        }
      }

      const lastInt = this.allocate();
      writeIndexInteriorPage(lastInt.page, curCells, levelChildren[levelChildren.length - 1]);
      interiorPages.push(lastInt.pageNum);
      nextChildren.push(lastInt.pageNum);

      levelChildren = nextChildren;
      separators = nextSeparators;
    }

    return {
      rootPage: levelChildren[0],
      minPage,
      maxPage: this.pageCount,
      hasOverflow,
      interiorPages,
    };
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
  ): { layout: CachedBTreeLayout; maxRowid: number } | null {
    const count = rows.length;
    const minPage = this.pageCount + 1;
    if (count === 0) {
      const alloc = this.allocate();
      finalizeLeafPageHeader(alloc.page, 0, USABLE_SIZE, 0);
      return {
        layout: {
          rootPage: alloc.pageNum,
          minPage: alloc.pageNum,
          maxPage: alloc.pageNum,
          hasOverflow: false,
          interiorPages: [],
        },
        maxRowid: 0,
      };
    }

    const savedPageCount = this.pageCount;
    const levelNodes: { pageNum: number; maxRowid: number }[] = [];

    let { pageNum: curPageNum, pageOffset: curBase } = this.allocateOffset();
    let cellCount = 0;
    let scratchPos = 0;
    let lastRowidInPage = 0;
    let prevRowid = -Infinity;
    let hasOverflow = false;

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
        TABLE_MAX_LOCAL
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
        if (len <= TABLE_MAX_LOCAL) {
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
          hasOverflow = true;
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

    const interiorPages: number[] = [];
    const rootPage = this.buildInteriorLevels(levelNodes, undefined, interiorPages);

    return {
      layout: {
        rootPage,
        minPage,
        maxPage: this.pageCount,
        hasOverflow,
        interiorPages,
      },
      maxRowid: lastRowidInPage,
    };
  }

  private buildInteriorLevels(
    initialNodes: { pageNum: number; maxRowid: number }[],
    fixedRootPageNum?: number,
    outInteriorPages?: number[]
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
          writeUint32BE(INTERIOR_PAGE_SCRATCH, cellContentStart, node.pageNum);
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

        if (outInteriorPages) outInteriorPages.push(target.pageNum);

        const actualHeaderOffset = target.pageNum === 1 ? 100 : 0;
        const dst = this.buffer;
        const base = target.pageOffset;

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
        dst[base + actualHeaderOffset] = 0x05;
        dst[base + actualHeaderOffset + 1] = 0;
        dst[base + actualHeaderOffset + 2] = 0;
        dst[base + actualHeaderOffset + 3] = (cellCount >>> 8) & 0xff;
        dst[base + actualHeaderOffset + 4] = cellCount & 0xff;
        dst[base + actualHeaderOffset + 5] = (startVal >>> 8) & 0xff;
        dst[base + actualHeaderOffset + 6] = startVal & 0xff;
        dst[base + actualHeaderOffset + 7] = 0;
        writeUint32BE(dst, base + actualHeaderOffset + 8, rightMostNode.pageNum);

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
  let cellContentStart = USABLE_SIZE;
  const ptrBase = 8;

  for (let i = 0; i < cellBytesList.length; i++) {
    const cellBytes = cellBytesList[i];
    cellContentStart -= cellBytes.byteLength;
    page.set(cellBytes, cellContentStart);
    page[ptrBase + i * 2] = (cellContentStart >>> 8) & 0xff;
    page[ptrBase + i * 2 + 1] = cellContentStart & 0xff;
  }

  page[0] = 0x0a;
  page[1] = 0;
  page[2] = 0;
  page[3] = (cellBytesList.length >>> 8) & 0xff;
  page[4] = cellBytesList.length & 0xff;
  const startVal = cellContentStart === 65536 ? 0 : cellContentStart;
  page[5] = (startVal >>> 8) & 0xff;
  page[6] = startVal & 0xff;
  page[7] = 0;
}

function writeIndexInteriorPage(
  page: Uint8Array,
  cellBytesList: Uint8Array[],
  rightMostChild: number
): void {
  let cellContentStart = USABLE_SIZE;
  const ptrBase = 12;

  for (let i = 0; i < cellBytesList.length; i++) {
    const cellBytes = cellBytesList[i];
    cellContentStart -= cellBytes.byteLength;
    page.set(cellBytes, cellContentStart);
    page[ptrBase + i * 2] = (cellContentStart >>> 8) & 0xff;
    page[ptrBase + i * 2 + 1] = cellContentStart & 0xff;
  }

  page[0] = 0x02;
  page[1] = 0;
  page[2] = 0;
  page[3] = (cellBytesList.length >>> 8) & 0xff;
  page[4] = cellBytesList.length & 0xff;
  const startVal = cellContentStart === 65536 ? 0 : cellContentStart;
  page[5] = (startVal >>> 8) & 0xff;
  page[6] = startVal & 0xff;
  page[7] = 0;
  writeUint32BE(page, 8, rightMostChild);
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
 * Serializes tables (both dirty/rebuilt and unmodified/reused), views, and triggers
 * into a spec-compliant SQLite 3 binary file, returning updated rootpages and layouts.
 */
export function serializeSqliteDatabaseWithMetadata(
  input: SerializableDatabaseInput
): SerializedDatabaseResult {
  const reusableTables = input.reusableTables ?? [];
  const sourceBytes = input.sourceBytes;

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

  let needsGeneralPageMap = false;
  for (let r = 0; r < reusableTables.length; r++) {
    const rt = reusableTables[r];
    if (rt.layout) {
      estPages += rt.layout.maxPage - rt.layout.minPage + 1;
      for (let ai = 0; ai < rt.layout.autoIndexLayouts.length; ai++) {
        const al = rt.layout.autoIndexLayouts[ai].layout;
        estPages += al.maxPage - al.minPage + 1;
      }
    } else {
      needsGeneralPageMap = true;
    }
  }
  if (needsGeneralPageMap && sourceBytes) {
    estPages += Math.ceil(sourceBytes.byteLength / PAGE_SIZE);
  }

  const allocator = new PageAllocator(Math.max(16, estPages + 6));
  const masterEntries: CellValue[][] = [];
  const sequenceRows: { name: string; seq: number }[] = [];
  const tableRootPages = new Map<string, number>();
  const autoIndexRootPages = new Map<string, number>();
  const tableLayouts = new Map<string, CachedTableLayout>();

  // 1a. Copy unmodified tables directly from sourceBytes (4 KB B-Tree page reuse)
  if (reusableTables.length > 0 && sourceBytes) {
    const srcPageCount = Math.floor(sourceBytes.byteLength / PAGE_SIZE);
    const generalPageMap = needsGeneralPageMap ? new Int32Array(srcPageCount + 1) : null;

    for (let r = 0; r < reusableTables.length; r++) {
      const rt = reusableTables[r];
      const key = rt.name.toLowerCase();
      let newTableLayout: CachedBTreeLayout;

      if (rt.layout) {
        newTableLayout = allocator.copyContiguousBTree(sourceBytes, rt.layout);
      } else {
        newTableLayout = allocator.copyGeneralBTree(sourceBytes, rt.rootPage, generalPageMap!);
      }

      masterEntries.push(['table', rt.name, rt.name, newTableLayout.rootPage, rt.sql]);
      tableRootPages.set(key, newTableLayout.rootPage);

      if (rt.autoIncSeq !== undefined && rt.autoIncSeq > 0) {
        sequenceRows.push({ name: rt.name, seq: rt.autoIncSeq });
      }

      const newAutoIndexLayouts: { name: string; layout: CachedBTreeLayout }[] = [];
      if (rt.layout && rt.layout.autoIndexLayouts.length === rt.autoIndexEntries.length) {
        for (let ai = 0; ai < rt.layout.autoIndexLayouts.length; ai++) {
          const entry = rt.layout.autoIndexLayouts[ai];
          const copiedIdx = allocator.copyContiguousBTree(sourceBytes, entry.layout);
          masterEntries.push(['index', entry.name, rt.name, copiedIdx.rootPage, null]);
          autoIndexRootPages.set(entry.name.toLowerCase(), copiedIdx.rootPage);
          newAutoIndexLayouts.push({ name: entry.name, layout: copiedIdx });
        }
      } else {
        for (let ai = 0; ai < rt.autoIndexEntries.length; ai++) {
          const entry = rt.autoIndexEntries[ai];
          const copiedIdx = allocator.copyGeneralBTree(
            sourceBytes,
            entry.rootPage,
            generalPageMap ?? new Int32Array(srcPageCount + 1)
          );
          masterEntries.push(['index', entry.name, rt.name, copiedIdx.rootPage, null]);
          autoIndexRootPages.set(entry.name.toLowerCase(), copiedIdx.rootPage);
          newAutoIndexLayouts.push({ name: entry.name, layout: copiedIdx });
        }
      }

      tableLayouts.set(key, {
        ...newTableLayout,
        autoIndexLayouts: newAutoIndexLayouts,
      });
    }
  }

  // 1b. Build dirty / newly created tables (and any UNIQUE autoindexes) starting from page 2+
  for (let t = 0; t < input.tables.length; t++) {
    const table = input.tables[t];
    const key = table.name.toLowerCase();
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

    masterEntries.push(['table', table.name, table.name, streamed.layout.rootPage, table.sql]);
    tableRootPages.set(key, streamed.layout.rootPage);

    if (/\bAUTOINCREMENT\b/i.test(table.sql) && rowCount > 0) {
      sequenceRows.push({ name: table.name, seq: streamed.maxRowid });
    }

    // Build sqlite_autoindex_<table>_<n> for inline UNIQUE columns
    const uniqueColIndices = findUniqueColumnIndices(table.sql, table.columns);
    const autoIndexLayouts: { name: string; layout: CachedBTreeLayout }[] = [];

    uniqueColIndices.forEach((colIdx, idxNum) => {
      const idxMinPage = allocator.pageCount + 1;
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

      let idxHasOverflow = false;
      const indexCells = new Array<Uint8Array>(rowCount);
      for (let i = 0; i < rowCount; i++) {
        const rec = encodeRecord([entries[i].key, entries[i].rowid]);
        const built = allocator.buildIndexCell(rec);
        if (built.hasOverflow) idxHasOverflow = true;
        indexCells[i] = built.cellBytes;
      }

      const idxLayout = allocator.buildIndexBTree(indexCells, idxMinPage, idxHasOverflow);
      const idxName = `sqlite_autoindex_${table.name}_${idxNum + 1}`;
      masterEntries.push(['index', idxName, table.name, idxLayout.rootPage, null]);
      autoIndexRootPages.set(idxName.toLowerCase(), idxLayout.rootPage);
      autoIndexLayouts.push({ name: idxName, layout: idxLayout });
    });

    tableLayouts.set(key, {
      ...streamed.layout,
      autoIndexLayouts,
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
  headerView.setUint32(60, (input.userVersion ?? 0) >>> 0, false);
  headerView.setUint32(64, 0, false);
  headerView.setUint32(68, (input.applicationId ?? 0) >>> 0, false);
  headerView.setUint32(92, 1, false);
  headerView.setUint32(96, 3045000, false);

  // 6. Return exact-length view over the single contiguous page buffer (zero final copy!)
  return {
    bytes: allocator.buffer.subarray(0, allocator.pageCount * PAGE_SIZE),
    tableRootPages,
    autoIndexRootPages,
    tableLayouts,
  };
}

/**
 * Serializes tables, views, and triggers into a spec-compliant SQLite 3 binary file.
 */
export function serializeSqliteDatabase(input: SerializableDatabaseInput): Uint8Array {
  return serializeSqliteDatabaseWithMetadata(input).bytes;
}
