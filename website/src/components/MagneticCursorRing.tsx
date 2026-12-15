/**
 * Magnetic cursor ring overlay with smoothed target interpolation.
 */

import React, { useEffect, useState, useRef } from 'react';
import styles from './MagneticCursorRing.module.css';

const INTERACTIVE_SELECTOR =
  'a, button, input, select, textarea, [role="button"], [data-magnetic], .button, [class*="featureCard"], [class*="coreCard"], [class*="socialLink"]';

export default function MagneticCursorRing(): React.JSX.Element | null {
  const [enabled, setEnabled] = useState(false);
  const [isMobile, setIsMobile] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const ringRef = useRef<HTMLDivElement>(null);
  const dotRef = useRef<HTMLDivElement>(null);

  const posRef = useRef({
    mouseX: -100,
    mouseY: -100,
    ringX: -100,
    ringY: -100,
    ringScale: 1,
    targetRingScale: 1,
    dotScale: 1,
    targetDotScale: 1,
    isInitialized: false,
  });

  const isVisibleRef = useRef(false);
  const isHoveredRef = useRef(false);
  const lastTargetRef = useRef<EventTarget | null>(null);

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

  useEffect(() => {
    if (globalThis.window === undefined || !enabled || isMobile) return;

    const isTouchOnly = window.matchMedia('(pointer: coarse) and (hover: none)').matches;
    const isReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (isTouchOnly || isReducedMotion) return;

    let animFrameId: number | null = null;
    let lastFrameTime = 0;

    const setVisibility = (visible: boolean) => {
      if (isVisibleRef.current === visible) return;
      isVisibleRef.current = visible;
      containerRef.current?.classList.toggle(styles.cursorVisible, visible);
    };

    const setHoverState = (hovered: boolean) => {
      if (isHoveredRef.current === hovered) return;
      isHoveredRef.current = hovered;
      ringRef.current?.classList.toggle(styles.cursorRingHovered, hovered);
      dotRef.current?.classList.toggle(styles.cursorDotHovered, hovered);
      posRef.current.targetRingScale = hovered ? 38 / 28 : 1;
      posRef.current.targetDotScale = hovered ? 1.25 : 1;
    };

    const applyDotTransform = (x: number, y: number, scale: number) => {
      if (dotRef.current) {
        dotRef.current.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
      }
    };

    const applyRingTransform = (x: number, y: number, scale: number) => {
      if (ringRef.current) {
        ringRef.current.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
      }
    };

    const scheduleRender = () => {
      if (animFrameId === null) {
        animFrameId = requestAnimationFrame(render);
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const pos = posRef.current;
      const { clientX, clientY } = e;

      if (!pos.isInitialized || !isVisibleRef.current) {
        pos.mouseX = clientX;
        pos.mouseY = clientY;
        pos.ringX = clientX;
        pos.ringY = clientY;
        pos.isInitialized = true;
        applyRingTransform(clientX, clientY, pos.ringScale);
      } else {
        pos.mouseX = clientX;
        pos.mouseY = clientY;
      }

      // Lock central pointer dot 1:1 with hardware pointer for zero tracking latency.
      applyDotTransform(clientX, clientY, pos.dotScale);
      setVisibility(true);

      if (e.target !== lastTargetRef.current) {
        lastTargetRef.current = e.target;
        const target = e.target instanceof Element ? e.target : null;
        setHoverState(target !== null && target.closest(INTERACTIVE_SELECTOR) !== null);
      }

      scheduleRender();
    };

    const handleMouseLeave = () => {
      setVisibility(false);
      lastTargetRef.current = null;
      if (animFrameId !== null) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
      }
      lastFrameTime = 0;
    };

    const handleMouseEnter = (e: MouseEvent) => {
      const pos = posRef.current;
      if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY) && e.clientX >= 0 && e.clientY >= 0) {
        pos.mouseX = e.clientX;
        pos.mouseY = e.clientY;
        pos.ringX = e.clientX;
        pos.ringY = e.clientY;
        pos.isInitialized = true;
        applyRingTransform(e.clientX, e.clientY, pos.ringScale);
        applyDotTransform(e.clientX, e.clientY, pos.dotScale);
      }
      setVisibility(true);
      scheduleRender();
    };

    const render = (now: number) => {
      animFrameId = null;
      const pos = posRef.current;

      if (!pos.isInitialized || !isVisibleRef.current) {
        lastFrameTime = 0;
        return;
      }

      // Exponential damping keeps trailing feel identical across 60Hz, 120Hz, 144Hz, and 240Hz displays.
      const dt = lastFrameTime > 0 ? Math.min((now - lastFrameTime) / 1000, 0.05) : 1 / 60;
      lastFrameTime = now;
      const ringAlpha = 1 - Math.exp(-18 * dt);
      const scaleAlpha = 1 - Math.exp(-16 * dt);

      const ringDx = pos.mouseX - pos.ringX;
      const ringDy = pos.mouseY - pos.ringY;
      const ringScaleDelta = pos.targetRingScale - pos.ringScale;
      const dotScaleDelta = pos.targetDotScale - pos.dotScale;

      pos.ringX += ringDx * ringAlpha;
      pos.ringY += ringDy * ringAlpha;
      pos.ringScale += ringScaleDelta * scaleAlpha;
      pos.dotScale += dotScaleDelta * scaleAlpha;

      const settled =
        Math.abs(ringDx) < 0.08 &&
        Math.abs(ringDy) < 0.08 &&
        Math.abs(ringScaleDelta) < 0.002 &&
        Math.abs(dotScaleDelta) < 0.002;

      if (settled) {
        pos.ringX = pos.mouseX;
        pos.ringY = pos.mouseY;
        pos.ringScale = pos.targetRingScale;
        pos.dotScale = pos.targetDotScale;
        lastFrameTime = 0;
      }

      applyRingTransform(pos.ringX, pos.ringY, pos.ringScale);
      applyDotTransform(pos.mouseX, pos.mouseY, pos.dotScale);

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
    <div ref={containerRef} className={styles.cursorContainer} aria-hidden="true">
      <div ref={ringRef} className={styles.cursorRing} />
      <div ref={dotRef} className={styles.cursorDot} />
    </div>
  );
}

