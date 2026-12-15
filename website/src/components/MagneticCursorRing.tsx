/**
 * Magnetic cursor ring overlay with smoothed target interpolation.
 */

import React, { useEffect, useState, useRef } from 'react';
import clsx from 'clsx';
import styles from './MagneticCursorRing.module.css';

export default function MagneticCursorRing(): React.JSX.Element | null {
  const [enabled, setEnabled] = useState(false);
  const [isVisible, setIsVisible] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [isMobile, setIsMobile] = useState(false);

  const ringRef = useRef<HTMLDivElement>(null);
  const dotRef = useRef<HTMLDivElement>(null);

  // Position tracking ref persistent across effect tear-downs and visibility toggles
  const posRef = useRef({
    mouseX: -100,
    mouseY: -100,
    ringX: -100,
    ringY: -100,
    dotX: -100,
    dotY: -100,
    targetScale: 1,
    currentScale: 1,
    isInitialized: false,
  });

  const isVisibleRef = useRef(false);
  const activeElementRef = useRef<HTMLElement | null>(null);

  // Syncs viewport state across resize events to toggle cursor overlay on breakpoint boundaries
  useEffect(() => {
    if (globalThis.window === undefined) return;

    const mql = window.matchMedia('(max-width: 575px)');
    const handleMediaChange = () => {
      setIsMobile(mql.matches);
    };
    handleMediaChange();

    if (mql.addEventListener) {
      mql.addEventListener('change', handleMediaChange);
    } else {
      mql.addListener(handleMediaChange);
    }
    window.addEventListener('resize', handleMediaChange, { passive: true });

    return () => {
      if (mql.removeEventListener) {
        mql.removeEventListener('change', handleMediaChange);
      } else {
        mql.removeListener(handleMediaChange);
      }
      window.removeEventListener('resize', handleMediaChange);
    };
  }, []);

  /**
   * Reads initial cursor preference from local storage and subscribes to toggle custom events.
   */
  useEffect(() => {
    if (globalThis.window === undefined) return;

    try {
      const stored = localStorage.getItem('nothing_archive_cursor');
      setEnabled(stored === 'enabled');
    } catch (e) {
      console.warn('Failed to read cursor preference:', e);
      setEnabled(false);
    }

    const handleToggle = (e: Event) => {
      // SAFETY: Event dispatched by custom toggle event carrying boolean detail payload.
      const evt = e as CustomEvent<boolean>;
      if (evt.detail === true || evt.detail === false) {
        setEnabled(evt.detail);
      } else {
        const stored = localStorage.getItem('nothing_archive_cursor');
        setEnabled(stored === 'enabled');
      }
    };

    window.addEventListener('nothing_archive_cursor_toggle', handleToggle);
    return () => {
      window.removeEventListener('nothing_archive_cursor_toggle', handleToggle);
    };
  }, []);

  /**
   * Toggles global pointer hiding rules when the custom cursor is active on hover-capable pointer devices.
   */
  useEffect(() => {
    if (globalThis.document === undefined) return;

    const isTouchOnly = globalThis.window !== undefined && window.matchMedia('(pointer: coarse) and (hover: none)').matches;
    const isReducedMotion = globalThis.window !== undefined && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const isActive = enabled && !isMobile && !isTouchOnly && !isReducedMotion;

    if (isActive) {
      document.documentElement.classList.add('nothing-custom-cursor-active');
      document.body?.classList.add('nothing-custom-cursor-active');
    } else {
      document.documentElement.classList.remove('nothing-custom-cursor-active');
      document.body?.classList.remove('nothing-custom-cursor-active');
    }

    return () => {
      document.documentElement.classList.remove('nothing-custom-cursor-active');
      document.body?.classList.remove('nothing-custom-cursor-active');
    };
  }, [enabled, isMobile]);

  /**
   * Manages pointer listeners and requestAnimationFrame spring physics loop.
   */
  useEffect(() => {
    if (globalThis.window === undefined || !enabled || isMobile) return;

    const isTouchOnly = window.matchMedia('(pointer: coarse) and (hover: none)').matches;
    const isReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (isTouchOnly || isReducedMotion) return;

    let animFrameId: number | null = null;

    const scheduleRender = () => {
      if (animFrameId === null) {
        animFrameId = requestAnimationFrame(render);
      }
    };

    // Handles incoming pointer movements and updates position state
    const handlePointerMove = (e: PointerEvent) => {
      const pos = posRef.current;
      const { clientX, clientY } = e;

      // On initial move or re-entry after hide, snap positions immediately to prevent translation sweep
      if (!pos.isInitialized || !isVisibleRef.current) {
        pos.mouseX = clientX;
        pos.mouseY = clientY;
        pos.ringX = clientX;
        pos.ringY = clientY;
        pos.dotX = clientX;
        pos.dotY = clientY;
        pos.isInitialized = true;
      } else {
        pos.mouseX = clientX;
        pos.mouseY = clientY;
      }

      if (!isVisibleRef.current) {
        setIsVisible(true);
        isVisibleRef.current = true;
      }

      // SAFETY: Pointer event target in DOM tree is an HTML element or null.
      const target = e.target as HTMLElement | null;
      if (target) {
        const interactive = target.closest<HTMLElement>(
          'a, button, input, select, textarea, [role="button"], [data-magnetic], .button, [class*="featureCard"], [class*="coreCard"], [class*="socialLink"]'
        );

        const isNowHovered = interactive !== null;
        if (isNowHovered !== (activeElementRef.current !== null)) {
          setIsHovered(isNowHovered);
        }
        activeElementRef.current = interactive;
      }

      scheduleRender();
    };

    // Retains last valid coordinates on leave so fade-out occurs in place rather than translating to off-screen origin
    const handleMouseLeave = () => {
      setIsVisible(false);
      isVisibleRef.current = false;
      if (animFrameId !== null) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
      }
    };

    // Re-initializes pointer coordinates on viewport re-entry and updates visibility state
    const handleMouseEnter = (e: MouseEvent) => {
      const pos = posRef.current;
      if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY) && e.clientX >= 0 && e.clientY >= 0) {
        pos.mouseX = e.clientX;
        pos.mouseY = e.clientY;
        pos.ringX = e.clientX;
        pos.ringY = e.clientY;
        pos.dotX = e.clientX;
        pos.dotY = e.clientY;
        pos.isInitialized = true;
      }
      setIsVisible(true);
      isVisibleRef.current = true;
      scheduleRender();
    };

    /**
     * Physics frame renderer updating lerp positions and GPU-composited transforms.
     * Stops scheduling frames once deltas settle so idle pages consume zero CPU.
     */
    const render = () => {
      animFrameId = null;
      const pos = posRef.current;

      if (!pos.isInitialized || !isVisibleRef.current) return;

      const targetX = pos.mouseX;
      const targetY = pos.mouseY;
      pos.targetScale = activeElementRef.current ? 38 / 28 : 1;

      // Inertial lerp spring factors: 0.18 for smooth ring trailing, 0.45 for rapid dot response
      const ringDx = targetX - pos.ringX;
      const ringDy = targetY - pos.ringY;
      const dotDx = pos.mouseX - pos.dotX;
      const dotDy = pos.mouseY - pos.dotY;
      const scaleDelta = pos.targetScale - pos.currentScale;

      pos.ringX += ringDx * 0.18;
      pos.ringY += ringDy * 0.18;
      pos.dotX += dotDx * 0.45;
      pos.dotY += dotDy * 0.45;
      pos.currentScale += scaleDelta * 0.2;

      const settled =
        Math.abs(ringDx) < 0.1 &&
        Math.abs(ringDy) < 0.1 &&
        Math.abs(dotDx) < 0.1 &&
        Math.abs(dotDy) < 0.1 &&
        Math.abs(scaleDelta) < 0.005;

      if (settled) {
        pos.ringX = targetX;
        pos.ringY = targetY;
        pos.dotX = pos.mouseX;
        pos.dotY = pos.mouseY;
        pos.currentScale = pos.targetScale;
      }

      if (ringRef.current) {
        ringRef.current.style.transform = `translate3d(${pos.ringX}px, ${pos.ringY}px, 0) translate(-50%, -50%) scale(${pos.currentScale})`;
      }

      if (dotRef.current) {
        dotRef.current.style.transform = `translate3d(${pos.dotX}px, ${pos.dotY}px, 0) translate(-50%, -50%)`;
      }

      if (!settled) {
        scheduleRender();
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    document.addEventListener('mouseleave', handleMouseLeave);
    document.addEventListener('mouseenter', handleMouseEnter);

    return () => {
      if (animFrameId !== null) cancelAnimationFrame(animFrameId);
      window.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('mouseleave', handleMouseLeave);
      document.removeEventListener('mouseenter', handleMouseEnter);
    };
  }, [enabled, isMobile]);

  if (!enabled || isMobile) return null;

  return (
    <div className={clsx(styles.cursorContainer, isVisible && styles.cursorVisible)} aria-hidden="true">
      <div
        ref={ringRef}
        className={clsx(
          styles.cursorRing,
          isHovered && styles.cursorRingHovered
        )}
      />
      <div
        ref={dotRef}
        className={clsx(
          styles.cursorDot,
          isHovered && styles.cursorDotHovered
        )}
      />
    </div>
  );
}

