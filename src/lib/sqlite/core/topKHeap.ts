import type { CellValue } from './types';
import { compareCellForSort } from './values';

/**
 * Bounded Top-K selection over row indices using a size-K max-heap (O(N log K)).
 * Returns the sorted [offset, offset + limit) slice of row indices with stable tie-breaking.
 */
export function selectTopKRowIndices(
  rows: CellValue[][],
  sourceIndices: number[] | null,
  colIdx: number,
  desc: boolean,
  offset: number,
  limit: number,
): number[] {
  const total = sourceIndices ? sourceIndices.length : rows.length;
  const k = Math.min(total, offset + limit);
  if (k <= 0 || offset >= total) return [];

  const heap = new Int32Array(k);
  const cmpIdx = (ia: number, ib: number): number => {
    const c = compareCellForSort(rows[ia][colIdx], rows[ib][colIdx], desc);
    return c !== 0 ? c : ia - ib;
  };

  for (let i = 0; i < k; i++) {
    heap[i] = sourceIndices ? sourceIndices[i] : i;
  }

  const siftDown = (start: number) => {
    let pos = start;
    while (true) {
      const left = (pos << 1) + 1;
      if (left >= k) break;
      const right = left + 1;
      let largest = pos;
      if (cmpIdx(heap[left], heap[largest]) > 0) largest = left;
      if (right < k && cmpIdx(heap[right], heap[largest]) > 0) largest = right;
      if (largest === pos) break;
      const tmp = heap[pos];
      heap[pos] = heap[largest];
      heap[largest] = tmp;
      pos = largest;
    }
  };

  for (let i = (k >>> 1) - 1; i >= 0; i--) {
    siftDown(i);
  }

  let rootIdx = heap[0];
  let rootVal = rows[rootIdx][colIdx];

  for (let i = k; i < total; i++) {
    const candIdx = sourceIndices ? sourceIndices[i] : i;
    const candVal = rows[candIdx][colIdx];
    const c = compareCellForSort(candVal, rootVal, desc);
    if (c < 0 || (c === 0 && candIdx < rootIdx)) {
      heap[0] = candIdx;
      siftDown(0);
      rootIdx = heap[0];
      rootVal = rows[rootIdx][colIdx];
    }
  }

  const winners = Array.from(heap);
  winners.sort(cmpIdx);
  return winners.slice(offset, offset + limit);
}

/**
 * Zero-allocation streaming bounded Top-K max-heap storing (sortValue, rowid, rowIndex)
 * in parallel arrays. Used by direct B-Tree and streaming-join Top-K page sorts.
 */
export class TopKRowidHeap {
  readonly vals: CellValue[];
  readonly rowids: Float64Array;
  readonly rowIndices: Int32Array;
  size = 0;
  private readonly capacity: number;
  private readonly desc: boolean;

  constructor(capacity: number, desc: boolean) {
    this.capacity = Math.max(0, capacity);
    this.desc = desc;
    const alloc = Math.max(1, this.capacity);
    this.vals = new Array<CellValue>(alloc);
    this.rowids = new Float64Array(alloc);
    this.rowIndices = new Int32Array(alloc);
  }

  private isWorse(
    va: CellValue,
    ia: number,
    vb: CellValue,
    ib: number,
  ): boolean {
    if (va !== vb) {
      return compareCellForSort(va, vb, this.desc) > 0;
    }
    return ia > ib;
  }

  private siftUp(idx: number): void {
    const val = this.vals[idx];
    const rid = this.rowids[idx];
    const rIdx = this.rowIndices[idx];
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.isWorse(val, rIdx, this.vals[parent], this.rowIndices[parent])) {
        this.vals[idx] = this.vals[parent];
        this.rowids[idx] = this.rowids[parent];
        this.rowIndices[idx] = this.rowIndices[parent];
        idx = parent;
      } else {
        break;
      }
    }
    this.vals[idx] = val;
    this.rowids[idx] = rid;
    this.rowIndices[idx] = rIdx;
  }

  private siftDown(idx: number): void {
    const val = this.vals[idx];
    const rid = this.rowids[idx];
    const rIdx = this.rowIndices[idx];
    const half = this.size >> 1;
    while (idx < half) {
      let child = (idx << 1) + 1;
      const right = child + 1;
      if (
        right < this.size &&
        this.isWorse(
          this.vals[right],
          this.rowIndices[right],
          this.vals[child],
          this.rowIndices[child],
        )
      ) {
        child = right;
      }
      if (this.isWorse(this.vals[child], this.rowIndices[child], val, rIdx)) {
        this.vals[idx] = this.vals[child];
        this.rowids[idx] = this.rowids[child];
        this.rowIndices[idx] = this.rowIndices[child];
        idx = child;
      } else {
        break;
      }
    }
    this.vals[idx] = val;
    this.rowids[idx] = rid;
    this.rowIndices[idx] = rIdx;
  }

  push(val: CellValue, rowid: number, rowIndex: number): void {
    if (this.capacity <= 0) return;
    if (this.size < this.capacity) {
      this.vals[this.size] = val;
      this.rowids[this.size] = rowid;
      this.rowIndices[this.size] = rowIndex;
      this.siftUp(this.size++);
    } else if (this.isWorse(this.vals[0], this.rowIndices[0], val, rowIndex)) {
      this.vals[0] = val;
      this.rowids[0] = rowid;
      this.rowIndices[0] = rowIndex;
      this.siftDown(0);
    }
  }

  /**
   * Returns heap slot indices sorted in final ascending/descending output order.
   */
  sortedSlots(): number[] {
    const order = new Array<number>(this.size);
    for (let i = 0; i < this.size; i++) order[i] = i;
    order.sort((a, b) => {
      const c = compareCellForSort(this.vals[a], this.vals[b], this.desc);
      return c !== 0 ? c : this.rowIndices[a] - this.rowIndices[b];
    });
    return order;
  }
}
