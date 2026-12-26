import React, { useEffect, useState } from 'react';
import clsx from 'clsx';
import { resolvePinnedFolder, usePinnedAccessories, usePinnedDevice } from '../utils/usePinnedDevice';
import styles from './DeviceCatalogFilter.module.css';

function isRowPinned(
  row: HTMLTableRowElement,
  hasModelCol: boolean,
  isPhoneTable: boolean,
  pinnedDevices: string[],
  isAccessoryPinned: (modelId: string) => boolean,
): boolean {
  if (isPhoneTable) {
    const smallEl = row.querySelector('td:first-child small');
    if (!smallEl) return false;
    const rawCode = (smallEl.textContent || '').split('/')[0]?.trim().toLowerCase() ?? '';
    if (!rawCode) return false;
    if (pinnedDevices.includes(rawCode)) return true;
    const folder = resolvePinnedFolder(rawCode);
    return Boolean(folder && pinnedDevices.includes(folder) && resolvePinnedFolder(rawCode) === folder);
  }

  if (hasModelCol) {
    const modelCell = row.querySelector('td:nth-child(2)');
    if (!modelCell) return false;
    const tokens = (modelCell.textContent || '').split('/').map((part) => part.trim().split(/\s+/)[0]?.toUpperCase() ?? '');
    return tokens.some((token) => token.length > 0 && isAccessoryPinned(token));
  }

  return false;
}

export default function DeviceCatalogFilter(): React.JSX.Element {
  const { pinnedDevices } = usePinnedDevice();
  const { pinnedAccessories, isAccessoryPinned } = usePinnedAccessories();
  const [query, setQuery] = useState('');
  const [myDevicesOnly, setMyDevicesOnly] = useState(false);
  const [matchCount, setMatchCount] = useState<number | null>(null);

  const totalPinned = pinnedDevices.length + pinnedAccessories.length;
  const normalizedQuery = query.trim().toLowerCase();
  const hasFilters = normalizedQuery.length > 0 || myDevicesOnly;

  useEffect(() => {
    if (totalPinned === 0 && myDevicesOnly) {
      setMyDevicesOnly(false);
    }
  }, [totalPinned, myDevicesOnly]);

  // Mutate DOM attributes instead of React children so MDX catalog tables stay intact.
  useEffect(() => {
    const root = document.querySelector('.theme-doc-markdown');
    if (!root) return;

    const shells = Array.from(root.querySelectorAll<HTMLElement>('.table-shell'));
    const headingsH3 = Array.from(root.querySelectorAll<HTMLElement>('h3'));
    const headingsH2 = Array.from(root.querySelectorAll<HTMLElement>('h2'));
    let count = 0;

    for (const shell of shells) {
      const table = shell.querySelector('table');
      if (!table) continue;

      const headers = Array.from(table.querySelectorAll('thead th')).map((th) =>
        (th.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase(),
      );
      const isPhoneTable = headers.includes('ota changelog') || headers.includes('factory firmware');
      const hasModelCol = headers[1] === 'model';
      const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody tr'));
      let visibleInTable = 0;

      for (const row of rows) {
        const pinned = isRowPinned(row, hasModelCol, isPhoneTable, pinnedDevices, isAccessoryPinned);
        if (pinned) {
          row.setAttribute('data-cat-pinned', 'true');
        } else {
          row.removeAttribute('data-cat-pinned');
        }

        const text = (row.textContent || '').toLowerCase();
        const matchesQuery = !normalizedQuery || text.includes(normalizedQuery);
        const matchesPin = !myDevicesOnly || pinned;
        const visible = !hasFilters || (matchesQuery && matchesPin);

        if (visible) {
          row.removeAttribute('data-cat-hidden');
          visibleInTable++;
          count++;
        } else {
          row.setAttribute('data-cat-hidden', 'true');
        }
      }

      if (hasFilters && visibleInTable === 0) {
        shell.setAttribute('data-cat-hidden', 'true');
      } else {
        shell.removeAttribute('data-cat-hidden');
      }

      let prev = shell.previousElementSibling;
      while (prev && prev.tagName !== 'H3' && prev.tagName !== 'H2') {
        prev = prev.previousElementSibling;
      }
      if (prev && prev.tagName === 'H3') {
        if (hasFilters && visibleInTable === 0) {
          prev.setAttribute('data-cat-hidden', 'true');
        } else {
          prev.removeAttribute('data-cat-hidden');
        }
      }
    }

    for (const h2 of headingsH2) {
      if (!hasFilters) {
        h2.removeAttribute('data-cat-hidden');
        continue;
      }
      let next = h2.nextElementSibling;
      let anyVisible = false;
      while (next && next.tagName !== 'H2') {
        if (next.tagName === 'H3' && !next.hasAttribute('data-cat-hidden')) {
          anyVisible = true;
          break;
        }
        next = next.nextElementSibling;
      }
      if (anyVisible) {
        h2.removeAttribute('data-cat-hidden');
      } else {
        h2.setAttribute('data-cat-hidden', 'true');
      }
    }

    setMatchCount(hasFilters ? count : null);

    return () => {
      for (const shell of shells) {
        shell.removeAttribute('data-cat-hidden');
        shell.querySelectorAll('tbody tr').forEach((row) => {
          row.removeAttribute('data-cat-hidden');
          row.removeAttribute('data-cat-pinned');
        });
      }
      headingsH3.forEach((h) => h.removeAttribute('data-cat-hidden'));
      headingsH2.forEach((h) => h.removeAttribute('data-cat-hidden'));
    };
  }, [hasFilters, isAccessoryPinned, myDevicesOnly, normalizedQuery, pinnedDevices]);

  const resetFilters = () => {
    setQuery('');
    setMyDevicesOnly(false);
  };

  return (
    <section className={styles.filterBar} aria-label="Filter device catalog">
      <div className={styles.topRow}>
        <div className={styles.searchWrap}>
          <svg
            className={styles.searchIcon}
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by device, codename, or model..."
            aria-label="Filter by device, codename, or model"
            className={styles.searchInput}
          />
        </div>
        {totalPinned > 0 && (
          <button
            type="button"
            className={clsx(styles.chip, myDevicesOnly && styles.pinChipActive)}
            onClick={() => setMyDevicesOnly((prev) => !prev)}
            aria-pressed={myDevicesOnly}
          >
            My Devices ({totalPinned})
          </button>
        )}
        {hasFilters && (
          <button type="button" className={styles.resetBtn} onClick={resetFilters}>
            Reset
          </button>
        )}
      </div>
      {matchCount !== null && (
        <div className={styles.statusRow} role="status" aria-live="polite">
          <span>
            {matchCount === 0
              ? 'No devices match this filter.'
              : `Showing ${matchCount} matching ${matchCount === 1 ? 'entry' : 'entries'}.`}
          </span>
        </div>
      )}
    </section>
  );
}
