import { useRef, useState } from 'react';
import type React from 'react';

interface SwipeToDismissResult {
  dragX: number;
  dragStyle: React.CSSProperties;
  handlers: {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: () => void;
  };
}

/**
 * Horizontal pointer-drag swipe-to-dismiss gesture for toast/notification cards.
 */
export function useSwipeToDismiss(
  onDismiss: () => void,
  thresholdPx = 75
): SwipeToDismissResult {
  const dragStartXRef = useRef<number | null>(null);
  const dragXRef = useRef<number>(0);
  const [dragX, setDragX] = useState<number>(0);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== undefined && e.button !== 0) return;
    // SAFETY: Pointer event target in DOM tree is an HTMLElement.
    if ((e.target as HTMLElement).closest('button, a')) return;

    dragStartXRef.current = e.clientX;
    dragXRef.current = 0;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Degrade gracefully when setPointerCapture is unsupported.
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartXRef.current === null) return;
    const diff = e.clientX - dragStartXRef.current;
    dragXRef.current = diff;
    setDragX(diff);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartXRef.current === null) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Degrade gracefully when pointer capture release fails.
    }

    const finalDrag = dragXRef.current;
    if (Math.abs(finalDrag) > thresholdPx) {
      onDismiss();
    } else {
      setDragX(0);
    }
    dragStartXRef.current = null;
    dragXRef.current = 0;
  };

  const onPointerCancel = () => {
    setDragX(0);
    dragStartXRef.current = null;
    dragXRef.current = 0;
  };

  const dragStyle: React.CSSProperties = {
    transform: dragX !== 0 ? `translateX(${dragX}px)` : undefined,
    opacity: dragX !== 0 ? Math.max(0, 1 - Math.abs(dragX) / 200) : undefined,
    transition: dragX !== 0 ? 'none' : undefined,
    animation: dragX !== 0 ? 'none' : undefined,
  };

  return {
    dragX,
    dragStyle,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
    },
  };
}
