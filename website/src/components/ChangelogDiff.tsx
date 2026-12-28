import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from '@docusaurus/Link';
import { useHistory, useLocation } from '@docusaurus/router';
import clsx from 'clsx';
import diffRaw from '../data/changelogs-diff-index.json';
import firmwareRaw from '../data/firmware-index.json';
import devicesRaw from '../data/devices-metadata.json';
import { usePinnedDevice } from '../utils/usePinnedDevice';
import CustomSelect, { type CustomSelectOption } from './CustomSelect';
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

interface ReverseDeltaGraph {
  byToKey: Map<string, DeltaEdge[]>;
  byToBase: Map<string, DeltaEdge[]>;
}

interface ForwardBfsStep {
  prevKey: string | null;
  edge: DeltaEdge;
}

interface ReverseBfsStep {
  edge: DeltaEdge;
  nextKey: string | null;
}

function buildReverseDeltaGraph(fwDevice: FirmwareDevice | null): ReverseDeltaGraph {
  const byToKey = new Map<string, DeltaEdge[]>();
  const byToBase = new Map<string, DeltaEdge[]>();
  if (!fwDevice) return { byToKey, byToBase };
  for (const build of fwDevice.builds) {
    for (const edge of build.deltas || []) {
      const toKey = normalizeTag(edge.to);
      const keyList = byToKey.get(toKey) ?? [];
      keyList.push(edge);
      byToKey.set(toKey, keyList);

      const toBase = stripRegionSuffix(edge.to);
      const baseList = byToBase.get(toBase) ?? [];
      baseList.push(edge);
      byToBase.set(toBase, baseList);
    }
  }
  return { byToKey, byToBase };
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

  const queue: Array<{ key: string; depth: number }> = [{ key: startKey, depth: 0 }];
  const visited = new Set<string>([startKey]);
  const parent = new Map<string, ForwardBfsStep>();
  if (startBase !== startKey) {
    queue.push({ key: startBase, depth: 0 });
    visited.add(startBase);
  }

  let qi = 0;
  while (qi < queue.length) {
    const current = queue[qi++];
    if (!current || current.depth >= MAX_BFS_DEPTH) continue;

    const edges = graph.get(current.key) || [];
    for (const edge of edges) {
      const nextKey = normalizeTag(edge.to);
      const nextBase = stripRegionSuffix(edge.to);
      if (nextKey === targetKey || nextBase === targetBase) {
        const path: DeltaEdge[] = [edge];
        let cursor: string | null = current.key;
        while (cursor !== null) {
          const step = parent.get(cursor);
          if (!step) break;
          path.push(step.edge);
          cursor = step.prevKey;
        }
        path.reverse();
        return path;
      }
      if (!visited.has(nextKey)) {
        visited.add(nextKey);
        parent.set(nextKey, { prevKey: current.key, edge });
        queue.push({ key: nextKey, depth: current.depth + 1 });
      }
    }
  }
  return null;
}

function findFastestFullPlusDeltaPath(
  toTag: string,
  fwDevice: FirmwareDevice | null,
  reverseGraph: ReverseDeltaGraph,
): FullPlusDeltaPlan | null {
  if (!fwDevice) return null;
  const targetBuild = findFirmwareBuild(fwDevice, toTag);
  if (targetBuild && targetBuild.fullLinks.length > 0) {
    return { baseFull: targetBuild, deltas: [] };
  }

  const targetKey = normalizeTag(toTag);
  const targetBase = stripRegionSuffix(toTag);

  const fullByKey = new Map<string, { build: FirmwareBuild; order: number }>();
  for (let i = 0; i < fwDevice.builds.length; i++) {
    const candidate = fwDevice.builds[i];
    if (candidate.fullLinks.length === 0) continue;
    const cKey = normalizeTag(candidate.buildTag);
    const cBase = stripRegionSuffix(candidate.buildTag);
    if (cKey === targetKey || cBase === targetBase) {
      return { baseFull: candidate, deltas: [] };
    }
    if (!fullByKey.has(cKey)) fullByKey.set(cKey, { build: candidate, order: i });
    if (cBase !== cKey && !fullByKey.has(cBase)) fullByKey.set(cBase, { build: candidate, order: i });
  }
  if (fullByKey.size === 0) return null;

  const nextStep = new Map<string, ReverseBfsStep>();
  const depthMap = new Map<string, number>();
  const queue: string[] = [];
  let qi = 0;

  let bestOrder = Number.POSITIVE_INFINITY;
  let bestKey: string | null = null;
  let bestBuild: FirmwareBuild | null = null;
  let foundDepth = Number.POSITIVE_INFINITY;

  const visitReverseEdge = (edge: DeltaEdge, parentKey: string | null, newDepth: number) => {
    const fromKey = normalizeTag(edge.from);
    const fromBase = stripRegionSuffix(edge.from);

    const tryNode = (nodeKey: string) => {
      if (depthMap.has(nodeKey)) return;
      depthMap.set(nodeKey, newDepth);
      nextStep.set(nodeKey, { edge, nextKey: parentKey });
      const hit = fullByKey.get(nodeKey);
      if (hit) {
        if (newDepth < foundDepth || (newDepth === foundDepth && hit.order < bestOrder)) {
          foundDepth = newDepth;
          bestOrder = hit.order;
          bestKey = nodeKey;
          bestBuild = hit.build;
        }
      }
      if (newDepth < MAX_BFS_DEPTH && newDepth < foundDepth) {
        queue.push(nodeKey);
      }
    };

    tryNode(fromKey);
    if (fromBase !== fromKey) {
      tryNode(fromBase);
    }
  };

  const targetEdges = reverseGraph.byToBase.get(targetBase) || [];
  for (const edge of targetEdges) {
    visitReverseEdge(edge, null, 1);
  }

  while (qi < queue.length) {
    const currentKey = queue[qi++];
    const currentDepth = depthMap.get(currentKey) ?? MAX_BFS_DEPTH;
    if (currentDepth >= foundDepth || currentDepth >= MAX_BFS_DEPTH) continue;

    const incoming = reverseGraph.byToKey.get(currentKey);
    if (!incoming) continue;
    const nextDepth = currentDepth + 1;
    for (const edge of incoming) {
      visitReverseEdge(edge, currentKey, nextDepth);
    }
  }

  if (!bestBuild || !bestKey) return null;

  const deltas: DeltaEdge[] = [];
  let cursor: string | null = bestKey;
  while (cursor !== null) {
    const step = nextStep.get(cursor);
    if (!step) break;
    deltas.push(step.edge);
    cursor = step.nextKey;
  }
  return { baseFull: bestBuild, deltas };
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

function formatBuildMeta(b: ChangelogBuild): string {
  const androidShort = b.androidVersion ? ` (${b.androidVersion.replace('Android ', 'A')})` : '';
  const datePart = b.date ? ` · ${b.date}` : '';
  return `OS ${b.version || '?'}${androidShort}${datePart}`;
}

export default function ChangelogDiff(): React.JSX.Element {
  const history = useHistory();
  const location = useLocation();
  const deviceLabelId = useId();
  const fromLabelId = useId();
  const toLabelId = useId();
  const { pinnedFolder, hydrated, isFolderPinned, togglePinnedDevice } = usePinnedDevice();

  const [deviceFolder, setDeviceFolder] = useState<string>(diffIndex.devices[0]?.folder ?? 'metroid');
  const [fromTag, setFromTag] = useState<string>('');
  const [toTag, setToTag] = useState<string>('');
  const [filterQuery, setFilterQuery] = useState<string>('');
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [copied, setCopied] = useState<boolean>(false);
  const [showAltPath, setShowAltPath] = useState<boolean>(false);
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
  const reverseDeltaGraph = useMemo(() => buildReverseDeltaGraph(fwDevice), [fwDevice]);

  const fromBuild = useMemo(
    () => currentDevice?.builds.find((b) => b.tag === fromTag) ?? currentDevice?.builds[1] ?? currentDevice?.builds[0],
    [currentDevice, fromTag],
  );

  const toBuild = useMemo(
    () => currentDevice?.builds.find((b) => b.tag === toTag) ?? currentDevice?.builds[0],
    [currentDevice, toTag],
  );

  const defaultToTag = currentDevice?.builds[0]?.tag ?? '';
  const defaultFromTag = currentDevice?.builds[Math.min(1, (currentDevice?.builds.length ?? 1) - 1)]?.tag ?? '';
  const isDefaultPair = Boolean(fromBuild && toBuild && fromBuild.tag === defaultFromTag && toBuild.tag === defaultToTag);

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
    setShowAltPath(false);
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
    return findFastestFullPlusDeltaPath(toBuild.tag, fwDevice, reverseDeltaGraph);
  }, [toBuild, fromIdx, toIdx, fwDevice, reverseDeltaGraph]);

  const dayGap = fromBuild && toBuild ? getDaysBetween(fromBuild.date, toBuild.date) : null;
  const androidJump =
    fromBuild &&
    toBuild &&
    fromBuild.androidVersion &&
    toBuild.androidVersion &&
    fromBuild.androidVersion !== toBuild.androidVersion
      ? `${fromBuild.androidVersion} → ${toBuild.androidVersion}`
      : null;

  const isPinned = currentDevice ? isFolderPinned(currentDevice.folder) : false;
  const showDeltaChain = Boolean(deltaPath && deltaPath.length > 0 && deltaPath.length <= MAX_DISPLAY_DELTA_HOPS);
  const hasRecommendedDelta = Boolean(!isSameBuild && showDeltaChain && deltaPath);

  const deviceOptions = useMemo<CustomSelectOption[]>(
    () =>
      diffIndex.devices.map((d) => ({
        value: d.folder,
        label: d.name,
        badge: isFolderPinned(d.folder) ? 'Pinned' : undefined,
      })),
    [isFolderPinned],
  );

  const buildOptions = useMemo<CustomSelectOption[]>(
    () =>
      (currentDevice?.builds ?? []).map((b) => ({
        value: b.tag,
        label: b.tag,
        triggerLabel: `OS ${b.version || '?'} · ${b.tag}`,
        meta: formatBuildMeta(b),
      })),
    [currentDevice],
  );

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
          <div className={styles.field}>
            <span id={deviceLabelId} className={styles.fieldLabel}>Device</span>
            <CustomSelect
              value={currentDevice.folder}
              options={deviceOptions}
              onChange={handleSelectDevice}
              ariaLabelledBy={deviceLabelId}
            />
          </div>

          <div className={styles.field}>
            <span id={fromLabelId} className={styles.fieldLabel}>Current build (From)</span>
            <CustomSelect
              value={fromBuild.tag}
              options={buildOptions}
              onChange={setFromTag}
              ariaLabelledBy={fromLabelId}
            />
          </div>

          <button
            type="button"
            onClick={handleSwap}
            className={styles.swapBtn}
            aria-label="Swap current and target builds"
            title="Swap current and target builds"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m17 2 4 4-4 4" />
              <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
              <path d="m7 22-4-4 4-4" />
              <path d="M21 13v1a4 4 0 0 1-4 4H3" />
            </svg>
            <span className={styles.swapLabel}>Swap</span>
          </button>

          <div className={styles.field}>
            <span id={toLabelId} className={styles.fieldLabel}>Target build (To)</span>
            <CustomSelect
              value={toBuild.tag}
              options={buildOptions}
              onChange={setToTag}
              ariaLabelledBy={toLabelId}
              align="right"
            />
          </div>
        </div>

        <div className={styles.actionRow}>
          <button
            type="button"
            onClick={() => togglePinnedDevice(currentDevice.folder)}
            className={clsx(styles.chip, isPinned && styles.chipActive)}
            aria-pressed={isPinned}
          >
            {isPinned ? 'Pinned as My Device' : 'Pin as My Device'}
          </button>
          {!isDefaultPair && (
            <button type="button" onClick={handleLatestPair} className={styles.chip}>
              Reset to latest
            </button>
          )}
          <button type="button" onClick={handleCopyLink} className={clsx(styles.chip, styles.copyChip)}>
            {copied ? 'Link copied' : 'Copy link'}
          </button>
        </div>
      </div>

      {isDowngrade ? (
        <div className={styles.noticeBox} role="status">
          <p className={styles.noticeText}>
            Your selected Current build ({fromBuild.tag}) is newer than the Target build ({toBuild.tag}). Incremental OTA updates only move forward; downgrades require a Full OTA or fastboot image.
          </p>
          <button type="button" onClick={handleSwap} className={styles.chip}>
            Swap builds
          </button>
        </div>
      ) : (
        <section className={styles.pathCard} aria-label="Recommended update path">
          <div className={styles.pathCardHead}>
            <h2 className={styles.sectionHeading}>
              {isSameBuild
                ? 'Selected build downloads'
                : hasRecommendedDelta
                  ? 'Recommended: Direct Delta OTA'
                  : fullPlan && fullPlan.deltas.length === 0
                    ? 'Recommended: Direct Full OTA'
                    : fullPlan
                      ? `Recommended: Full OTA + ${fullPlan.deltas.length} ${fullPlan.deltas.length === 1 ? 'delta' : 'deltas'}`
                      : 'Firmware links'}
            </h2>
            {hasRecommendedDelta && deltaPath && (
              <span className={styles.stepBadge}>
                {deltaPath.length} {deltaPath.length === 1 ? 'hop' : 'hops'}
              </span>
            )}
          </div>

          {hasRecommendedDelta && deltaPath ? (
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
          ) : fullPlan ? (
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

          {isSameBuild ? (
            <div className={styles.otaLinks}>
              {fwTo?.releaseUrl && (
                <a href={fwTo.releaseUrl} target="_blank" rel="noopener noreferrer" className={styles.otaLink}>
                  GitHub Release ({toBuild.tag})
                </a>
              )}
              <Link to={`/docs/firmware#${currentDevice.folder}`} className={styles.otaLink}>
                Firmware table
              </Link>
            </div>
          ) : (
            <div className={styles.altPathSection}>
              <button
                type="button"
                className={styles.altPathToggle}
                onClick={() => setShowAltPath((prev) => !prev)}
                aria-expanded={showAltPath}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className={clsx(styles.altPathChevron, showAltPath && styles.altPathChevronOpen)}
                  aria-hidden="true"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
                <span>{hasRecommendedDelta ? 'Alternative: Full OTA & stock images' : 'Stock images & firmware table'}</span>
              </button>
              {showAltPath && (
                <div className={styles.altPathBody}>
                  {hasRecommendedDelta && fullPlan && (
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
                        <li key={`alt-${hop.from}-${hop.to}`} className={styles.pathStep}>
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
                  )}
                  <div className={styles.altPathFooter}>
                    {fwTo?.releaseUrl && (
                      <a href={fwTo.releaseUrl} target="_blank" rel="noopener noreferrer" className={styles.otaLink}>
                        Target GitHub Release ({toBuild.tag})
                      </a>
                    )}
                    <Link to={`/docs/firmware#${currentDevice.folder}`} className={styles.otaLink}>
                      Firmware table
                    </Link>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {!isDowngrade && !isSameBuild && (
        <section className={styles.rollupSection} aria-label="Included changes">
          <div className={styles.rollupHeader}>
            <div className={styles.rollupTitleGroup}>
              <h2 className={styles.sectionHeading}>Included changes</h2>
              <div className={styles.summaryPills}>
                <span className={styles.statPill}>
                  OS {fromBuild.version || '?'} → {toBuild.version || '?'}
                </span>
                {androidJump && <span className={clsx(styles.statPill, styles.statJump)}>{androidJump}</span>}
                <span className={styles.statPill}>
                  {includedBuilds.length} {includedBuilds.length === 1 ? 'update' : 'updates'}
                </span>
                {dayGap !== null && (
                  <span className={styles.statPill}>
                    {dayGap === 0 ? 'Same day' : `${Math.abs(dayGap)} days`}
                  </span>
                )}
                <span className={styles.statMeta}>
                  {filterQuery.trim()
                    ? `${matchingChanges} of ${totalChanges} changes`
                    : `${totalChanges} ${totalChanges === 1 ? 'change' : 'changes'}`}
                </span>
              </div>
            </div>

            {(totalChanges >= 6 || includedBuilds.length > 1) && (
              <div className={styles.rollupControls}>
                {totalChanges >= 6 && (
                  <input
                    type="search"
                    value={filterQuery}
                    onChange={(e) => setFilterQuery(e.target.value)}
                    placeholder="Filter changes..."
                    className={styles.searchInput}
                    aria-label="Filter changelog items"
                  />
                )}
                {includedBuilds.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setSortOrder((prev) => (prev === 'newest' ? 'oldest' : 'newest'))}
                    className={styles.chip}
                  >
                    {sortOrder === 'newest' ? 'Newest first' : 'Oldest first'}
                  </button>
                )}
              </div>
            )}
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
                    <h3 className={styles.releaseHeading}>
                      <span className={styles.versionPill}>OS {build.version || '?'}</span>
                      <Link to={build.path} className={styles.buildTagLink}>
                        {build.tag}
                      </Link>
                    </h3>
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
