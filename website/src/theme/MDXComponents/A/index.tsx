import React, { type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import { useAnchorTargetClassName } from '@docusaurus/theme-common';
import type { Props } from '@theme/MDXComponents/A';
import { TableCopyAllowedContext } from '../TableContext';

const SKIP_COPY_LABELS = new Set(['repo', 'source', 'github']);

function containsMedia(node: ReactNode): boolean {
  if (node === null || node === undefined || node === false || node === true) {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some(containsMedia);
  }
  if (React.isValidElement<{ children?: ReactNode }>(node)) {
    if (node.type === 'img' || node.type === 'svg') {
      return true;
    }
    return containsMedia(node.props.children);
  }
  return false;
}

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || node === false || node === true) {
    return '';
  }
  if (Array.isArray(node)) {
    return node.map(extractText).join('');
  }
  if (React.isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return String(node);
}

function isPlainCopyableLink(href: string | undefined, children: ReactNode): boolean {
  if (!href || href.startsWith('#')) {
    return false;
  }
  if (containsMedia(children)) {
    return false;
  }
  const text = extractText(children).trim().toLowerCase();
  if (SKIP_COPY_LABELS.has(text)) {
    return false;
  }
  return true;
}

export default function MDXA(props: Props): ReactNode {
  // MDX Footnotes have ids such as <a id="user-content-fn-1-953011" ...>
  const anchorTargetClassName = useAnchorTargetClassName(props.id);
  const allowTableCopy = useContext(TableCopyAllowedContext);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!allowTableCopy || !isPlainCopyableLink(props.href, props.children)) {
    return <Link {...props} className={clsx(anchorTargetClassName, props.className)} />;
  }

  const handleCopy = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const targetUrl = anchorRef.current?.href || props.href || '';
    if (!targetUrl || !navigator.clipboard?.writeText) return;
    navigator.clipboard
      .writeText(targetUrl)
      .then(() => {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 2000);
      })
      .catch((err) => {
        console.error('Failed to copy link:', err);
      });
  };

  return (
    <span className="table-copy-wrapper">
      <Link
        {...props}
        ref={anchorRef}
        className={clsx(anchorTargetClassName, props.className)}
      />
      <button
        type="button"
        className={clsx('table-copy-btn', copied && 'copied')}
        title={copied ? 'Copied link' : 'Copy link'}
        aria-label={copied ? 'Copied link' : 'Copy link'}
        onClick={handleCopy}
      />
    </span>
  );
}
