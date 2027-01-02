import React, { Suspense, useEffect, useState, useRef } from 'react';
import { useHistory, useLocation } from '@docusaurus/router';
import useBaseUrl from '@docusaurus/useBaseUrl';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import CopyButtonSetup from '../components/CopyButton';
import { PwaProvider } from '../components/PwaContext';
import { ToastStackProvider } from '../components/ToastStackContext';
import SupportNudge from '../components/SupportNudge';
import { FaKeyboard, FaXmark } from 'react-icons/fa6';
import devicesData from '../data/devices-metadata.json';
import { getDeviceHashAliases } from '../utils/deviceGrouping';
import { useFocusTrap } from '../utils/useFocusTrap';
import { hasVerifiedSectionTarget, recordPagePulse } from '../utils/useSiteTelemetry';

const LazySupportModal = React.lazy(() => import('../components/SupportModal'));
const LazyPwaReloadPopup = React.lazy(() => import('@theme/PwaReloadPopup'));

const FIRMWARE_HASH_ALIASES = getDeviceHashAliases(devicesData);

/** Scrolls smoothly to a target element below the fixed navbar and sticky breadcrumbs. */
function scrollToElementWithOffset(element: Element): void {
  const navbar = document.querySelector('.navbar');
  const navbarHeight = navbar ? navbar.getBoundingClientRect().height : 60;
  const breadcrumbs = document.querySelector('.theme-doc-breadcrumbs');
  const breadcrumbsHeight = breadcrumbs ? breadcrumbs.getBoundingClientRect().height : 0;
  const targetTop = element.getBoundingClientRect().top + window.scrollY;
  // Offset by navbar + sticky breadcrumbs height + 20px padding so the heading stays unobstructed.
  const offsetPosition = Math.max(0, targetTop - navbarHeight - breadcrumbsHeight - 20);

  window.scrollTo({
    top: offsetPosition,
    behavior: 'smooth',
  });
}

interface RootProps {
  children: React.ReactNode;
}

export default function Root({ children }: RootProps): React.JSX.Element {
  const routerHistory = useHistory();
  const location = useLocation();
  const firmwarePath = useBaseUrl('/docs/firmware');
  const { siteConfig } = useDocusaurusContext();
  const rawStatsEndpoint = siteConfig.customFields?.statsEndpoint;
  const statsEndpoint = rawStatsEndpoint ? String(rawStatsEndpoint).trim() : '';

  useEffect(() => {
    if (globalThis.window === undefined || !statsEndpoint) return;
    let rafId: number | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const HASH_RETRY_DELAYS_MS = [150, 250];

    const clearPending = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const resolveAlias = (hash: string): string | undefined => {
      if (!hash || hash.length <= 1) return undefined;
      try {
        const decoded = decodeURIComponent(hash.slice(1)).trim().toLowerCase();
        return FIRMWARE_HASH_ALIASES.get(decoded);
      } catch {
        return undefined;
      }
    };

    const attemptPulse = (retryIndex: number) => {
      if (document.visibilityState !== 'visible') return;
      const currentHash = location.hash || window.location.hash;
      const aliasId = resolveAlias(currentHash);

      // Retry briefly when a URL hash targets a lazy-loaded route chunk still mounting.
      if (
        currentHash &&
        currentHash.length > 1 &&
        !hasVerifiedSectionTarget(currentHash, aliasId) &&
        retryIndex < HASH_RETRY_DELAYS_MS.length
      ) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          attemptPulse(retryIndex + 1);
        }, HASH_RETRY_DELAYS_MS[retryIndex]);
        return;
      }

      recordPagePulse(statsEndpoint, location.pathname, currentHash, siteConfig.baseUrl, aliasId);
    };

    const schedulePulse = () => {
      clearPending();
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        attemptPulse(0);
      });
    };

    schedulePulse();
    document.addEventListener('visibilitychange', schedulePulse);
    window.addEventListener('hashchange', schedulePulse);

    return () => {
      clearPending();
      document.removeEventListener('visibilitychange', schedulePulse);
      window.removeEventListener('hashchange', schedulePulse);
    };
  }, [statsEndpoint, siteConfig.baseUrl, location.pathname, location.hash]);

  // Migrate existing users to "System" theme by default on client-side after mount
  useEffect(() => {
    try {
      const MIGRATE_KEY = 'nothing_archive_theme_migrated_v1';
      if (!localStorage.getItem(MIGRATE_KEY)) {
        localStorage.removeItem('theme');
        document.documentElement.setAttribute('data-theme-choice', 'system');
        const systemTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', systemTheme);
        localStorage.setItem(MIGRATE_KEY, 'true');
      }
    } catch (e) {
      console.warn('Theme migration failed:', e);
    }
  }, []);

  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showSupport, setShowSupport] = useState(false);
  const [showPwaTest, setShowPwaTest] = useState(false);

  const modalRef = useRef<HTMLDivElement>(null);
  useFocusTrap(modalRef, showShortcuts, () => setShowShortcuts(false));

  // Support modal, PWA reload triggers, and hash-based details accordion expansion
  useEffect(() => {
    if (globalThis.window === undefined) return;
    let rafId: number | null = null;
    let detailsTimer: ReturnType<typeof setTimeout> | null = null;

    const checkHash = () => {
      const currentHash = location.hash || window.location.hash;
      const normalizedHash = currentHash.toLowerCase();
      if (normalizedHash === '#support' || normalizedHash === '#donate') {
        setShowSupport(true);
        try {
          history.replaceState(null, '', window.location.pathname + window.location.search);
        } catch (e) {
          console.warn('Failed to clear hash:', e);
        }
      } else if (normalizedHash === '#shortcuts' || normalizedHash === '#keyboard-shortcuts') {
        setShowShortcuts(true);
        try {
          history.replaceState(null, '', window.location.pathname + window.location.search);
        } catch (e) {
          console.warn('Failed to clear hash:', e);
        }
      } else if (normalizedHash === '#super-empty' || normalizedHash === '#super_empty') {
        const currentPath = location.pathname.replace(/\/+$/, '') || '/';
        const targetPath = firmwarePath.replace(/\/+$/, '') || '/';
        if (currentPath !== targetPath) {
          routerHistory.replace(`${firmwarePath}#super-empty`);
          return;
        }
        window.dispatchEvent(new CustomEvent('open-super-empty'));
        if (detailsTimer) clearTimeout(detailsTimer);
        detailsTimer = setTimeout(() => {
          const superEmptyEl = document.getElementById('super-empty');
          if (superEmptyEl) scrollToElementWithOffset(superEmptyEl);
        }, 80);
      } else if (
        normalizedHash === '#pwa-reload' ||
        normalizedHash === '#pwa-test' ||
        normalizedHash === '#stack-test' ||
        window.location.search.includes('pwa-test=true')
      ) {
        setShowPwaTest(true);
      } else if (currentHash && currentHash.length > 1) {
        try {
          const rawId = decodeURIComponent(currentHash.slice(1));
          const id = FIRMWARE_HASH_ALIASES.get(rawId.toLowerCase()) ?? rawId;
          const target = document.getElementById(id);
          if (target) {
            // SAFETY: target.tagName check confirms HTMLDetailsElement instance
            const details = target.tagName === 'DETAILS' ? (target as HTMLDetailsElement) : target.closest('details');
            if (details) {
              const summary = details.querySelector('summary');
              const isClosed = !details.open || details.getAttribute('data-collapsed') === 'true';
              if (isClosed && summary) {
                summary.click();
              } else if (!details.open) {
                details.open = true;
              }
              const collapsible = details.querySelector('[class*="collapsibleContent"]')?.parentElement;
              if (collapsible) {
                collapsible.style.display = 'block';
                collapsible.style.height = 'auto';
                collapsible.style.overflow = 'visible';
              }
              details.setAttribute('data-collapsed', 'false');
              details.open = true;

              if (detailsTimer) clearTimeout(detailsTimer);
              detailsTimer = setTimeout(() => scrollToElementWithOffset(details), 80);
            }
          }
        } catch {
          // Ignore invalid URI component in hash
        }
      }
    };

    rafId = window.requestAnimationFrame(checkHash);
    window.addEventListener('hashchange', checkHash);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (detailsTimer) clearTimeout(detailsTimer);
      window.removeEventListener('hashchange', checkHash);
    };
  }, [routerHistory, firmwarePath, location.pathname, location.hash]);

  useEffect(() => {
    if (globalThis.window === undefined) return;

    const handleOpenSupport = () => setShowSupport(true);
    const handleOpenShortcuts = () => setShowShortcuts(true);
    const handleDocumentClick = (e: MouseEvent) => {
      // SAFETY: Event target checked as Element for DOM hierarchy traversal.
      const target = (e.target as HTMLElement)?.closest('a[href*="#shortcuts"], a[href*="#keyboard-shortcuts"]');
      if (target) {
        e.preventDefault();
        setShowShortcuts(true);
      }
    };

    window.addEventListener('open-support-modal', handleOpenSupport);
    window.addEventListener('open-shortcuts-modal', handleOpenShortcuts);
    document.addEventListener('click', handleDocumentClick);

    return () => {
      window.removeEventListener('open-support-modal', handleOpenSupport);
      window.removeEventListener('open-shortcuts-modal', handleOpenShortcuts);
      document.removeEventListener('click', handleDocumentClick);
    };
  }, []);

  // Keyboard shortcut map event listener
  useEffect(() => {
    if (globalThis.window === undefined) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement;
      const isInput =
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.hasAttribute('contenteditable'));

      if (isInput) return;

      if (e.key === '?') {
        setShowShortcuts(prev => !prev);
      } else if (e.key === 'Escape') {
        setShowShortcuts(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <PwaProvider>
      <ToastStackProvider>
        {children}
        <CopyButtonSetup />
        {showSupport && (
          <Suspense fallback={null}>
            <LazySupportModal isOpen={showSupport} onClose={() => setShowSupport(false)} />
          </Suspense>
        )}
        <SupportNudge />
        {showPwaTest && (
          <Suspense fallback={null}>
            <LazyPwaReloadPopup onReload={() => window.location.reload()} />
          </Suspense>
        )}

        {showShortcuts && (
          <div
            ref={modalRef}
            tabIndex={-1}
            className="shortcut-modal-overlay"
            onClick={() => setShowShortcuts(false)}
            role="dialog"
            aria-modal="true"
            aria-labelledby="shortcut-title"
          >
            <div className="shortcut-modal" onClick={e => e.stopPropagation()}>
              <div className="shortcut-modal-header">
                <div className="shortcut-modal-title-group">
                  <span className="shortcut-modal-icon" aria-hidden="true">
                    <FaKeyboard size={14} />
                  </span>
                  <span id="shortcut-title" className="shortcut-modal-title">KEYBOARD SHORTCUTS</span>
                </div>
                <button
                  type="button"
                  className="shortcut-modal-close"
                  onClick={() => setShowShortcuts(false)}
                  aria-label="Close"
                >
                  <FaXmark size={15} aria-hidden="true" />
                </button>
              </div>
              <div className="shortcut-modal-body">
                <table className="shortcut-table">
                  <thead>
                    <tr>
                      <th>ACTION</th>
                      <th>SHORTCUT</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Search Documentation</td>
                      <td>
                        <kbd>Ctrl</kbd> + <kbd>K</kbd> / <kbd>⌘</kbd> + <kbd>K</kbd> / <kbd>/</kbd>
                      </td>
                    </tr>
                    <tr>
                      <td>Showcase Search</td>
                      <td>
                        <kbd>/</kbd>
                      </td>
                    </tr>
                    <tr>
                      <td>Open Shortcut Map</td>
                      <td>
                        <kbd>?</kbd>
                      </td>
                    </tr>
                    <tr>
                      <td>Close Shortcut Map / Clear Search</td>
                      <td>
                        <kbd>Esc</kbd>
                      </td>
                    </tr>
                    <tr>
                      <td>Navigate Search Results</td>
                      <td>
                        <kbd>↑</kbd> <kbd>↓</kbd> / <kbd>Enter</kbd>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </ToastStackProvider>
    </PwaProvider>
  );
}
