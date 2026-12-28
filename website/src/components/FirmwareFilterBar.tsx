import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import Link from '@docusaurus/Link';
import clsx from 'clsx';
import firmwareRaw from '../data/firmware-index.json';
import devicesRaw from '../data/devices-metadata.json';
import { usePinnedDevice } from '../utils/usePinnedDevice';
import CustomSelect, { type CustomSelectOption } from './CustomSelect';
import styles from './FirmwareFilterBar.module.css';

interface FirmwareLink {
  label: string;
  url: string;
}

interface FirmwareBuild {
  osVersion: string;
  osMajor: string;
  buildTag: string;
  changelogPath: string | null;
  regions: string[];
  hasFullOta: boolean;
  fullLinks: FirmwareLink[];
  deltaCount: number;
  releaseUrl: string | null;
}

interface FirmwareDevice {
  folder: string;
  name: string;
  builds: FirmwareBuild[];
}

interface FirmwareIndexPayload {
  generatedAt: string;
  devices: FirmwareDevice[];
}

interface DeviceBrandEntry {
  codename: string;
  folder?: string;
  brand: string;
}

type RegionFilter = 'ALL' | 'GLO' | 'EEA' | 'IND';
type ReleaseTypeFilter = 'all' | 'stable' | 'beta';

// SAFETY: Generated and validated by scripts/parse-firmware.js before build.
const firmwareIndex = firmwareRaw as FirmwareIndexPayload;
// SAFETY: Generated and validated by scripts/parse-devices.js before build.
const devicesMetadata = devicesRaw as DeviceBrandEntry[];

const REGIONS: RegionFilter[] = ['ALL', 'GLO', 'EEA', 'IND'];

function compareOsMajorDesc(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  const maxLen = Math.max(pa.length, pb.length);
  for (let i = 0; i < maxLen; i++) {
    const na = Number.isNaN(pa[i]) ? 0 : (pa[i] ?? 0);
    const nb = Number.isNaN(pb[i]) ? 0 : (pb[i] ?? 0);
    if (na !== nb) return nb - na;
  }
  return b.localeCompare(a);
}

const TOTAL_BUILDS = firmwareIndex.devices.reduce((sum, d) => sum + d.builds.length, 0);
const DEVICE_FOLDER_SET = new Set(firmwareIndex.devices.map((d) => d.folder));

const BRAND_GROUPS = new Map<string, string[]>([
  [
    'Nothing',
    Array.from(
      new Set(
        devicesMetadata
          .filter((d) => d.brand === 'Nothing')
          .map((d) => (d.folder || d.codename).toLowerCase()),
      ),
    ),
  ],
  [
    'CMF by Nothing',
    Array.from(
      new Set(
        devicesMetadata
          .filter((d) => d.brand === 'CMF')
          .map((d) => (d.folder || d.codename).toLowerCase()),
      ),
    ),
  ],
]);

interface CachedDeviceDom {
  folder: string;
  details: HTMLDetailsElement;
  summary: HTMLElement | null;
  rows: Element[];
}

interface CachedBrandGroupDom {
  heading: HTMLHeadingElement;
  groupFolders: string[];
  originalList: HTMLDetailsElement[];
}

interface FirmwareDomCache {
  root: Element;
  devices: CachedDeviceDom[];
  brandGroups: CachedBrandGroupDom[];
}

function setBooleanAttribute(el: Element, attr: string, enabled: boolean): void {
  if (enabled) {
    if (el.getAttribute(attr) !== 'true') {
      el.setAttribute(attr, 'true');
    }
  } else if (el.hasAttribute(attr)) {
    el.removeAttribute(attr);
  }
}

function setDetailsOpen(detailsEl: HTMLDetailsElement, summary: HTMLElement | null, shouldOpen: boolean): void {
  const isOpen = detailsEl.open && detailsEl.getAttribute('data-collapsed') !== 'true';
  if (isOpen === shouldOpen) return;
  if (summary) {
    summary.click();
  } else {
    detailsEl.open = shouldOpen;
  }
}

function buildFirmwareDomCache(root: Element): FirmwareDomCache {
  const devices: CachedDeviceDom[] = [];
  const detailsList = Array.from(root.querySelectorAll('details[id]'));
  for (const el of detailsList) {
    if (!(el instanceof HTMLDetailsElement)) continue;
    const folder = el.id.toLowerCase();
    if (!DEVICE_FOLDER_SET.has(folder)) continue;

    const table = el.querySelector('table');
    if (table) {
      setBooleanAttribute(table, 'data-fw-table', true);
    }
    const rows = table ? Array.from(table.querySelectorAll('tbody tr')) : [];
    const summary = el.querySelector('summary');
    devices.push({ folder, details: el, summary, rows });
  }

  const brandGroups: CachedBrandGroupDom[] = [];
  const headings = Array.from(root.querySelectorAll('h3'));
  for (const h3 of headings) {
    const headingText = (h3.textContent || '').replace(/\u200b/g, '').trim();
    const groupFolders = BRAND_GROUPS.get(headingText);
    if (!groupFolders) continue;

    const originalList: HTMLDetailsElement[] = [];
    let sibling = h3.nextElementSibling;
    while (sibling && sibling.tagName !== 'H2' && sibling.tagName !== 'H3') {
      if (sibling instanceof HTMLDetailsElement && DEVICE_FOLDER_SET.has(sibling.id.toLowerCase())) {
        originalList.push(sibling);
      }
      sibling = sibling.nextElementSibling;
    }
    brandGroups.push({ heading: h3, groupFolders, originalList });
  }

  return { root, devices, brandGroups };
}

function isBetaBuild(osVersion: string): boolean {
  return /\b(obt|beta|dev|preview)\b/i.test(osVersion);
}

export default function FirmwareFilterBar(): React.JSX.Element {
  const { pinnedFolders, isFolderPinned, togglePinnedDevice, clearPinnedDevices } = usePinnedDevice();
  const [selectedDevice, setSelectedDevice] = useState<string>('all');
  const [selectedOs, setSelectedOs] = useState<string>('all');
  const [releaseType, setReleaseType] = useState<ReleaseTypeFilter>('all');
  const [selectedRegion, setSelectedRegion] = useState<RegionFilter>('ALL');
  const [fullOtaOnly, setFullOtaOnly] = useState<boolean>(false);
  const [myDevicesOnly, setMyDevicesOnly] = useState<boolean>(false);
  const [query, setQuery] = useState<string>('');
  const deferredQuery = useDeferredValue(query);
  const domCacheRef = useRef<FirmwareDomCache | null>(null);

  const buildHaystacks = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const dev of firmwareIndex.devices) {
      map.set(
        dev.folder,
        dev.builds.map((b) =>
          [
            dev.name,
            dev.folder,
            b.osVersion,
            b.buildTag,
            b.regions.join(' '),
            b.fullLinks.map((l) => l.label).join(' '),
          ]
            .join(' ')
            .toLowerCase(),
        ),
      );
    }
    return map;
  }, []);

  const pinnedDevicesInfo = useMemo(
    () => firmwareIndex.devices.filter((d) => isFolderPinned(d.folder)),
    [isFolderPinned],
  );

  const osVersions = useMemo(() => {
    const set = new Set<string>();
    for (const dev of firmwareIndex.devices) {
      if (selectedDevice !== 'all' && dev.folder !== selectedDevice) continue;
      for (const b of dev.builds) {
        if (b.osMajor) set.add(b.osMajor);
      }
    }
    return Array.from(set).sort(compareOsMajorDesc);
  }, [selectedDevice]);

  useEffect(() => {
    if (selectedOs !== 'all' && !osVersions.includes(selectedOs)) {
      setSelectedOs('all');
    }
  }, [osVersions, selectedOs]);

  const availableRegions = useMemo<RegionFilter[]>(() => {
    if (selectedDevice === 'all') return [];
    const dev = firmwareIndex.devices.find((d) => d.folder === selectedDevice);
    if (!dev) return [];
    const found = new Set<RegionFilter>();
    for (const b of dev.builds) {
      for (const r of b.regions) {
        if (r === 'GLO' || r === 'EEA' || r === 'IND') found.add(r);
      }
    }
    if (found.size === 0) return [];
    return REGIONS.filter((r) => r === 'ALL' || found.has(r));
  }, [selectedDevice]);

  useEffect(() => {
    if (selectedRegion !== 'ALL' && !availableRegions.includes(selectedRegion)) {
      setSelectedRegion('ALL');
    }
  }, [availableRegions, selectedRegion]);

  useEffect(() => {
    if (pinnedDevicesInfo.length === 0 && myDevicesOnly) {
      setMyDevicesOnly(false);
    }
  }, [pinnedDevicesInfo.length, myDevicesOnly]);

  const hasFilters =
    selectedDevice !== 'all' ||
    selectedOs !== 'all' ||
    releaseType !== 'all' ||
    selectedRegion !== 'ALL' ||
    fullOtaOnly ||
    myDevicesOnly ||
    deferredQuery.trim().length > 0;

  const { matchBuilds, matchDevices, deviceMatchMap } = useMemo(() => {
    const normalizedQuery = deferredQuery.trim().toLowerCase();
    const map = new Map<string, Set<number>>();
    let builds = 0;
    let devices = 0;

    for (const dev of firmwareIndex.devices) {
      if (selectedDevice !== 'all' && dev.folder !== selectedDevice) continue;
      if (myDevicesOnly && !isFolderPinned(dev.folder)) continue;
      const matchingIndices = new Set<number>();
      const devHaystacks = normalizedQuery ? buildHaystacks.get(dev.folder) : undefined;

      dev.builds.forEach((b, idx) => {
        if (selectedOs !== 'all' && b.osMajor !== selectedOs) return;
        if (releaseType === 'stable' && isBetaBuild(b.osVersion)) return;
        if (releaseType === 'beta' && !isBetaBuild(b.osVersion)) return;
        if (selectedRegion !== 'ALL' && !b.regions.includes(selectedRegion)) return;
        if (fullOtaOnly && !b.hasFullOta) return;
        if (normalizedQuery) {
          const haystack = devHaystacks?.[idx] ?? '';
          if (!haystack.includes(normalizedQuery)) return;
        }
        matchingIndices.add(idx);
      });

      if (matchingIndices.size > 0) {
        map.set(dev.folder, matchingIndices);
        builds += matchingIndices.size;
        devices++;
      }
    }

    return { matchBuilds: builds, matchDevices: devices, deviceMatchMap: map };
  }, [
    selectedDevice,
    selectedOs,
    releaseType,
    selectedRegion,
    fullOtaOnly,
    myDevicesOnly,
    isFolderPinned,
    deferredQuery,
    buildHaystacks,
  ]);

  // Mutate DOM attributes instead of React children so MDX tables stay intact.
  useEffect(() => {
    let cache = domCacheRef.current;
    if (!cache || !cache.root.isConnected) {
      const root = document.querySelector('.theme-doc-markdown');
      if (!root) return;
      cache = buildFirmwareDomCache(root);
      domCacheRef.current = cache;
    }

    const rawHash = window.location.hash ? decodeURIComponent(window.location.hash.slice(1)).toLowerCase() : '';
    const hasHashDevice = Boolean(rawHash && DEVICE_FOLDER_SET.has(rawHash));

    for (const entry of cache.devices) {
      const { folder, details, summary, rows } = entry;
      const allowedRows = deviceMatchMap.get(folder);

      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        setBooleanAttribute(rows[rowIndex], 'data-fw-hidden', hasFilters && !allowedRows?.has(rowIndex));
      }

      const isPinned = isFolderPinned(folder);
      setBooleanAttribute(details, 'data-fw-pinned', isPinned);

      const hashTargetsOtherDevice = hasHashDevice && rawHash !== folder;

      if (hasFilters) {
        const isMatched = deviceMatchMap.has(folder);
        setBooleanAttribute(details, 'data-fw-hidden', !isMatched);
        setDetailsOpen(details, summary, isMatched);
      } else {
        setBooleanAttribute(details, 'data-fw-hidden', false);
        if (isPinned && pinnedFolders.length === 1 && !hashTargetsOtherDevice) {
          setDetailsOpen(details, summary, true);
        }
      }
    }

    for (const group of cache.brandGroups) {
      const { heading, groupFolders, originalList } = group;
      const pinnedInGroup = originalList.filter((d) => isFolderPinned(d.id.toLowerCase()));
      const unpinnedInGroup = originalList.filter((d) => !isFolderPinned(d.id.toLowerCase()));
      const orderedGroup = [...pinnedInGroup, ...unpinnedInGroup];

      let anchor: Element = heading;
      for (const detailEl of orderedGroup) {
        if (anchor.nextElementSibling !== detailEl) {
          anchor.after(detailEl);
        }
        anchor = detailEl;
      }

      const anyVisible = !hasFilters || groupFolders.some((f) => deviceMatchMap.has(f));
      setBooleanAttribute(heading, 'data-fw-hidden', !anyVisible);
    }
  }, [deviceMatchMap, hasFilters, isFolderPinned, pinnedFolders.length]);

  useEffect(() => {
    return () => {
      const cache = domCacheRef.current;
      if (!cache) return;
      for (const { heading, originalList } of cache.brandGroups) {
        if (!heading.isConnected) continue;
        let anchor: Element = heading;
        for (const detailEl of originalList) {
          if (detailEl.isConnected && anchor.nextElementSibling !== detailEl) {
            anchor.after(detailEl);
          }
          anchor = detailEl;
        }
      }
      domCacheRef.current = null;
    };
  }, []);

  const resetFilters = () => {
    setSelectedDevice('all');
    setSelectedOs('all');
    setReleaseType('all');
    setSelectedRegion('ALL');
    setFullOtaOnly(false);
    setMyDevicesOnly(false);
    setQuery('');
  };

  const isSelectedDevicePinned = selectedDevice !== 'all' && isFolderPinned(selectedDevice);
  const compareHref = selectedDevice !== 'all' ? `/compare?device=${selectedDevice}` : '/compare';

  const deviceOptions = useMemo<CustomSelectOption[]>(
    () => [
      { value: 'all', label: 'All devices' },
      ...firmwareIndex.devices.map((dev) => ({
        value: dev.folder,
        label: dev.name,
        badge: isFolderPinned(dev.folder) ? 'Pinned' : undefined,
      })),
    ],
    [isFolderPinned],
  );

  const osOptions = useMemo<CustomSelectOption[]>(
    () => [
      { value: 'all', label: 'All OS versions' },
      ...osVersions.map((ver) => ({
        value: ver,
        label: `Nothing OS ${ver}`,
      })),
    ],
    [osVersions],
  );

  return (
    <section className={styles.filterBar} aria-label="Filter firmware downloads">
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
            placeholder="Filter builds, OS, or keyword..."
            className={styles.searchInput}
            aria-label="Filter firmware builds"
          />
        </div>

        <CustomSelect
          value={selectedDevice}
          options={deviceOptions}
          onChange={(val) => {
            setSelectedDevice(val);
            if (val !== 'all') setMyDevicesOnly(false);
          }}
          ariaLabel="Filter by device"
          className={styles.selectWrap}
          triggerClassName={styles.selectTrigger}
        />

        <CustomSelect
          value={selectedOs}
          options={osOptions}
          onChange={setSelectedOs}
          ariaLabel="Filter by Nothing OS version"
          align="right"
          className={styles.selectWrapOs}
          triggerClassName={styles.selectTrigger}
        />

      </div>

      <div className={styles.controlsRow}>
        <div className={styles.regionGroup} role="group" aria-label="Filter by release type">
          <button
            type="button"
            onClick={() => {
              setReleaseType('all');
              setFullOtaOnly(false);
            }}
            className={clsx(styles.chip, releaseType === 'all' && !fullOtaOnly && styles.chipActive)}
            aria-pressed={releaseType === 'all' && !fullOtaOnly}
          >
            All Releases
          </button>
          <button
            type="button"
            onClick={() => setReleaseType((prev) => (prev === 'stable' ? 'all' : 'stable'))}
            className={clsx(styles.chip, releaseType === 'stable' && styles.chipActive)}
            aria-pressed={releaseType === 'stable'}
          >
            Stable
          </button>
          <button
            type="button"
            onClick={() => setReleaseType((prev) => (prev === 'beta' ? 'all' : 'beta'))}
            className={clsx(styles.chip, releaseType === 'beta' && styles.chipActive)}
            aria-pressed={releaseType === 'beta'}
          >
            Beta / OBT
          </button>
        </div>

        <button
          type="button"
          onClick={() => setFullOtaOnly((prev) => !prev)}
          className={clsx(styles.chip, fullOtaOnly && styles.chipActive)}
          aria-pressed={fullOtaOnly}
        >
          Full OTA
        </button>

        {availableRegions.length > 0 && (
          <div className={styles.regionGroup} role="group" aria-label="Filter legacy regional builds">
            {availableRegions.map((region) => (
              <button
                key={region}
                type="button"
                onClick={() => setSelectedRegion(region)}
                className={clsx(styles.chip, selectedRegion === region && styles.chipActive)}
                aria-pressed={selectedRegion === region}
              >
                {region === 'ALL' ? 'All Regions' : region}
              </button>
            ))}
          </div>
        )}

        {pinnedDevicesInfo.length === 1 && selectedDevice !== pinnedDevicesInfo[0].folder && (
          <span className={styles.pinnedSplitChip}>
            <button
              type="button"
              onClick={() => {
                setSelectedDevice(pinnedDevicesInfo[0].folder);
                setMyDevicesOnly(false);
              }}
              className={styles.pinnedSplitMain}
            >
              My Device: {pinnedDevicesInfo[0].name}
            </button>
            <button
              type="button"
              onClick={() => togglePinnedDevice(pinnedDevicesInfo[0].folder)}
              className={styles.pinnedSplitRemove}
              aria-label={`Unpin ${pinnedDevicesInfo[0].name}`}
              title={`Unpin ${pinnedDevicesInfo[0].name}`}
            >
              ×
            </button>
          </span>
        )}

        {pinnedDevicesInfo.length >= 2 && (
          <button
            type="button"
            onClick={() => {
              setSelectedDevice('all');
              setMyDevicesOnly((prev) => !prev);
            }}
            className={clsx(styles.chip, myDevicesOnly ? styles.pinChipActive : styles.pinnedShortcut)}
            aria-pressed={myDevicesOnly}
          >
            My Devices ({pinnedDevicesInfo.length})
          </button>
        )}

        {selectedDevice !== 'all' && (
          <button
            type="button"
            className={clsx(styles.chip, isSelectedDevicePinned && styles.pinChipActive)}
            onClick={() => togglePinnedDevice(selectedDevice)}
            aria-pressed={isSelectedDevicePinned}
            title={isSelectedDevicePinned ? 'Unpin device' : 'Pin as My Device'}
          >
            {isSelectedDevicePinned ? (
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 17v5" />
                <path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" />
                <path d="m2 2 20 20" />
                <path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 17v5" />
                <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
              </svg>
            )}
            <span>{isSelectedDevicePinned ? 'Unpin' : 'Pin'}</span>
          </button>
        )}

        <Link to={compareHref} className={styles.compareLink}>
          Upgrade path &amp; changes
        </Link>
      </div>

      {myDevicesOnly && pinnedDevicesInfo.length > 0 && (
        <div className={styles.pinnedManageRow} role="region" aria-label="Pinned devices">
          <span className={styles.pinnedManageLabel}>Pinned</span>
          <div className={styles.pinnedManageList}>
            {pinnedDevicesInfo.map((dev) => (
              <span key={dev.folder} className={styles.pinnedItemPill}>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedDevice(dev.folder);
                    setMyDevicesOnly(false);
                  }}
                  className={styles.pinnedItemName}
                  title={`Filter to ${dev.name}`}
                >
                  {dev.name}
                </button>
                <button
                  type="button"
                  onClick={() => togglePinnedDevice(dev.folder)}
                  className={styles.pinnedItemRemove}
                  aria-label={`Unpin ${dev.name}`}
                  title={`Unpin ${dev.name}`}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => {
              clearPinnedDevices();
              setMyDevicesOnly(false);
            }}
            className={styles.unpinAllBtn}
          >
            Unpin all
          </button>
        </div>
      )}

      <div className={styles.metaRow}>
        <span className={styles.matchText} aria-live="polite">
          {hasFilters
            ? `Showing ${matchBuilds} of ${TOTAL_BUILDS} builds across ${matchDevices} ${matchDevices === 1 ? 'device' : 'devices'}.`
            : `${TOTAL_BUILDS} indexed builds across ${firmwareIndex.devices.length} devices.`}
        </span>
        {hasFilters && (
          <button type="button" onClick={resetFilters} className={styles.resetBtn}>
            Reset filters
          </button>
        )}
      </div>
    </section>
  );
}
