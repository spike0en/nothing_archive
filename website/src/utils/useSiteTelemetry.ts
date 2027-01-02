import { useEffect, useState } from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

export interface DailyTrafficPoint {
  day: string;
  uniqueVisitors: number;
  pageviews: number;
}

export interface MonthlyTrafficPoint {
  month: string;
  uniqueVisitors: number;
  pageviews: number;
  days: number;
}

export interface TopPageEntry {
  path: string;
  views: number;
}

export interface TopSectionEntry {
  path: string;
  section: string;
  views: number;
}

export interface SiteTelemetrySummary {
  trackingSince: string | null;
  timezone?: string;
  totalUniqueVisitors: number;
  totalPageviews: number;
  last24hUniqueVisitors: number;
  last30dUniqueVisitors: number;
  dailySeries: DailyTrafficPoint[];
  monthlySeries?: MonthlyTrafficPoint[];
  topPages: TopPageEntry[];
  topSections: TopSectionEntry[];
  generatedAt: string;
}

export interface SiteTelemetryState {
  summary: SiteTelemetrySummary | null;
  loading: boolean;
  configured: boolean;
  error: boolean;
}

interface PulsePayload {
  path: string;
  section?: string;
}

interface CachedSummaryEnvelope {
  endpoint: string;
  timestamp: number;
  data: SiteTelemetrySummary;
}

interface SessionSeenEntry {
  key: string;
  ts: number;
  day: string;
}

const SESSION_SEEN_KEY = 'na_telemetry_seen_v2';
const SESSION_COOLDOWN_MS = 30 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const SUMMARY_CACHE_KEY = 'na_site_telemetry_v1';
const SUMMARY_CACHE_TTL_MS = 15 * 60 * 1000;
const SUMMARY_FETCH_TIMEOUT_MS = 8000;
const MAX_SESSION_SEEN_KEYS = 500;
const SECTION_PATTERN = /^[a-z0-9_-]{1,64}$/i;
const ISO_DATE_PREFIX_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;
const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const DEFAULT_TRACKING_SINCE_LABEL = "2 Jan '27";

export function formatCompactCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return Math.round(value).toString();
}

/** Formats YYYY-MM-DD deterministically as "2 Jan '27" without locale hydration drift. */
export function formatShortTrackingDate(
  isoDay: string | null | undefined,
  fallback = DEFAULT_TRACKING_SINCE_LABEL
): string {
  if (!isoDay) return fallback;
  const match = ISO_DATE_PREFIX_PATTERN.exec(isoDay.trim());
  if (!match) return fallback;
  const yearShort = match[1].slice(-2);
  const monthIdx = Number.parseInt(match[2], 10) - 1;
  const dayNum = Number.parseInt(match[3], 10);
  const monthName = SHORT_MONTHS[monthIdx];
  if (!monthName || !Number.isFinite(dayNum) || dayNum < 1 || dayNum > 31) {
    return fallback;
  }
  return `${dayNum} ${monthName} '${yearShort}`;
}

const memorySeenEntries = new Map<string, SessionSeenEntry>();
let memorySummaryCache: CachedSummaryEnvelope | null = null;
let inflightPulsePromise: Promise<void> | null = null;
const summaryListeners = new Set<(data: SiteTelemetrySummary) => void>();
let inflightSummaryRequest: {
  endpoint: string;
  promise: Promise<SiteTelemetrySummary | null>;
} | null = null;

function getIstDayString(nowMs: number): string {
  return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function hasFreshSummary(endpoint: string): boolean {
  if (
    memorySummaryCache &&
    memorySummaryCache.endpoint === endpoint &&
    Date.now() - memorySummaryCache.timestamp < SUMMARY_CACHE_TTL_MS
  ) {
    return true;
  }
  const cached = readCachedSummary(endpoint);
  if (cached && Date.now() - cached.timestamp < SUMMARY_CACHE_TTL_MS) {
    memorySummaryCache = cached;
    return true;
  }
  return false;
}

function storeSummary(endpoint: string, data: SiteTelemetrySummary): void {
  if (data.totalPageviews <= 0 && data.totalUniqueVisitors <= 0) return;
  const envelope: CachedSummaryEnvelope = {
    endpoint,
    timestamp: Date.now(),
    data,
  };
  memorySummaryCache = envelope;
  writeCachedSummary(envelope);
}

function sanitizeEndpoint(rawEndpoint: string): string {
  return rawEndpoint.trim().replace(/\/+$/, '');
}

export function normalizeTrackedPath(pathname: string, baseUrl: string): string {
  const withoutQuery = pathname.split('?')[0].split('#')[0];
  let cleaned = withoutQuery.replace(/\/{2,}/g, '/');
  if (!cleaned.startsWith('/')) {
    cleaned = `/${cleaned}`;
  }

  const normalizedBase = `/${baseUrl.replace(/^\/+|\/+$/g, '')}`;
  if (normalizedBase !== '/') {
    if (cleaned === normalizedBase || cleaned === `${normalizedBase}/`) {
      return '/';
    }
    if (cleaned.startsWith(`${normalizedBase}/`)) {
      cleaned = cleaned.slice(normalizedBase.length);
    }
  }

  const trimmed = cleaned.replace(/\/+$/, '');
  return trimmed || '/';
}

function resolveVerifiedSection(hash: string, aliasId?: string): string | undefined {
  if (!hash || hash.length <= 1 || globalThis.document === undefined) {
    return undefined;
  }

  let decoded = '';
  try {
    decoded = decodeURIComponent(hash.slice(1)).trim();
  } catch {
    return undefined;
  }

  if (!decoded || !SECTION_PATTERN.test(decoded)) {
    return undefined;
  }

  const lower = decoded.toLowerCase();
  const resolvedTarget =
    document.getElementById(decoded) ||
    document.getElementById(lower) ||
    (aliasId ? document.getElementById(aliasId) : null);

  if (!resolvedTarget) {
    return undefined;
  }

  return lower;
}

export function hasVerifiedSectionTarget(hash: string, aliasId?: string): boolean {
  return Boolean(resolveVerifiedSection(hash, aliasId));
}

function readSessionSeen(nowMs: number, todayIst: string): Map<string, SessionSeenEntry> {
  const seen = new Map<string, SessionSeenEntry>();
  const isFresh = (entry: SessionSeenEntry): boolean =>
    Boolean(entry.key) &&
    Number.isFinite(entry.ts) &&
    entry.day === todayIst &&
    nowMs - entry.ts < SESSION_COOLDOWN_MS;

  for (const [key, entry] of memorySeenEntries) {
    if (isFresh(entry)) {
      seen.set(key, entry);
    } else {
      memorySeenEntries.delete(key);
    }
  }

  try {
    const raw = sessionStorage.getItem(SESSION_SEEN_KEY);
    if (!raw) return seen;
    // SAFETY: Parsed JSON from our own sessionStorage key holds SessionSeenEntry objects.
    const parsed = JSON.parse(raw) as SessionSeenEntry[];
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (entry && isFresh(entry)) {
          seen.set(entry.key, entry);
          memorySeenEntries.set(entry.key, entry);
        }
      }
    }
  } catch {
    // Ignore storage read failures in restricted browsing modes.
  }
  return seen;
}

function writeSessionSeen(seen: Map<string, SessionSeenEntry>): void {
  const list = Array.from(seen.values()).slice(-MAX_SESSION_SEEN_KEYS);
  try {
    sessionStorage.setItem(SESSION_SEEN_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

function unmarkSessionSeen(dedupeKey: string): void {
  memorySeenEntries.delete(dedupeKey);
  const nowMs = Date.now();
  const seen = readSessionSeen(nowMs, getIstDayString(nowMs));
  seen.delete(dedupeKey);
  writeSessionSeen(seen);
}

function isValidSummary(data: SiteTelemetrySummary | null | undefined): data is SiteTelemetrySummary {
  if (!data) return false;
  return (
    Number.isFinite(data.totalUniqueVisitors) &&
    Number.isFinite(data.totalPageviews) &&
    Number.isFinite(data.last24hUniqueVisitors) &&
    Number.isFinite(data.last30dUniqueVisitors) &&
    Array.isArray(data.dailySeries) &&
    Array.isArray(data.topPages) &&
    Array.isArray(data.topSections)
  );
}

function readCachedSummary(endpoint: string): CachedSummaryEnvelope | null {
  try {
    const raw = localStorage.getItem(SUMMARY_CACHE_KEY);
    if (!raw) return null;
    // SAFETY: Parsed JSON from our own localStorage telemetry cache key.
    const parsed = JSON.parse(raw) as CachedSummaryEnvelope;
    if (
      parsed &&
      parsed.endpoint === endpoint &&
      Number.isFinite(parsed.timestamp) &&
      isValidSummary(parsed.data)
    ) {
      return parsed;
    }
  } catch {
    // Ignore storage read failures in restricted browsing modes.
  }
  return null;
}

function writeCachedSummary(envelope: CachedSummaryEnvelope): void {
  try {
    localStorage.setItem(SUMMARY_CACHE_KEY, JSON.stringify(envelope));
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

function fetchSummaryShared(endpoint: string): Promise<SiteTelemetrySummary | null> {
  if (inflightSummaryRequest && inflightSummaryRequest.endpoint === endpoint) {
    return inflightSummaryRequest.promise;
  }

  const promise = (async (): Promise<SiteTelemetrySummary | null> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), SUMMARY_FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(`${endpoint}/v1/summary`, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!response.ok) {
        return null;
      }

      // SAFETY: Worker /v1/summary endpoint returns SiteTelemetrySummary JSON validated below.
      const data = (await response.json()) as SiteTelemetrySummary;
      if (!isValidSummary(data)) {
        return null;
      }

      storeSummary(endpoint, data);
      return data;
    } catch {
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  })();

  inflightSummaryRequest = { endpoint, promise };
  void promise.finally(() => {
    if (inflightSummaryRequest && inflightSummaryRequest.promise === promise) {
      inflightSummaryRequest = null;
    }
  });
  return promise;
}

export function recordPagePulse(
  endpoint: string,
  pathname: string,
  hash: string,
  baseUrl: string,
  aliasId?: string
): void {
  if (globalThis.window === undefined || globalThis.document === undefined) {
    return;
  }

  const cleanEndpoint = sanitizeEndpoint(endpoint);
  if (!cleanEndpoint || document.visibilityState !== 'visible') {
    return;
  }

  const normalizedPath = normalizeTrackedPath(pathname, baseUrl);
  const section = resolveVerifiedSection(hash, aliasId);
  const dedupeKey = `${normalizedPath}#${section ?? ''}`;

  const nowMs = Date.now();
  const todayIst = getIstDayString(nowMs);
  const seen = readSessionSeen(nowMs, todayIst);
  if (seen.has(dedupeKey)) {
    return;
  }

  const entry: SessionSeenEntry = { key: dedupeKey, ts: nowMs, day: todayIst };
  memorySeenEntries.set(dedupeKey, entry);
  seen.set(dedupeKey, entry);
  writeSessionSeen(seen);

  const payload: PulsePayload = section
    ? { path: normalizedPath, section }
    : { path: normalizedPath };

  let resolvePulse: () => void = () => {};
  const pulsePromise = new Promise<void>((resolve) => {
    resolvePulse = resolve;
  });
  inflightPulsePromise = pulsePromise;

  const wantsSummary = !hasFreshSummary(cleanEndpoint);
  const pulseUrl = wantsSummary ? `${cleanEndpoint}/v1/pulse?summary=1` : `${cleanEndpoint}/v1/pulse`;

  void fetch(pulseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
    },
    body: JSON.stringify(payload),
    keepalive: true,
  })
    .then(async (res) => {
      if (!res.ok) {
        if (res.status >= 500 || res.status === 429) {
          unmarkSessionSeen(dedupeKey);
        }
        return;
      }
      if (res.status === 204) return;
      // SAFETY: Worker /v1/pulse?summary=1 returns SiteTelemetrySummary JSON validated below.
      const data = (await res.json()) as SiteTelemetrySummary;
      if (!isValidSummary(data)) return;
      storeSummary(cleanEndpoint, data);
      summaryListeners.forEach((notify) => notify(data));
    })
    .catch(() => {
      unmarkSessionSeen(dedupeKey);
    })
    .finally(() => {
      resolvePulse();
      if (inflightPulsePromise === pulsePromise) {
        inflightPulsePromise = null;
      }
    });
}

export function useSiteTelemetry(): SiteTelemetryState {
  const { siteConfig } = useDocusaurusContext();
  const rawEndpoint = siteConfig.customFields?.statsEndpoint;
  const cleanEndpoint = rawEndpoint ? sanitizeEndpoint(String(rawEndpoint)) : '';
  const configured = cleanEndpoint.length > 0;

  const [summary, setSummary] = useState<SiteTelemetrySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (globalThis.window === undefined || !configured) {
      setSummary(null);
      setLoading(false);
      setError(false);
      return;
    }

    let cancelled = false;
    let hasCached = false;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    if (memorySummaryCache && memorySummaryCache.endpoint === cleanEndpoint) {
      hasCached = true;
      setSummary(memorySummaryCache.data);
      setLoading(false);
      setError(false);
      if (Date.now() - memorySummaryCache.timestamp < SUMMARY_CACHE_TTL_MS) {
        return;
      }
    } else {
      const cached = readCachedSummary(cleanEndpoint);
      if (cached) {
        hasCached = true;
        memorySummaryCache = cached;
        setSummary(cached.data);
        setLoading(false);
        setError(false);
        if (Date.now() - cached.timestamp < SUMMARY_CACHE_TTL_MS) {
          return;
        }
      }
    }

    if (!hasCached) {
      setLoading(true);
    }

    const refresh = () => {
      const pendingPulse = !hasCached && inflightPulsePromise ? inflightPulsePromise : null;
      const ready = pendingPulse
        ? Promise.race([
            pendingPulse,
            new Promise<void>((resolve) => {
              setTimeout(resolve, 900);
            }),
          ])
        : Promise.resolve();

      void ready
        .then(() => {
          if (cancelled) return null;
          if (
            memorySummaryCache &&
            memorySummaryCache.endpoint === cleanEndpoint &&
            Date.now() - memorySummaryCache.timestamp < SUMMARY_CACHE_TTL_MS
          ) {
            return memorySummaryCache.data;
          }
          return fetchSummaryShared(cleanEndpoint);
        })
        .then((fresh) => {
          if (cancelled) return;
          if (fresh) {
            setSummary(fresh);
            setError(false);
            setLoading(false);
          } else {
            setLoading(false);
            if (!hasCached) {
              setError(true);
            }
          }
        });
    };

    const onPulseSummary = (fresh: SiteTelemetrySummary) => {
      if (cancelled) return;
      setSummary(fresh);
      setError(false);
      setLoading(false);
    };

    summaryListeners.add(onPulseSummary);

    if ('requestIdleCallback' in window) {
      idleId = window.requestIdleCallback(refresh, { timeout: 2500 });
    } else {
      timerId = setTimeout(refresh, 120);
    }

    return () => {
      cancelled = true;
      summaryListeners.delete(onPulseSummary);
      if (idleId !== null && 'cancelIdleCallback' in window) {
        window.cancelIdleCallback(idleId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [cleanEndpoint, configured]);

  return {
    summary,
    loading,
    configured,
    error,
  };
}
