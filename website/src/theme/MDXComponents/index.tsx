import React, {type ComponentProps, type ReactNode, useEffect, useRef} from 'react';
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
import Mermaid from '@theme/Mermaid';

import type {MDXComponentsObject} from '@theme/MDXComponents';

/**
 * Extracts plain text recursively from a React node tree for row metadata indexing.
 */
function getNodeText(node: ReactNode): string {
  if (node === null || node === undefined || node === true || node === false) {
    return '';
  }
  if (Array.isArray(node)) {
    return node.map(getNodeText).join('');
  }
  if (React.isValidElement(node)) {
    // SAFETY: Dynamic React element props inspection
    return getNodeText((node.props as any)?.children);
  }
  return String(node);
}

/**
 * Attaches contextual metadata from sibling columns into hidden screen-reader spans within each table cell.
 * Enables Algolia search crawlers to associate isolated values (such as codenames or package IDs) with parent row context.
 */
function enhanceTableChildren(children: ReactNode): ReactNode {
  try {
    const childrenArray = React.Children.toArray(children);
    let headers: string[] = [];

    // Extract table column headers from <thead>
    childrenArray.forEach((child) => {
      if (React.isValidElement(child) && child.type === 'thead') {
        // SAFETY: Dynamic React element props inspection
        const theadChildren = React.Children.toArray((child.props as any)?.children);
        theadChildren.forEach((tr) => {
          if (React.isValidElement(tr) && tr.type === 'tr') {
            // SAFETY: Dynamic React element props inspection
            const thList = React.Children.toArray((tr.props as any)?.children);
            headers = thList.map((th) => getNodeText(th).trim());
          }
        });
      }
    });

    if (headers.length === 0) {
      return children;
    }

    // Process <tbody> rows to attach cross-column context
    return childrenArray.map((child) => {
      if (!React.isValidElement(child) || child.type !== 'tbody') {
        return child;
      }

      // SAFETY: Dynamic React element props inspection
      const rows = React.Children.toArray((child.props as any)?.children);
      const enhancedRows = rows.map((tr) => {
        if (!React.isValidElement(tr) || tr.type !== 'tr') {
          return tr;
        }

        // SAFETY: Dynamic React element props inspection
        const cells = React.Children.toArray((tr.props as any)?.children);
        if (cells.length === 0) {
          return tr;
        }

        // Extract cleaned text representation of each cell in the row
        const cellTexts = cells.map((cell) => getNodeText(cell).trim().replace(/\s+/g, ' '));

        const enhancedCells = cells.map((cell, index) => {
          if (!React.isValidElement(cell) || (cell.type !== 'td' && cell.type !== 'th')) {
            return cell;
          }

          // Build context string from all sibling cells in the same row
          const otherContextParts: string[] = [];
          cellTexts.forEach((text, i) => {
            if (i !== index && text && headers[i]) {
              const cleanHeader = headers[i].replace(/\s*\/\s*/g, '/');
              otherContextParts.push(`${cleanHeader}: ${text}`);
            }
          });

          if (otherContextParts.length === 0) {
            return cell;
          }

          const contextStr = otherContextParts.join(' — ');
          // SAFETY: Dynamic React element props inspection
          const existingChildren = (cell.props as any)?.children;

          return React.cloneElement(cell, {}, [
            existingChildren,
            <span key="algolia-ctx" className="algolia-search-context sr-only" aria-hidden="true">
              {` (${contextStr})`}
            </span>,
          ]);
        });

        return React.cloneElement(tr, {}, enhancedCells);
      });

      return React.cloneElement(child, {}, enhancedRows);
    });
  } catch {
    return children;
  }
}

function TableShell(props: ComponentProps<'table'>) {
  const shellRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);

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
    const observer = new ResizeObserver(syncMetrics);
    observer.observe(scroller);
    const thead = scroller.querySelector('thead');
    if (thead) {
      observer.observe(thead);
    }
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={shellRef} className="table-shell">
      <div ref={scrollerRef} className="table-responsive-fallback">
        <table {...props}>{enhanceTableChildren(props.children)}</table>
      </div>
    </div>
  );
}

const MDXComponents: MDXComponentsObject = {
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
  mermaid: Mermaid,
};

export default MDXComponents;
