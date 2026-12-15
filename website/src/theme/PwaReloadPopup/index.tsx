import React, { type ReactNode, useState, useRef } from 'react';
import clsx from 'clsx';
import Translate from '@docusaurus/Translate';
import type { Props } from '@theme/PwaReloadPopup';
import { FaTimes } from 'react-icons/fa';
import { useSwipeToDismiss } from '../../utils/useSwipeToDismiss';
import styles from './styles.module.css';

function UpdateArrowsIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l5.64 5.36A9 9 0 0 0 20.49 15" />
    </svg>
  );
}

function RefreshIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      height="14"
      width="14"
      viewBox="0 -960 960 960"
      fill="currentColor"
      className={className}
    >
      <path d="M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v260H540v-80h134q-36-44-87.5-67T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q80 0 144-46.5T708-400h84q-20 115-103 187.5T480-160Z" />
    </svg>
  );
}

export default function PwaReloadPopup({ onReload }: Props): ReactNode {
  const [isVisible, setIsVisible] = useState(true);
  const [exiting, setExiting] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const [isNudgeActive, setIsNudgeActive] = useState(false);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controllerChangeRef = useRef<(() => void) | null>(null);

  React.useEffect(() => {
    return () => {
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
      if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
      if (controllerChangeRef.current && globalThis.navigator !== undefined && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('controllerchange', controllerChangeRef.current);
      }
    };
  }, []);

  // Check session dismissal on mount
  React.useEffect(() => {
    if (globalThis.window === undefined) return;

    // Skip checking storage if in dev preview mode (#stack-test, #pwa-test, #pwa-reload, ?pwa-test=true)
    if (
      window.location.hash === '#stack-test' ||
      window.location.hash === '#pwa-test' ||
      window.location.hash === '#pwa-reload' ||
      window.location.search.includes('pwa-test=true')
    ) {
      return;
    }

    if (sessionStorage.getItem('pwa_reload_dismissed_session') === 'true') {
      setIsVisible(false);
    }
  }, []);

  React.useEffect(() => {
    if (globalThis.window === undefined) return;

    // SAFETY: Global window state property access
    if ((window as any).__SUPPORT_NUDGE_ACTIVE__) {
      setIsNudgeActive(true);
    }

    const handleNudgeShow = () => setIsNudgeActive(true);
    const handleNudgeHide = () => setIsNudgeActive(false);

    window.addEventListener('support-nudge-show', handleNudgeShow);
    window.addEventListener('support-nudge-hide', handleNudgeHide);

    return () => {
      window.removeEventListener('support-nudge-show', handleNudgeShow);
      window.removeEventListener('support-nudge-hide', handleNudgeHide);
    };
  }, []);

  const handleDismiss = (e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    try {
      sessionStorage.setItem('pwa_reload_dismissed_session', 'true');
    } catch {
      // Storage access blocked or restricted
    }
    setExiting(true);
    // 350ms duration matches the slide-out CSS exit animation.
    if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    dismissTimerRef.current = setTimeout(() => setIsVisible(false), 350);
  };

  const { dragStyle, handlers: swipeHandlers } = useSwipeToDismiss(() => handleDismiss());

  const handleReload = (e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    if (isReloading) return;
    setIsReloading(true);

    try {
      sessionStorage.removeItem('pwa_reload_dismissed_session');
    } catch {
      // Storage access blocked or restricted
    }
    setExiting(true);

    // Clean up dev test hash/query if present so test mode doesn't loop reload forever
    if (globalThis.window !== undefined) {
      if (
        window.location.hash === '#pwa-test' ||
        window.location.hash === '#pwa-reload' ||
        window.location.hash === '#stack-test' ||
        window.location.search.includes('pwa-test=true')
      ) {
        try {
          const cleanUrl = window.location.pathname + window.location.search.replace(/[?&]pwa-test=true/, '');
          history.replaceState(null, '', cleanUrl || '/');
        } catch {
          // Ignore history replacement failures
        }
      }
    }

    // Explicitly send SKIP_WAITING to waiting Service Worker if present
    if (globalThis.navigator !== undefined && 'serviceWorker' in navigator) {
      navigator.serviceWorker
        .getRegistration()
        .then((reg) => {
          if (reg && reg.waiting) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          }
        })
        .catch(() => {
          // Degrade gracefully if registration lookup fails
        });

      // Trigger immediate reload on controller activation
      const handleControllerChange = () => {
        navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
        controllerChangeRef.current = null;
        window.location.reload();
      };
      controllerChangeRef.current = handleControllerChange;
      navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
    }

    // Invoke Docusaurus theme onReload callback
    try {
      if (onReload instanceof Function) {
        onReload();
      }
    } catch (_err) {
      console.error('Error invoking PWA onReload callback:', _err);
    }

    // Guaranteed location reload
    if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = setTimeout(() => {
      if (globalThis.window !== undefined) {
        window.location.reload();
      }
    }, 150);
  };

  if (!isVisible) {
    return null;
  }

  return (
    <div className={clsx(styles.popupContainer, isNudgeActive && styles.popupShifted)} role="status" aria-live="polite">
      <div
        className={clsx(styles.popupCard, exiting && styles.popupExiting)}
        style={dragStyle}
        {...swipeHandlers}
      >
        <div className={styles.popupHeader}>
          <div className={styles.titleGroup}>
            <UpdateArrowsIcon className={styles.updateIcon} />
            <p className={styles.popupTitle}>
              <Translate
                id="theme.PwaReloadPopup.info"
                description="The text for PWA reload popup">
                New version available
              </Translate>
            </p>
          </div>
          <button
            className={styles.closeBtn}
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss update notification"
          >
            <FaTimes size={12} />
          </button>
        </div>

        <p className={styles.popupBody}>
          A new update for Nothing Archive is ready. Refresh to load the latest content and features.
        </p>

        <div className={styles.popupActions}>
          <button
            className={styles.refreshCta}
            type="button"
            onClick={handleReload}
            disabled={isReloading}
          >
            <RefreshIcon className={clsx(styles.refreshIcon, isReloading && styles.spinning)} />
            <span>
              {isReloading ? (
                'Refreshing...'
              ) : (
                <Translate
                  id="theme.PwaReloadPopup.refreshButtonText"
                  description="The text for PWA reload button">
                  Refresh Page
                </Translate>
              )}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
