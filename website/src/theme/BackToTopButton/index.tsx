import React, { useEffect, useRef } from 'react';
import clsx from 'clsx';
import { translate } from '@docusaurus/Translate';
import { ThemeClassNames } from '@docusaurus/theme-common';
import { useBackToTopButton } from '@docusaurus/theme-common/internal';
import styles from './styles.module.css';

const RADIUS = 21;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export default function BackToTopButton(): React.JSX.Element {
  const { shown, scrollToTop } = useBackToTopButton({ threshold: 300 });
  const progressRef = useRef<SVGCircleElement>(null);

  useEffect(() => {
    const circle = progressRef.current;
    if (!circle || globalThis.window === undefined) return;

    let maxScroll = 0;
    let animFrame: number | null = null;

    const measure = () => {
      maxScroll = Math.max(
        0,
        document.documentElement.scrollHeight - document.documentElement.clientHeight,
      );
    };

    const draw = () => {
      const scrollTop = window.scrollY || document.documentElement.scrollTop;
      const pct = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
      circle.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - pct));
    };

    const scheduleDraw = () => {
      if (animFrame !== null) return;
      animFrame = window.requestAnimationFrame(() => {
        draw();
        animFrame = null;
      });
    };

    measure();
    draw();

    const resizeObserver = new ResizeObserver(() => {
      measure();
      scheduleDraw();
    });
    resizeObserver.observe(document.documentElement);
    window.addEventListener('resize', measure, { passive: true });
    window.addEventListener('scroll', scheduleDraw, { passive: true });

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', scheduleDraw);
      if (animFrame !== null) window.cancelAnimationFrame(animFrame);
    };
  }, []);

  return (
    <button
      aria-label={translate({
        id: 'theme.BackToTopButton.buttonAriaLabel',
        message: 'Scroll back to top',
        description: 'The ARIA label for the back to top button',
      })}
      className={clsx(
        'clean-btn',
        ThemeClassNames.common.backToTopButton,
        styles.backToTopButton,
        shown && styles.backToTopButtonShow,
      )}
      type="button"
      onClick={scrollToTop}
    >
      <svg className="scroll-ring-svg" viewBox="0 0 46 46" aria-hidden="true">
        <circle
          cx="23"
          cy="23"
          r={RADIUS}
          fill="none"
          className="scroll-ring-track"
          strokeWidth="1.75"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset="0"
        />
        <circle
          ref={progressRef}
          cx="23"
          cy="23"
          r={RADIUS}
          fill="none"
          className="scroll-ring-progress"
          stroke="var(--ifm-color-primary)"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE}
        />
      </svg>
    </button>
  );
}
