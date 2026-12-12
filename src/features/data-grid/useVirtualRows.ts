import { useEffect, useState, type RefObject } from 'react';

const VIRTUALIZE_THRESHOLD = 300;

interface VirtualRowsOptions {
  scrollRef: RefObject<HTMLDivElement | null>;
  totalCount: number;
  rowHeight: number;
  overscan?: number;
}

interface VirtualRowsResult {
  startIndex: number;
  endIndex: number;
  paddingTop: number;
  paddingBottom: number;
}

function computeRange(
  scrollTop: number,
  viewportHeight: number,
  totalCount: number,
  rowHeight: number,
  overscan: number
): { startIndex: number; endIndex: number } {
  const visibleCount = Math.ceil(viewportHeight / rowHeight);
  const maxStartIndex = Math.max(0, totalCount - visibleCount);
  const startIndex = Math.min(
    maxStartIndex,
    Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)
  );
  const endIndex = Math.min(totalCount, startIndex + visibleCount + overscan * 2);
  return { startIndex, endIndex };
}

export function useVirtualRows({
  scrollRef,
  totalCount,
  rowHeight,
  overscan = 30,
}: VirtualRowsOptions): VirtualRowsResult {
  const shouldVirtualize = totalCount > VIRTUALIZE_THRESHOLD;
  const [range, setRange] = useState<{ startIndex: number; endIndex: number }>(() =>
    shouldVirtualize
      ? computeRange(0, 800, totalCount, rowHeight, overscan)
      : { startIndex: 0, endIndex: totalCount }
  );

  useEffect(() => {
    if (!shouldVirtualize) return;
    const el = scrollRef.current;
    if (!el) return;

    const updateRange = () => {
      const viewportHeight = el.clientHeight || 800;
      const maxScrollTop = Math.max(0, el.scrollHeight - viewportHeight);
      const clampedScrollTop = Math.max(0, Math.min(el.scrollTop, maxScrollTop));
      const next = computeRange(clampedScrollTop, viewportHeight, totalCount, rowHeight, overscan);
      setRange((prev) =>
        prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
      );
    };

    updateRange();
    el.addEventListener('scroll', updateRange, { passive: true });

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateRange) : null;
    observer?.observe(el);

    return () => {
      el.removeEventListener('scroll', updateRange);
      observer?.disconnect();
    };
  }, [scrollRef, shouldVirtualize, totalCount, rowHeight, overscan]);

  if (totalCount === 0) {
    return { startIndex: 0, endIndex: 0, paddingTop: 0, paddingBottom: 0 };
  }

  if (!shouldVirtualize) {
    return {
      startIndex: 0,
      endIndex: totalCount,
      paddingTop: 0,
      paddingBottom: 0,
    };
  }

  const startIndex = Math.min(range.startIndex, totalCount);
  const endIndex = Math.min(range.endIndex, totalCount);

  return {
    startIndex,
    endIndex,
    paddingTop: startIndex * rowHeight,
    paddingBottom: Math.max(0, (totalCount - endIndex) * rowHeight),
  };
}
