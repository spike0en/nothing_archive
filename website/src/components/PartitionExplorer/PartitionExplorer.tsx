import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import useBrokenLinks from '@docusaurus/useBrokenLinks';

const LazyPartitionExplorerContent = React.lazy(() => import('./PartitionExplorerContent'));

const PLACEHOLDER_STYLE: React.CSSProperties = {
  margin: '1.25rem 0 1.5rem 0',
  padding: '1.25rem',
  minHeight: '520px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: 'var(--ifm-card-background-color)',
  border: '1px solid var(--nothing-border-strong)',
  borderRadius: 'var(--ifm-card-border-radius, 20px)',
  fontFamily: 'var(--ifm-font-family-base)',
  fontSize: '0.9rem',
  color: 'var(--ifm-color-emphasis-600)',
  boxSizing: 'border-box',
};

function PartitionExplorerPlaceholder(): React.JSX.Element {
  return (
    <div style={PLACEHOLDER_STYLE} role="status" aria-live="polite" aria-busy="true">
      <span>Loading Partition Explorer...</span>
    </div>
  );
}

export default function PartitionExplorer(): React.JSX.Element {
  useBrokenLinks().collectAnchor('super-empty');
  const [shouldLoad, setShouldLoad] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const pendingSuperEmptyRef = useRef(false);
  const isMountedRef = useRef(false);

  const handleContentMount = useCallback(() => {
    isMountedRef.current = true;
    if (!pendingSuperEmptyRef.current) return;
    pendingSuperEmptyRef.current = false;
    window.dispatchEvent(new CustomEvent('open-super-empty'));
    requestAnimationFrame(() => {
      const target = document.getElementById('super-empty');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }, []);

  useEffect(() => {
    if (globalThis.window === undefined) return;

    const isSuperEmptyHash = () => {
      const currentHash = window.location.hash.toLowerCase();
      return currentHash === '#super-empty' || currentHash === '#super_empty';
    };

    const triggerSuperEmptyLoad = () => {
      if (isMountedRef.current) return;
      pendingSuperEmptyRef.current = true;
      setShouldLoad(true);
    };

    const handleHashChange = () => {
      if (isSuperEmptyHash()) {
        triggerSuperEmptyLoad();
      }
    };

    const matchedHash = isSuperEmptyHash();
    if (matchedHash) {
      triggerSuperEmptyLoad();
    }

    window.addEventListener('open-super-empty', triggerSuperEmptyLoad);
    window.addEventListener('hashchange', handleHashChange);

    let observer: IntersectionObserver | null = null;
    const node = containerRef.current;

    if (!matchedHash) {
      if (globalThis.IntersectionObserver === undefined || !node) {
        setShouldLoad(true);
      } else {
        observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
              setShouldLoad(true);
              observer?.disconnect();
            }
          },
          { rootMargin: '400px' },
        );
        observer.observe(node);
      }
    }

    return () => {
      window.removeEventListener('open-super-empty', triggerSuperEmptyLoad);
      window.removeEventListener('hashchange', handleHashChange);
      observer?.disconnect();
    };
  }, []);

  return (
    <div ref={containerRef}>
      {shouldLoad ? (
        <Suspense fallback={<PartitionExplorerPlaceholder />}>
          <LazyPartitionExplorerContent onMount={handleContentMount} />
        </Suspense>
      ) : (
        <PartitionExplorerPlaceholder />
      )}
    </div>
  );
}
