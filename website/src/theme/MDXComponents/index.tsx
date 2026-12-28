import React, { type ComponentProps, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import Head from '@docusaurus/Head';
import MDXCode from '@theme/MDXComponents/Code';
import MDXA from '@theme/MDXComponents/A';
import MDXPre from '@theme/MDXComponents/Pre';
import MDXDetails from '@theme/MDXComponents/Details';
import MDXHeading from '@theme/MDXComponents/Heading';
import MDXUl from '@theme/MDXComponents/Ul';
import MDXLi from '@theme/MDXComponents/Li';
import MDXImg from '@theme/MDXComponents/Img';
import Admonition from '@theme/Admonition';

const SKIP_COPY_HEADERS = new Set(['description', 'notes', 'details']);
const SKIP_COPY_LABELS = new Set(['repo', 'source', 'github']);
const COPY_BUTTON_SIZE = 24;
const COPY_BUTTON_GAP = 6;
const COPY_HIDE_DELAY_MS = 180;
const COPY_RESET_DELAY_MS = 2000;

interface TableMetricTarget {
  shell: HTMLDivElement;
  scroller: HTMLDivElement;
}

interface TableMetricMeasurement {
  shell: HTMLDivElement;
  headH: number;
  gutterW: number;
  hasVScroll: boolean;
}

interface ActiveCopyTarget {
  href: string;
  left: number;
  top: number;
}

const observerTargets = new WeakMap<Element, TableMetricTarget>();
const pendingMetricTargets = new Set<TableMetricTarget>();
let metricRafId: number | null = null;
let sharedResizeObserver: ResizeObserver | null = null;

function flushTableMetrics(): void {
  metricRafId = null;
  if (pendingMetricTargets.size === 0) {
    return;
  }

  const targets = Array.from(pendingMetricTargets);
  pendingMetricTargets.clear();

  // Separate layout reads from DOM writes to prevent forced synchronous reflow.
  const measurements: TableMetricMeasurement[] = [];
  for (const { shell, scroller } of targets) {
    if (!shell.isConnected || !scroller.isConnected) {
      continue;
    }
    const thead = scroller.querySelector('thead');
    const headH = thead ? thead.getBoundingClientRect().height : 0;
    const gutterW = scroller.offsetWidth - scroller.clientWidth;
    const hasVScroll = scroller.scrollHeight > scroller.clientHeight + 1;
    measurements.push({ shell, headH, gutterW, hasVScroll });
  }

  for (const { shell, headH, gutterW, hasVScroll } of measurements) {
    if (headH > 0) {
      shell.style.setProperty('--table-head-h', `${headH}px`);
    }
    if (hasVScroll && gutterW > 0 && headH > 0) {
      shell.style.setProperty('--table-gutter-w', `${gutterW + 1}px`);
      shell.dataset.vscroll = 'true';
    } else {
      shell.dataset.vscroll = 'false';
    }
  }
}

function scheduleTableMetricSync(target: TableMetricTarget): void {
  pendingMetricTargets.add(target);
  if (metricRafId === null) {
    metricRafId = window.requestAnimationFrame(flushTableMetrics);
  }
}

function cancelTableMetricSync(target: TableMetricTarget): void {
  pendingMetricTargets.delete(target);
  if (pendingMetricTargets.size === 0 && metricRafId !== null) {
    window.cancelAnimationFrame(metricRafId);
    metricRafId = null;
  }
}

function getSharedResizeObserver(): ResizeObserver {
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = observerTargets.get(entry.target);
        if (target) {
          scheduleTableMetricSync(target);
        }
      }
    });
  }
  return sharedResizeObserver;
}

function supportsHoverCopy(): boolean {
  if (window.matchMedia('(hover: none)').matches) {
    return false;
  }
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

function getSkipCopyCols(table: HTMLTableElement): Set<number> {
  const skipCols = new Set<number>();
  const thead = table.tHead;
  if (!thead) {
    return skipCols;
  }
  for (const row of Array.from(thead.rows)) {
    for (let colIndex = 0; colIndex < row.cells.length; colIndex += 1) {
      const cell = row.cells[colIndex];
      const label = (cell?.textContent ?? '').trim().toLowerCase();
      if (SKIP_COPY_HEADERS.has(label)) {
        skipCols.add(colIndex);
      }
    }
  }
  return skipCols;
}

function findCopyableAnchor(
  target: EventTarget | null,
  scroller: HTMLDivElement,
): HTMLAnchorElement | null {
  if (!(target instanceof Element)) {
    return null;
  }
  const anchor = target.closest('a');
  if (!(anchor instanceof HTMLAnchorElement)) {
    return null;
  }
  const cell = anchor.closest('td');
  if (!(cell instanceof HTMLTableCellElement) || !cell.closest('tbody')) {
    return null;
  }
  const table = cell.closest('table');
  if (!(table instanceof HTMLTableElement) || !scroller.contains(table)) {
    return null;
  }
  if (getSkipCopyCols(table).has(cell.cellIndex)) {
    return null;
  }
  const rawHref = anchor.getAttribute('href');
  if (!rawHref || rawHref.startsWith('#')) {
    return null;
  }
  if (anchor.querySelector('img, svg') !== null) {
    return null;
  }
  const label = (anchor.textContent ?? '').trim().toLowerCase();
  if (SKIP_COPY_LABELS.has(label)) {
    return null;
  }
  return anchor;
}

function TableShell(props: ComponentProps<'table'>) {
  const shellRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const activeAnchorRef = useRef<HTMLAnchorElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const [activeCopy, setActiveCopy] = useState<ActiveCopyTarget | null>(null);
  const [copied, setCopied] = useState(false);

  const cancelHide = () => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const hideImmediate = () => {
    cancelHide();
    activeAnchorRef.current = null;
    setActiveCopy(null);
    setCopied(false);
  };

  const scheduleHide = () => {
    cancelHide();
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      activeAnchorRef.current = null;
      setActiveCopy(null);
      setCopied(false);
    }, COPY_HIDE_DELAY_MS);
  };

  const showCopyForAnchor = (anchor: HTMLAnchorElement) => {
    const shell = shellRef.current;
    if (!shell) {
      return;
    }
    const shellRect = shell.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    if (
      anchorRect.bottom <= shellRect.top ||
      anchorRect.top >= shellRect.bottom ||
      anchorRect.right <= shellRect.left ||
      anchorRect.left >= shellRect.right
    ) {
      hideImmediate();
      return;
    }

    const maxLeft = Math.max(shellRect.width - COPY_BUTTON_SIZE - 4, 4);
    const left = Math.min(Math.max(anchorRect.right - shellRect.left + COPY_BUTTON_GAP, 4), maxLeft);
    const halfBtn = COPY_BUTTON_SIZE / 2;
    const top = Math.min(
      Math.max(anchorRect.top - shellRect.top + anchorRect.height / 2, halfBtn + 2),
      Math.max(shellRect.height - halfBtn - 2, halfBtn + 2),
    );
    const href = anchor.href || anchor.getAttribute('href') || '';

    if (activeAnchorRef.current !== anchor) {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      setCopied(false);
    }
    activeAnchorRef.current = anchor;
    setActiveCopy({ href, left, top });
  };

  const handleLinkActivate = (event: React.MouseEvent<HTMLDivElement> | React.FocusEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current;
    if (!scroller || !supportsHoverCopy()) {
      return;
    }
    const anchor = findCopyableAnchor(event.target, scroller);
    if (!anchor) {
      return;
    }
    cancelHide();
    showCopyForAnchor(anchor);
  };

  const handleScrollerMouseOut = (event: React.MouseEvent<HTMLDivElement>) => {
    const currentAnchor = activeAnchorRef.current;
    if (!currentAnchor || !(event.target instanceof Element)) {
      return;
    }
    if (event.target.closest('a') !== currentAnchor) {
      return;
    }
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof Node &&
      (currentAnchor.contains(nextTarget) || copyBtnRef.current?.contains(nextTarget))
    ) {
      return;
    }
    scheduleHide();
  };

  const handleShellBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!activeAnchorRef.current) {
      return;
    }
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && shellRef.current?.contains(nextTarget)) {
      return;
    }
    hideImmediate();
  };

  const handleCopy = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const targetUrl = activeCopy?.href ?? '';
    if (!targetUrl || !navigator.clipboard?.writeText) {
      return;
    }
    navigator.clipboard
      .writeText(targetUrl)
      .then(() => {
        setCopied(true);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => {
          copiedTimerRef.current = null;
          setCopied(false);
        }, COPY_RESET_DELAY_MS);
      })
      .catch((err) => {
        console.error('Failed to copy link:', err);
      });
  };

  useEffect(() => {
    const shell = shellRef.current;
    const scroller = scrollerRef.current;
    if (!shell || !scroller) {
      return;
    }

    const metricTarget: TableMetricTarget = { shell, scroller };
    scheduleTableMetricSync(metricTarget);
    const observer = getSharedResizeObserver();
    observerTargets.set(scroller, metricTarget);
    observer.observe(scroller);
    const thead = scroller.querySelector('thead');
    if (thead) {
      observerTargets.set(thead, metricTarget);
      observer.observe(thead);
    }

    return () => {
      cancelTableMetricSync(metricTarget);
      observer.unobserve(scroller);
      observerTargets.delete(scroller);
      if (thead) {
        observer.unobserve(thead);
        observerTargets.delete(thead);
      }
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
      }
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  return (
    <div
      ref={shellRef}
      className="table-shell"
      onMouseLeave={() => {
        if (activeAnchorRef.current) {
          scheduleHide();
        }
      }}
      onBlur={handleShellBlur}
    >
      <div
        ref={scrollerRef}
        className="table-responsive-fallback"
        onMouseOver={handleLinkActivate}
        onMouseOut={handleScrollerMouseOut}
        onFocus={handleLinkActivate}
        onScroll={() => {
          if (activeAnchorRef.current) {
            hideImmediate();
          }
        }}
      >
        <table {...props} />
      </div>
      {activeCopy ? (
        <button
          ref={copyBtnRef}
          type="button"
          className={clsx('table-copy-btn', copied && 'copied')}
          style={{
            left: `${activeCopy.left}px`,
            top: `${activeCopy.top}px`,
            marginLeft: 0,
            opacity: 1,
            pointerEvents: 'auto',
            transform: 'translateY(-50%) scale(1)',
          }}
          title={copied ? 'Copied link' : 'Copy link'}
          aria-label={copied ? 'Copied link' : 'Copy link'}
          onMouseEnter={cancelHide}
          onMouseLeave={scheduleHide}
          onClick={handleCopy}
        />
      ) : null}
    </div>
  );
}

const MDXComponents = {
  Head,
  details: MDXDetails, // For MD mode support, see https://github.com/facebook/docusaurus/issues/9092#issuecomment-1602902274
  Details: MDXDetails,
  code: MDXCode,
  a: MDXA,
  pre: MDXPre,
  ul: MDXUl,
  li: MDXLi,
  img: MDXImg,
  h1: (props: ComponentProps<'h1'>) => <MDXHeading as="h1" {...props} />,
  h2: (props: ComponentProps<'h2'>) => <MDXHeading as="h2" {...props} />,
  h3: (props: ComponentProps<'h3'>) => <MDXHeading as="h3" {...props} />,
  h4: (props: ComponentProps<'h4'>) => <MDXHeading as="h4" {...props} />,
  h5: (props: ComponentProps<'h5'>) => <MDXHeading as="h5" {...props} />,
  h6: (props: ComponentProps<'h6'>) => <MDXHeading as="h6" {...props} />,
  table: (props: ComponentProps<'table'>) => <TableShell {...props} />,
  admonition: Admonition,
};

export default MDXComponents;
