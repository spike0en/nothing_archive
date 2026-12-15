import React, { useEffect, useState } from 'react';
import clsx from 'clsx';
import styles from './custom-CursorToggle.module.css';

interface CursorToggleProps {
  mobile?: boolean;
}

export default function CursorToggle({ mobile }: CursorToggleProps): React.JSX.Element | null {
  const [enabled, setEnabled] = useState<boolean>(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    // Disable toggle interface on touchscreens or reduced motion environments
    const isTouch = window.matchMedia('(pointer: coarse)').matches;
    const isReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (isTouch || isReducedMotion) return;

    setMounted(true);

    try {
      const stored = localStorage.getItem('nothing_archive_cursor');
      setEnabled(stored === 'enabled');
    } catch (e) {
      console.warn('Failed to read cursor setting:', e);
      setEnabled(false);
    }
  }, []);

  if (mobile) {
    return null;
  }

  const handleToggle = () => {
    const nextState = !enabled;
    setEnabled(nextState);
    try {
      localStorage.setItem('nothing_archive_cursor', nextState ? 'enabled' : 'disabled');
      window.dispatchEvent(new CustomEvent('nothing_archive_cursor_toggle', { detail: nextState }));
    } catch (e) {
      console.warn('Failed to save cursor setting:', e);
    }
  };

  if (!mounted) return null;

  return (
    <button
      type="button"
      className={clsx(styles.cursorToggleBtn, enabled && styles.cursorToggleBtnActive)}
      onClick={handleToggle}
      aria-pressed={enabled}
      title={enabled ? 'Disable Magnetic Target Cursor' : 'Enable Magnetic Target Cursor'}
      aria-label={enabled ? 'Disable Magnetic Target Cursor' : 'Enable Magnetic Target Cursor'}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="8" />
        <circle cx="12" cy="12" r="2.5" fill="currentColor" />
        {!enabled && <line x1="4" y1="4" x2="20" y2="20" stroke="currentColor" strokeWidth="2" />}
      </svg>
    </button>
  );
}
