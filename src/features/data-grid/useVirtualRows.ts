import { useEffect, useState, type RefObject } from 'react';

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

export function useVirtualRows({
  scrollRef,
  totalCount,
  rowHeight,
  overscan = 8,
}: VirtualRowsOptions): VirtualRowsResult {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const hasRows = totalCount > 0;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const updateSize = () => {
      setViewportHeight(el.clientHeight || 600);
    };
    const handleScroll = () => {
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const clamped = Math.max(0, Math.min(el.scrollTop, maxScrollTop));
      setScrollTop(clamped);
    };

    updateSize();
    handleScroll();
    el.addEventListener('scroll', handleScroll, { passive: true });

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSize) : null;
    observer?.observe(el);

    return () => {
      el.removeEventListener('scroll', handleScroll);
      observer?.disconnect();
    };
  }, [scrollRef, hasRows]);

  if (totalCount === 0) {
    return { startIndex: 0, endIndex: 0, paddingTop: 0, paddingBottom: 0 };
  }

  const visibleCount = Math.ceil(viewportHeight / rowHeight);
  const maxStartIndex = Math.max(0, totalCount - visibleCount);
  const startIndex = Math.min(
    maxStartIndex,
    Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)
  );
  const endIndex = Math.min(totalCount, startIndex + visibleCount + overscan * 2);

  return {
    startIndex,
    endIndex,
    paddingTop: startIndex * rowHeight,
    paddingBottom: Math.max(0, (totalCount - endIndex) * rowHeight),
  };
}
