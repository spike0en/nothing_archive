import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from '@docusaurus/Link';
import { useHistory, useLocation } from '@docusaurus/router';
import clsx from 'clsx';
import diffRaw from '../data/changelogs-diff-index.json';
import firmwareRaw from '../data/firmware-index.json';
import devicesRaw from '../data/devices-metadata.json';
import { usePinnedDevice } from '../utils/usePinnedDevice';
import styles from './ChangelogDiff.module.css';

interface ChangelogBuild {
  tag: string;
  androidLetter: string;
  androidVersion: string;
  version: string;
  date: string;
  time: string;
  path: string;
  lines: string[];
}

interface ChangelogDevice {
  folder: string;
  name: string;
  builds: ChangelogBuild[];
}

interface DiffIndexPayload {
  generatedAt: string;
  devices: ChangelogDevice[];
}

interface FirmwareLink {
  label: string;
  url: string;
}

interface DeltaEdge {
  from: string;
  to: string;
  url: string;
}

interface FirmwareBuild {
  buildTag: string;
  hasFullOta: boolean;
  fullLinks: FirmwareLink[];
  deltas?: DeltaEdge[];
  releaseUrl: string | null;
}

interface FirmwareDevice {
  folder: string;
  builds: FirmwareBuild[];
}

interface FirmwareIndexPayload {
  devices: FirmwareDevice[];
}

interface DeviceMeta {
  codename: string;
  folder?: string;
}

interface SectionGroup {
  heading: string;
  bullets: string[];
}

interface FilteredBuild {
  build: ChangelogBuild;
  sections: SectionGroup[];
  matchCount: number;
  totalCount: number;
}

interface FullPlusDeltaPlan {
  baseFull: FirmwareBuild;
  deltas: DeltaEdge[];
}

// SAFETY: Generated and validated by scripts/parse-changelogs.js before build.
const diffIndex = diffRaw as DiffIndexPayload;
// SAFETY: Generated and validated by scripts/parse-firmware.js before build.
const firmwareIndex = firmwareRaw as FirmwareIndexPayload;
// SAFETY: Generated and validated by scripts/parse-devices.js before build.
const devicesMeta = devicesRaw as DeviceMeta[];

const MAX_BFS_DEPTH = 20;
const MAX_DISPLAY_DELTA_HOPS = 4;
const REGION_SUFFIX_RE = /-(?:eea|glo|ind)$/i;

function resolveFolder(codename: string | null): string | null {
  if (!codename) return null;
  const lower = codename.toLowerCase();
  const metaMatch = devicesMeta.find(
    (d) => d.codename.toLowerCase() === lower || (d.folder || '').toLowerCase() === lower,
  );
  const candidate = metaMatch ? (metaMatch.folder || metaMatch.codename).toLowerCase() : lower;
  return diffIndex.devices.some((d) => d.folder === candidate) ? candidate : null;
}

function normalizeTag(tag: string): string {
  return tag.toLowerCase().replace(/_/g, '-');
}

function stripRegionSuffix(tag: string): string {
  return normalizeTag(tag).replace(REGION_SUFFIX_RE, '');
}

function findFirmwareBuild(fwDevice: FirmwareDevice | null, tag: string): FirmwareBuild | null {
  if (!fwDevice) return null;
  const exactKey = normalizeTag(tag);
  const exact = fwDevice.builds.find((b) => normalizeTag(b.buildTag) === exactKey);
  if (exact) return exact;
  const baseKey = stripRegionSuffix(tag);
  return fwDevice.builds.find((b) => stripRegionSuffix(b.buildTag) === baseKey) ?? null;
}

function buildDeltaGraph(fwDevice: FirmwareDevice | null): Map<string, DeltaEdge[]> {
  const graph = new Map<string, DeltaEdge[]>();
  if (!fwDevice) return graph;
  for (const build of fwDevice.builds) {
    for (const edge of build.deltas || []) {
      const fromKey = normalizeTag(edge.from);
      const list = graph.get(fromKey) ?? [];
      list.push(edge);
      graph.set(fromKey, list);
      const baseFromKey = stripRegionSuffix(edge.from);
      if (baseFromKey !== fromKey) {
        const baseList = graph.get(baseFromKey) ?? [];
        baseList.push(edge);
        graph.set(baseFromKey, baseList);
      }
    }
  }
  return graph;
}

function findShortestDeltaPath(
  fromTag: string,
  toTag: string,
  graph: Map<string, DeltaEdge[]>,
): DeltaEdge[] | null {
  const startKey = normalizeTag(fromTag);
  const startBase = stripRegionSuffix(fromTag);
  const targetKey = normalizeTag(toTag);
  const targetBase = stripRegionSuffix(toTag);

  if (startKey === targetKey || startBase === targetBase) return [];

  const queue: Array<{ key: string; path: DeltaEdge[] }> = [{ key: startKey, path: [] }];
  const visited = new Set<string>([startKey]);
  if (startBase !== startKey) {
    queue.push({ key: startBase, path: [] });
    visited.add(startBase);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.path.length >= MAX_BFS_DEPTH) continue;

    const edges = graph.get(current.key) || [];
    for (const edge of edges) {
      const nextKey = normalizeTag(edge.to);
      const nextBase = stripRegionSuffix(edge.to);
      const nextPath = [...current.path, edge];
      if (nextKey === targetKey || nextBase === targetBase) {
        return nextPath;
      }
      if (!visited.has(nextKey)) {
        visited.add(nextKey);
        queue.push({ key: nextKey, path: nextPath });
      }
    }
  }
  return null;
}

function findFastestFullPlusDeltaPath(
  toTag: string,
  fwDevice: FirmwareDevice | null,
  graph: Map<string, DeltaEdge[]>,
): FullPlusDeltaPlan | null {
  if (!fwDevice) return null;
  const targetBuild = findFirmwareBuild(fwDevice, toTag);
  if (targetBuild && targetBuild.fullLinks.length > 0) {
    return { baseFull: targetBuild, deltas: [] };
  }

  let best: FullPlusDeltaPlan | null = null;
  for (const candidate of fwDevice.builds) {
    if (candidate.fullLinks.length === 0) continue;
    const hops = findShortestDeltaPath(candidate.buildTag, toTag, graph);
    if (!hops) continue;
    if (!best || hops.length < best.deltas.length) {
      best = { baseFull: candidate, deltas: hops };
    }
  }
  return best;
}

function getDaysBetween(dateA: string, dateB: string): number | null {
  if (!dateA || !dateB) return null;
  const a = Date.parse(dateA);
  const b = Date.parse(dateB);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

function groupBuildLines(lines: string[]): SectionGroup[] {
  const sections: SectionGroup[] = [];
  let current: SectionGroup = { heading: '', bullets: [] };

  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (current.bullets.length > 0) {
        sections.push(current);
      }
      current = { heading: line.slice(3).trim(), bullets: [] };
    } else {
      current.bullets.push(line);
    }
  }
  if (current.bullets.length > 0) {
    sections.push(current);
  }
  return sections;
}

export default function ChangelogDiff(): React.JSX.Element {
  const history = useHistory();
  const location = useLocation();
  const { pinnedFolder, hydrated, setPinnedDevice } = usePinnedDevice();

  const [deviceFolder, setDeviceFolder] = useState<string>(diffIndex.devices[0]?.folder ?? 'metroid');
  const [fromTag, setFromTag] = useState<string>('');
  const [toTag, setToTag] = useState<string>('');
  const [filterQuery, setFilterQuery] = useState<string>('');
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [copied, setCopied] = useState<boolean>(false);
  const [initialized, setInitialized] = useState<boolean>(false);
  const lastSyncedSearchRef = useRef<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const paramDevice = resolveFolder(params.get('device'));
    // Wait for localStorage hydration when no explicit device query param is set.
    if (!initialized && !paramDevice && !hydrated) return;
    if (initialized && lastSyncedSearchRef.current === location.search) return;

    const nextFolder = paramDevice || pinnedFolder || diffIndex.devices[0]?.folder || 'metroid';
    const dev = diffIndex.devices.find((d) => d.folder === nextFolder) || diffIndex.devices[0];
    if (!dev) return;

    const paramTo = params.get('to') || params.get('b');
    const paramFrom = params.get('from') || params.get('a');
    const validTo = dev.builds.find((b) => normalizeTag(b.tag) === normalizeTag(paramTo || ''));
    const validFrom = dev.builds.find((b) => normalizeTag(b.tag) === normalizeTag(paramFrom || ''));

    const toIdx = validTo ? dev.builds.indexOf(validTo) : 0;
    const defaultTo = dev.builds[toIdx] ?? dev.builds[0];
    const defaultFrom = validFrom ?? dev.builds[Math.min(toIdx + 1, dev.builds.length - 1)] ?? defaultTo;

    setDeviceFolder(dev.folder);
    setFromTag(defaultFrom?.tag ?? '');
    setToTag(defaultTo?.tag ?? '');
    lastSyncedSearchRef.current = location.search;
    setInitialized(true);
  }, [initialized, hydrated, location.search, pinnedFolder]);

  const currentDevice = useMemo(
    () => diffIndex.devices.find((d) => d.folder === deviceFolder) ?? diffIndex.devices[0],
    [deviceFolder],
  );

  const fwDevice = useMemo(
    () => (currentDevice ? firmwareIndex.devices.find((d) => d.folder === currentDevice.folder) ?? null : null),
    [currentDevice],
  );

  const deltaGraph = useMemo(() => buildDeltaGraph(fwDevice), [fwDevice]);

  const fromBuild = useMemo(
    () => currentDevice?.builds.find((b) => b.tag === fromTag) ?? currentDevice?.builds[1] ?? currentDevice?.builds[0],
    [currentDevice, fromTag],
  );

  const toBuild = useMemo(
    () => currentDevice?.builds.find((b) => b.tag === toTag) ?? currentDevice?.builds[0],
    [currentDevice, toTag],
  );

  useEffect(() => {
    if (!initialized || !currentDevice || !fromBuild || !toBuild) return;
    const params = new URLSearchParams();
    params.set('device', currentDevice.folder);
    params.set('from', fromBuild.tag);
    params.set('to', toBuild.tag);
    const nextSearch = `?${params.toString()}`;
    if (nextSearch !== location.search) {
      lastSyncedSearchRef.current = nextSearch;
      history.replace({ pathname: location.pathname, search: nextSearch });
    }
  }, [initialized, currentDevice, fromBuild, toBuild, history, location.pathname, location.search]);

  const handleSelectDevice = (folder: string) => {
    const dev = diffIndex.devices.find((d) => d.folder === folder);
    if (!dev) return;
    setDeviceFolder(dev.folder);
    setToTag(dev.builds[0]?.tag ?? '');
    setFromTag(dev.builds[Math.min(1, dev.builds.length - 1)]?.tag ?? '');
    setFilterQuery('');
  };

  const handleLatestPair = () => {
    if (!currentDevice) return;
    setToTag(currentDevice.builds[0]?.tag ?? '');
    setFromTag(currentDevice.builds[Math.min(1, currentDevice.builds.length - 1)]?.tag ?? '');
  };

  const handleSwap = () => {
    if (!fromBuild || !toBuild) return;
    setFromTag(toBuild.tag);
    setToTag(fromBuild.tag);
  };

  const handleCopyLink = async () => {
    if (globalThis.navigator?.clipboard === undefined) return;
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard writes can fail in restricted browser contexts.
    }
  };

  const fromIdx = currentDevice && fromBuild ? currentDevice.builds.indexOf(fromBuild) : -1;
  const toIdx = currentDevice && toBuild ? currentDevice.builds.indexOf(toBuild) : -1;
  const isSameBuild = Boolean(fromBuild && toBuild && fromBuild.tag === toBuild.tag);
  const isDowngrade = fromIdx >= 0 && toIdx >= 0 && fromIdx < toIdx;

  const includedBuilds = useMemo(() => {
    if (!currentDevice || fromIdx <= toIdx || toIdx < 0) return [];
    const span = currentDevice.builds.slice(toIdx, fromIdx);
    return sortOrder === 'oldest' ? [...span].reverse() : span;
  }, [currentDevice, fromIdx, toIdx, sortOrder]);

  const { filteredBuilds, totalChanges, matchingChanges } = useMemo(() => {
    const normalized = filterQuery.trim().toLowerCase();
    let total = 0;
    let matching = 0;
    const list: FilteredBuild[] = [];

    for (const build of includedBuilds) {
      const grouped = groupBuildLines(build.lines);
      let buildTotal = 0;
      let buildMatches = 0;
      const sections: SectionGroup[] = [];

      for (const sec of grouped) {
        buildTotal += sec.bullets.length;
        if (!normalized) {
          buildMatches += sec.bullets.length;
          sections.push(sec);
        } else {
          const hits = sec.bullets.filter(
            (b) => b.toLowerCase().includes(normalized) || sec.heading.toLowerCase().includes(normalized),
          );
          if (hits.length > 0) {
            buildMatches += hits.length;
            sections.push({ heading: sec.heading, bullets: hits });
          }
        }
      }

      total += buildTotal;
      matching += buildMatches;
      if (!normalized || buildMatches > 0) {
        list.push({ build, sections, matchCount: buildMatches, totalCount: buildTotal });
      }
    }

    return { filteredBuilds: list, totalChanges: total, matchingChanges: matching };
  }, [includedBuilds, filterQuery]);

  const fwTo = toBuild ? findFirmwareBuild(fwDevice, toBuild.tag) : null;
  const deltaPath = useMemo(() => {
    if (!fromBuild || !toBuild || fromIdx <= toIdx) return null;
    return findShortestDeltaPath(fromBuild.tag, toBuild.tag, deltaGraph);
  }, [fromBuild, toBuild, fromIdx, toIdx, deltaGraph]);

  const fullPlan = useMemo(() => {
    if (!toBuild || fromIdx < toIdx) return null;
    return findFastestFullPlusDeltaPath(toBuild.tag, fwDevice, deltaGraph);
  }, [toBuild, fromIdx, toIdx, fwDevice, deltaGraph]);

  const dayGap = fromBuild && toBuild ? getDaysBetween(fromBuild.date, toBuild.date) : null;
  const androidJump =
    fromBuild &&
    toBuild &&
    fromBuild.androidVersion &&
    toBuild.androidVersion &&
    fromBuild.androidVersion !== toBuild.androidVersion
      ? `${fromBuild.androidVersion} → ${toBuild.androidVersion}`
      : null;

  const isPinned = currentDevice ? pinnedFolder === currentDevice.folder : false;
  const showDeltaChain = Boolean(deltaPath && deltaPath.length > 0 && deltaPath.length <= MAX_DISPLAY_DELTA_HOPS);

  if (!currentDevice || !fromBuild || !toBuild) {
    return (
      <div className={styles.emptyBox}>
        <p>No changelog records are available.</p>
      </div>
    );
  }

  return (
    <div className={styles.compareWrap}>
      <div className={styles.controlsCard}>
        <div className={styles.selectorRow}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Device</span>
            <select
              value={currentDevice.folder}
              onChange={(e) => handleSelectDevice(e.target.value)}
              className={styles.select}
            >
              {diffIndex.devices.map((d) => (
                <option key={d.folder} value={d.folder}>
                  {d.name} ({d.builds.length})
                </option>
              ))}
            </select>
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>Current build (From)</span>
            <select
              value={fromBuild.tag}
              onChange={(e) => setFromTag(e.target.value)}
              className={styles.select}
            >
              {currentDevice.builds.map((b) => (
                <option key={b.tag} value={b.tag}>
                  OS {b.version || '?'} · {b.tag} ({b.date})
                </option>
              ))}
            </select>
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>Target build (To)</span>
            <select
              value={toBuild.tag}
              onChange={(e) => setToTag(e.target.value)}
              className={styles.select}
            >
              {currentDevice.builds.map((b) => (
                <option key={b.tag} value={b.tag}>
                  OS {b.version || '?'} · {b.tag} ({b.date})
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className={styles.actionRow}>
          <button type="button" onClick={handleLatestPair} className={styles.chip}>
            Prev to Latest
          </button>
          <button type="button" onClick={handleSwap} className={styles.chip}>
            Swap
          </button>
          <button
            type="button"
            onClick={() => setSortOrder((prev) => (prev === 'newest' ? 'oldest' : 'newest'))}
            className={styles.chip}
          >
            {sortOrder === 'newest' ? 'Newest first' : 'Oldest first'}
          </button>
          <button
            type="button"
            onClick={() => (isPinned ? setPinnedDevice(null) : setPinnedDevice(currentDevice.folder))}
            className={clsx(styles.chip, isPinned && styles.chipActive)}
            aria-pressed={isPinned}
          >
            {isPinned ? 'Pinned as My Device' : 'Pin as My Device'}
          </button>
          <button type="button" onClick={handleCopyLink} className={clsx(styles.chip, styles.copyChip)}>
            {copied ? 'Link copied' : 'Copy link'}
          </button>
        </div>
      </div>

      <section className={styles.timelineSection} aria-label="Build timeline">
        <div className={styles.timelineHeader}>
          <span className={styles.sectionLabel}>Build timeline</span>
          <span className={styles.timelineHint}>Click to set Target build. Hold Shift and click to set Current build.</span>
        </div>
        <div className={styles.timelineStrip}>
          {currentDevice.builds.map((b, idx) => {
            const isFrom = b.tag === fromBuild.tag;
            const isTo = b.tag === toBuild.tag;
            const inRange = fromIdx > toIdx && idx > toIdx && idx < fromIdx;
            const older = currentDevice.builds[idx + 1];
            const majorJump = Boolean(older && older.androidLetter && b.androidLetter && older.androidLetter !== b.androidLetter);
            return (
              <button
                key={b.tag}
                type="button"
                onClick={(e) => {
                  if (e.shiftKey) setFromTag(b.tag);
                  else setToTag(b.tag);
                }}
                className={clsx(
                  styles.timelineItem,
                  inRange && styles.timelineItemInRange,
                  isFrom && styles.timelineItemFrom,
                  isTo && styles.timelineItemTo,
                  majorJump && styles.timelineItemMajor,
                )}
                title={`${b.tag} (${b.androidVersion || 'Nothing OS'})`}
              >
                <div className={styles.timelineTop}>
                  <span className={styles.timelineVersion}>OS {b.version || '?'}</span>
                  {isFrom && <span className={styles.badgeFrom}>From</span>}
                  {isTo && <span className={styles.badgeTo}>To</span>}
                </div>
                <span className={styles.timelineDate}>{b.date || b.tag}</span>
                {majorJump && older && (
                  <span className={styles.jumpPill}>
                    {older.androidVersion} → {b.androidVersion}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </section>

      <div className={styles.summaryStrip}>
        <div className={styles.summaryPills}>
          <span className={styles.statPill}>
            Nothing OS {fromBuild.version || '?'} → {toBuild.version || '?'}
          </span>
          {androidJump && <span className={clsx(styles.statPill, styles.statJump)}>{androidJump}</span>}
          {!isDowngrade && !isSameBuild && (
            <span className={styles.statPill}>
              {includedBuilds.length} {includedBuilds.length === 1 ? 'update' : 'updates'}
            </span>
          )}
          {dayGap !== null && !isSameBuild && (
            <span className={styles.statPill}>
              {dayGap === 0 ? 'Same day' : `${Math.abs(dayGap)} days ${dayGap > 0 ? 'span' : 'back'}`}
            </span>
          )}
        </div>
        {!isDowngrade && !isSameBuild && (
          <div className={styles.summaryCounts}>
            <span className={styles.countSame}>
              {filterQuery.trim()
                ? `Showing ${matchingChanges} of ${totalChanges} changes`
                : `${totalChanges} ${totalChanges === 1 ? 'change' : 'changes'}`}
            </span>
          </div>
        )}
      </div>

      {isDowngrade ? (
        <div className={styles.noticeBox} role="status">
          <p className={styles.noticeText}>
            Your selected Current build ({fromBuild.tag}) is newer than the Target build ({toBuild.tag}). Incremental OTA updates only move forward; downgrades require a Full OTA or fastboot image.
          </p>
          <button type="button" onClick={handleSwap} className={styles.chip}>
            Swap Current / Target
          </button>
        </div>
      ) : (
        <section className={styles.pathGrid} aria-label="OTA upgrade path">
          {showDeltaChain && deltaPath && (
            <div className={styles.pathCard}>
              <div className={styles.pathCardHead}>
                <span className={styles.sectionLabel}>Direct Delta OTA path</span>
                <span className={styles.stepBadge}>
                  {deltaPath.length} {deltaPath.length === 1 ? 'hop' : 'hops'}
                </span>
              </div>
              <ol className={styles.pathSteps}>
                {deltaPath.map((hop, idx) => (
                  <li key={`${hop.from}-${hop.to}`} className={styles.pathStep}>
                    <span className={styles.stepNum}>{idx + 1}</span>
                    <div className={styles.stepMeta}>
                      <span className={styles.stepRoute}>
                        {hop.from} → {hop.to}
                      </span>
                      <a href={hop.url} target="_blank" rel="noopener noreferrer" className={styles.otaLink}>
                        Download Delta
                      </a>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}

          <div className={styles.pathCard}>
            <div className={styles.pathCardHead}>
              <span className={styles.sectionLabel}>
                {isSameBuild
                  ? 'Selected build downloads'
                  : fullPlan && fullPlan.deltas.length === 0
                    ? 'Direct Full OTA shortcut'
                    : fullPlan
                      ? `Full OTA + ${fullPlan.deltas.length} ${fullPlan.deltas.length === 1 ? 'delta' : 'deltas'}`
                      : 'Firmware links'}
              </span>
              <Link to={`/docs/firmware#${currentDevice.folder}`} className={styles.otaLink}>
                Firmware table
              </Link>
            </div>

            {fullPlan ? (
              <ol className={styles.pathSteps}>
                <li className={styles.pathStep}>
                  <span className={styles.stepNum}>1</span>
                  <div className={styles.stepMeta}>
                    <span className={styles.stepRoute}>Full OTA: {fullPlan.baseFull.buildTag}</span>
                    <div className={styles.otaLinks}>
                      {fullPlan.baseFull.fullLinks.map((l) => (
                        <a key={l.url} href={l.url} target="_blank" rel="noopener noreferrer" className={styles.otaLink}>
                          {l.label}
                        </a>
                      ))}
                    </div>
                  </div>
                </li>
                {fullPlan.deltas.map((hop, idx) => (
                  <li key={`full-${hop.from}-${hop.to}`} className={styles.pathStep}>
                    <span className={styles.stepNum}>{idx + 2}</span>
                    <div className={styles.stepMeta}>
                      <span className={styles.stepRoute}>
                        Delta: {hop.from} → {hop.to}
                      </span>
                      <a href={hop.url} target="_blank" rel="noopener noreferrer" className={styles.otaLink}>
                        Download Delta
                      </a>
                    </div>
                  </li>
                ))}
              </ol>
            ) : (
              <p className={styles.noticeText}>
                No Full OTA package is indexed for this target yet. Check the firmware table or GitHub Release for images.
              </p>
            )}

            {fwTo?.releaseUrl && (
              <div className={styles.otaLinks}>
                <a href={fwTo.releaseUrl} target="_blank" rel="noopener noreferrer" className={styles.otaLink}>
                  Target GitHub Release ({toBuild.tag})
                </a>
              </div>
            )}
          </div>
        </section>
      )}

      {!isDowngrade && !isSameBuild && (
        <section className={styles.rollupSection} aria-label="Cumulative changes">
          <div className={styles.filterRow}>
            <span className={styles.sectionLabel}>Changes included in this upgrade</span>
            <input
              type="search"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Filter changes (camera, battery, security)..."
              className={styles.searchInput}
              aria-label="Filter changelog items"
            />
          </div>

          {filteredBuilds.length === 0 ? (
            <div className={styles.emptyBox}>
              <p>No changelog items match &ldquo;{filterQuery}&rdquo;.</p>
            </div>
          ) : (
            <div className={styles.rollupList}>
              {filteredBuilds.map(({ build, sections }) => (
                <article key={build.tag} className={styles.releaseCard}>
                  <header className={styles.releaseCardHead}>
                    <div className={styles.metaTop}>
                      <span className={styles.versionPill}>OS {build.version || '?'}</span>
                      <Link to={build.path} className={styles.buildTagLink}>
                        {build.tag}
                      </Link>
                    </div>
                    <span className={styles.buildMetaDate}>
                      {build.date} · {build.androidVersion || 'Nothing OS'}
                    </span>
                  </header>

                  <div className={styles.releaseSections}>
                    {sections.map((sec, sIdx) => (
                      <div key={`${build.tag}-sec-${sIdx}`} className={styles.sectionGroup}>
                        {sec.heading && <h4 className={styles.sectionTitle}>{sec.heading}</h4>}
                        <ul className={styles.bulletList}>
                          {sec.bullets.map((line, lIdx) => (
                            <li key={`${build.tag}-${sIdx}-${lIdx}`}>{line}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
