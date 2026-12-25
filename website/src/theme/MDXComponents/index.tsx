import React, { type ComponentProps, type ReactNode, useEffect, useMemo, useRef } from 'react';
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
import { TableCopyAllowedContext } from './TableContext';

const SKIP_COPY_HEADERS = new Set(['description', 'notes', 'details']);

function getNodeText(node: ReactNode): string {
  if (node === null || node === undefined || node === true || node === false) {
    return '';
  }
  if (Array.isArray(node)) {
    return node.map(getNodeText).join('');
  }
  if (React.isValidElement<{ children?: ReactNode }>(node)) {
    return getNodeText(node.props.children);
  }
  return String(node);
}

/** Provides table-link copy eligibility to descendant anchors without adding DOM nodes. */
function attachCopyContext(children: ReactNode): ReactNode {
  const sections = React.Children.toArray(children);
  const skipCols = new Set<number>();

  for (const section of sections) {
    if (!React.isValidElement<{ children?: ReactNode }>(section) || section.type !== 'thead') {
      continue;
    }
    const rows = React.Children.toArray(section.props.children);
    for (const row of rows) {
      if (!React.isValidElement<{ children?: ReactNode }>(row) || row.type !== 'tr') {
        continue;
      }
      const headers = React.Children.toArray(row.props.children);
      headers.forEach((cell, colIndex) => {
        const label = getNodeText(cell).trim().toLowerCase();
        if (SKIP_COPY_HEADERS.has(label)) {
          skipCols.add(colIndex);
        }
      });
    }
  }

  return sections.map((section) => {
    if (!React.isValidElement<{ children?: ReactNode }>(section) || section.type !== 'tbody') {
      return section;
    }
    const rows = React.Children.toArray(section.props.children).map((row) => {
      if (!React.isValidElement<{ children?: ReactNode }>(row) || row.type !== 'tr') {
        return row;
      }
      const cells = React.Children.toArray(row.props.children).map((cell, colIndex) => {
        if (!React.isValidElement<{ children?: ReactNode }>(cell) || cell.type !== 'td') {
          return cell;
        }
        const allowCopy = !skipCols.has(colIndex);
        return React.cloneElement(
          cell,
          {},
          <TableCopyAllowedContext.Provider value={allowCopy}>
            {cell.props.children}
          </TableCopyAllowedContext.Provider>,
        );
      });
      return React.cloneElement(row, {}, cells);
    });
    return React.cloneElement(section, {}, rows);
  });
}

const observerCallbacks = new WeakMap<Element, () => void>();
let sharedResizeObserver: ResizeObserver | null = null;

function getSharedResizeObserver(): ResizeObserver {
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      const seen = new Set<() => void>();
      for (const entry of entries) {
        const cb = observerCallbacks.get(entry.target);
        if (cb && !seen.has(cb)) {
          seen.add(cb);
          cb();
        }
      }
    });
  }
  return sharedResizeObserver;
}

function TableShell(props: ComponentProps<'table'>) {
  const shellRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableChildren = useMemo(() => attachCopyContext(props.children), [props.children]);

  useEffect(() => {
    const shell = shellRef.current;
    const scroller = scrollerRef.current;
    if (!shell || !scroller) {
      return;
    }

    const syncMetrics = () => {
      const thead = scroller.querySelector('thead');
      const headH = thead ? thead.getBoundingClientRect().height : 0;
      const gutterW = scroller.offsetWidth - scroller.clientWidth;
      const hasVScroll = scroller.scrollHeight > scroller.clientHeight + 1;
      if (headH > 0) {
        shell.style.setProperty('--table-head-h', `${headH}px`);
      }
      if (hasVScroll && gutterW > 0 && headH > 0) {
        shell.style.setProperty('--table-gutter-w', `${gutterW + 1}px`);
        shell.dataset.vscroll = 'true';
      } else {
        shell.dataset.vscroll = 'false';
      }
    };

    syncMetrics();
    const observer = getSharedResizeObserver();
    observerCallbacks.set(scroller, syncMetrics);
    observer.observe(scroller);
    const thead = scroller.querySelector('thead');
    if (thead) {
      observerCallbacks.set(thead, syncMetrics);
      observer.observe(thead);
    }

    return () => {
      observer.unobserve(scroller);
      observerCallbacks.delete(scroller);
      if (thead) {
        observer.unobserve(thead);
        observerCallbacks.delete(thead);
      }
    };
  }, []);

  return (
    <div ref={shellRef} className="table-shell">
      <div ref={scrollerRef} className="table-responsive-fallback">
        <table {...props}>{tableChildren}</table>
      </div>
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
