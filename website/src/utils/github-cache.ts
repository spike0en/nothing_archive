/**
 * Centralized GitHub data cache with request deduplication and
 * stale-while-revalidate semantics.
 *
 * All homepage components consume GitHub data through hooks exported
 * from this module. This eliminates duplicate API calls, extends cache
 * lifetime, and provides a tiered fallback chain:
 *   in-memory -> localStorage -> bundled static JSON -> error state
 *
 * The hitscounter.dev fetch is intentionally excluded; it is not a
 * GitHub API call and is not subject to the same rate limits.
 */

import { useState, useEffect, useRef } from 'react';

import staticReleases from '../data/releases.json';
import staticCommits from '../data/commits.json';
import staticRepoStats from '../data/repo-stats.json';
import staticContributors from '../data/contributors.json';

export interface Release {
  id: number;
  tagName: string;
  codename: string;
  version: string;
  name: string;
  publishedAt: string;
  htmlUrl: string;
  downloads?: number;
}

export interface Commit {
  sha: string;
  author: string;
  authorLogin?: string;
  authorAvatar?: string;
  coAuthors: string[];
  date: string;
  message: string;
}

export interface RepoStats {
  stars: number;
  forks: number;
}

export interface Contributor {
  login: string;
  name?: string;
  avatar_url: string;
  html_url: string;
  contributions: number;
}

interface ReleasesPayload {
  releases: Release[];
  totalCount: number;
}

type DataStatus = 'LIVE' | 'OFFLINE';
type ErrorState = 'RATE_LIMITED' | 'FAILED' | null;

// 60-minute cache TTL balances fresh activity feeds with GitHub's 60 req/hr unauthenticated rate limit.
const CACHE_TTL = 60 * 60 * 1000;
// 8-second cap prevents stalled mobile or captive-portal connections from hanging background refreshes.
const FETCH_TIMEOUT_MS = 8_000;
// Rate-limit backoff bounds keep cooldowns sane even when headers are missing or skewed.
const RATE_LIMIT_MIN_MS = 60 * 1000;
const RATE_LIMIT_DEFAULT_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_MS = 60 * 60 * 1000;

/** localStorage key prefixes, versioned to allow safe cache invalidation. */
const LS_KEYS = {
  releases: 'na_gh_releases_v3',
  releasesTime: 'na_gh_releases_time_v3',
  commits: 'na_gh_commits_v5',
  commitsTime: 'na_gh_commits_time_v5',
  repoStats: 'na_gh_stats_v3',
  repoStatsTime: 'na_gh_stats_time_v3',
  contributors: 'na_gh_contributors_v9',
  contributorsTime: 'na_gh_contributors_time_v9',
  rateLimitUntil: 'na_gh_ratelimit_until_v1',
} as const;

function isBotAccount(login?: string, name?: string, type?: string): boolean {
  const cleanLogin = (login || '').trim().toLowerCase();
  const cleanName = (name || '').trim().toLowerCase();
  return (
    type === 'Bot' ||
    cleanLogin.endsWith('[bot]') ||
    cleanName.endsWith('[bot]') ||
    cleanLogin === 'copilot' ||
    cleanName === 'copilot'
  );
}

const inflight = new Map<string, Promise<any>>();

/** In-memory data cache surviving across re-renders within a single page session. */
const memoryCache = new Map<string, { data: any; timestamp: number }>();

let rateLimitUntil = 0;

function getRateLimitUntil(): number {
  const now = Date.now();
  if (rateLimitUntil > now) {
    return rateLimitUntil;
  }
  if (globalThis.window !== undefined) {
    try {
      const raw = localStorage.getItem(LS_KEYS.rateLimitUntil);
      if (raw) {
        const parsed = parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed > now) {
          rateLimitUntil = parsed;
          return parsed;
        }
        localStorage.removeItem(LS_KEYS.rateLimitUntil);
      }
    } catch {
      // Fall back to in-memory cooldown when localStorage throws.
    }
  }
  rateLimitUntil = 0;
  return 0;
}

function isRateLimited(): boolean {
  return getRateLimitUntil() > Date.now();
}

function computeRateLimitCooldownMs(headers: Headers): number {
  const now = Date.now();
  const retryAfter = headers.get('Retry-After');
  if (retryAfter) {
    const seconds = Number(retryAfter.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, seconds * 1000));
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs) && dateMs > now) {
      return Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, dateMs - now));
    }
  }

  const resetHeader = headers.get('X-RateLimit-Reset');
  if (resetHeader) {
    const resetSeconds = Number(resetHeader.trim());
    if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
      const deltaMs = resetSeconds * 1000 - now;
      return Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, deltaMs));
    }
  }

  return RATE_LIMIT_DEFAULT_MS;
}

function recordRateLimit(headers: Headers): void {
  const until = Date.now() + computeRateLimitCooldownMs(headers);
  if (until > rateLimitUntil) {
    rateLimitUntil = until;
  }
  if (globalThis.window !== undefined) {
    try {
      localStorage.setItem(LS_KEYS.rateLimitUntil, String(rateLimitUntil));
    } catch {
      // Keep in-memory cooldown when localStorage write fails.
    }
  }
}

async function fetchGitHub(url: string): Promise<Response> {
  if (isRateLimited()) {
    throw new Error('RATE_LIMITED');
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, FETCH_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    if (response.status === 403 || response.status === 429) {
      recordRateLimit(response.headers);
      throw new Error('RATE_LIMITED');
    }
    throw new Error('FAILED');
  }

  return response;
}

/**
 * Reads cached payload and timestamp from localStorage.
 * Returns null on cache miss, parse error, or when storage is unavailable.
 */
function readLocalStorage<T>(key: string, timeKey: string): { data: T; fresh: boolean; timestamp: number } | null {
  try {
    const raw = localStorage.getItem(key);
    const time = localStorage.getItem(timeKey);
    if (!raw || !time) return null;
    const timestamp = parseInt(time, 10);
    if (!Number.isFinite(timestamp)) return null;
    // SAFETY: Generic JSON parse casting
    const data = JSON.parse(raw) as T;
    const fresh = Date.now() - timestamp < CACHE_TTL;
    return { data, fresh, timestamp };
  } catch {
    return null;
  }
}

/**
 * Persists payload and write timestamp to localStorage, silently degrading if storage is full or disabled.
 */
function writeLocalStorage(key: string, timeKey: string, data: any): void {
  try {
    localStorage.setItem(key, JSON.stringify(data));
    localStorage.setItem(timeKey, Date.now().toString());
  } catch {
    // localStorage full or unavailable; degrade silently
  }
}

/**
 * Reuses inflight promises for matching cache keys to prevent duplicate network calls.
 */
async function deduplicatedFetch<T>(
  cacheKey: string,
  fetcher: () => Promise<T>,
): Promise<T> {
  const existing = inflight.get(cacheKey);
  if (existing) {
    // SAFETY: Map inflight promise casting
    return existing as Promise<T>;
  }

  const promise = fetcher().finally(() => {
    inflight.delete(cacheKey);
  });

  inflight.set(cacheKey, promise);
  return promise;
}

async function fetchReleasesFromAPI(): Promise<ReleasesPayload> {
  const response = await fetchGitHub(
    'https://api.github.com/repos/spike0en/nothing_archive/releases?per_page=100',
  );

  const rawReleases = await response.json();
  let totalCount = rawReleases.length;

  // Resolve total count from pagination Link header
  const linkHeader = response.headers.get('Link');
  if (linkHeader) {
    const lastPageMatch = linkHeader.match(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/);
    if (lastPageMatch) {
      const lastPage = parseInt(lastPageMatch[1], 10);
      if (lastPage > 1) {
        try {
          const lastPageResponse = await fetchGitHub(
            `https://api.github.com/repos/spike0en/nothing_archive/releases?per_page=100&page=${lastPage}`,
          );
          const lastPageReleases = await lastPageResponse.json();
          totalCount = (lastPage - 1) * 100 + lastPageReleases.length;
        } catch {
          // Use first-page count as fallback
        }
      }
    }
  }

  const releases: Release[] = rawReleases.map((item: any) => {
    const tagName = item.tag_name || '';
    const parts = tagName.split('_');
    let codename = 'Archive';
    let version = tagName;
    if (parts.length > 1) {
      codename = parts[0];
      version = parts.slice(1).join('_');
    }
    const downloads = item.assets
      ? item.assets.reduce((sum: number, asset: any) => sum + (asset.download_count || 0), 0)
      : 0;

    return {
      id: item.id,
      tagName,
      codename,
      version,
      name: item.name || tagName,
      publishedAt: item.published_at || new Date().toISOString(),
      htmlUrl: item.html_url || '',
      downloads,
    };
  });

  return { releases, totalCount };
}

interface ParsedCoAuthor {
  name: string;
  login?: string;
}

function parseCoAuthors(fullMessage: string, primaryAuthor: string): ParsedCoAuthor[] {
  if (!fullMessage) return [];
  const coAuthorRegex = /Co-authored-by:\s*(.+?)\s*<([^>]+)>/gi;
  const entries: ParsedCoAuthor[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = coAuthorRegex.exec(fullMessage)) !== null) {
    const name = match[1].trim();
    const email = match[2].trim();
    const noreplyMatch = email.match(/^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i);
    const login = noreplyMatch ? noreplyMatch[1] : undefined;
    if (!name || isBotAccount(login, name)) continue;
    const dedupeKey = (login || name).toLowerCase();
    if (name === primaryAuthor || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ name, login });
  }
  return entries;
}

async function fetchCommitsFromAPI(): Promise<Commit[]> {
  const response = await fetchGitHub(
    'https://api.github.com/repos/spike0en/nothing_archive/commits?per_page=100',
  );

  const rawCommits = await response.json();
  return rawCommits.map((item: any) => {
    const fullMessage = item.commit.message || '';
    const rawAuthor = item.commit.author?.name || item.author?.login || 'Contributor';
    const rawLogin = item.author?.login || undefined;
    const coAuthorEntries = parseCoAuthors(fullMessage, rawAuthor);
    const isPrimaryBot = isBotAccount(rawLogin, rawAuthor, item.author?.type);

    let author = rawAuthor;
    let authorLogin = rawLogin;
    let authorAvatar = item.author?.avatar_url || (authorLogin ? `https://github.com/${authorLogin}.png?size=40` : undefined);
    let coAuthors = coAuthorEntries.map((entry) => entry.name);

    if (isPrimaryBot && coAuthorEntries.length > 0) {
      const leadCoAuthor = coAuthorEntries[0];
      author = leadCoAuthor.name;
      authorLogin = leadCoAuthor.login;
      authorAvatar = authorLogin ? `https://github.com/${authorLogin}.png?size=40` : undefined;
      coAuthors = coAuthorEntries.slice(1).map((entry) => entry.name);
    }

    return {
      sha: item.sha.substring(0, 7),
      author,
      authorLogin,
      authorAvatar,
      coAuthors,
      // Committer date preserves chronological ordering when author dates are altered or rebased.
      date: item.commit.committer?.date || item.commit.author?.date || new Date().toISOString(),
      message: fullMessage.split('\n')[0] || 'Code updates',
    };
  });
}

async function fetchRepoStatsFromAPI(): Promise<RepoStats> {
  const response = await fetchGitHub(
    'https://api.github.com/repos/spike0en/nothing_archive',
  );

  const data = await response.json();
  return {
    stars: data.stargazers_count || 0,
    forks: data.forks_count || 0,
  };
}

async function fetchContributorsFromAPI(): Promise<Contributor[]> {
  const response = await fetchGitHub(
    'https://api.github.com/repos/spike0en/nothing_archive/contributors?per_page=100',
  );

  const raw = await response.json();
  const apiContributors: Contributor[] = raw
    .filter((item: any) => !isBotAccount(item.login, item.name, item.type))
    .map((item: any) => {
    // SAFETY: Static contributors list array casting
    const staticMatch = (staticContributors as any[] || []).find((sc) => sc.login === item.login);
    return {
      login: item.login,
      name: staticMatch?.name || item.name || item.login,
      avatar_url: item.avatar_url,
      html_url: staticMatch?.html_url || item.html_url,
      contributions: item.contributions,
    };
  });

  // Preserve any static contributors (such as core team members) missing from GitHub API response
  const apiLogins = new Set(apiContributors.map((c) => c.login));
  // SAFETY: Static contributors list array casting
  const missingStatic = (staticContributors as Contributor[] || []).filter(
    (sc) => !apiLogins.has(sc.login) && !isBotAccount(sc.login, sc.name),
  );

  return [...apiContributors, ...missingStatic];
}

export interface GitHubDataHookResult<T> {
  data: T;
  status: DataStatus;
  error: ErrorState;
  loading: boolean;
}

export interface GitHubReleasesHookResult {
  releases: Release[];
  totalCount: number;
  status: DataStatus;
  error: ErrorState;
  loading: boolean;
}

export interface GitHubCommitsHookResult {
  commits: Commit[];
  status: DataStatus;
  error: ErrorState;
  loading: boolean;
}

export interface GitHubRepoStatsHookResult {
  stats: RepoStats;
  status: DataStatus;
  error: ErrorState;
  loading: boolean;
}

export interface GitHubContributorsHookResult {
  contributors: Contributor[];
  status: DataStatus;
  error: ErrorState;
  loading: boolean;
}

/**
 * Creates a React hook that implements the full tiered fallback chain:
 *   1. Memory cache (instant, within same page session)
 *   2. localStorage (fast, survives navigations)
 *   3. Bundled static JSON (instant, frozen at deploy time)
 *   4. Live API fetch (freshest, rate-limited)
 *
 * On mount: serves best available cached data immediately, then
 * triggers a background refresh if the cache is stale.
 */
function useGitHubData<T>(config: {
  cacheKey: string;
  lsKey: string;
  lsTimeKey: string;
  staticFallback: T;
  fetcher: () => Promise<T>;
  /** Validates that the data is non-empty / usable */
  isValid: (data: T) => boolean;
}): GitHubDataHookResult<T> {
  const initialData = (() => {
    const mem = memoryCache.get(config.cacheKey);
    if (mem && config.isValid(mem.data)) return mem.data;
    return config.staticFallback;
  })();
  const initialValid = config.isValid(initialData);
  const [data, setData] = useState<T>(initialData);
  const [status, setStatus] = useState<DataStatus>(initialValid ? 'LIVE' : 'OFFLINE');
  const [error, setError] = useState<ErrorState>(null);
  const [loading, setLoading] = useState<boolean>(!initialValid);
  const hasDataRef = useRef<boolean>(initialValid);

  useEffect(() => {
    let cancelled = false;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const refreshFromApi = async () => {
      if (isRateLimited()) {
        if (!cancelled) {
          setLoading(false);
          if (!hasDataRef.current) {
            setError('RATE_LIMITED');
            setStatus('OFFLINE');
          }
        }
        return;
      }
      try {
        const freshData = await deduplicatedFetch(config.cacheKey, config.fetcher);
        if (!cancelled && config.isValid(freshData)) {
          hasDataRef.current = true;
          setData(freshData);
          setStatus('LIVE');
          setError(null);
          setLoading(false);
          memoryCache.set(config.cacheKey, { data: freshData, timestamp: Date.now() });
          if (globalThis.window !== undefined) {
            writeLocalStorage(config.lsKey, config.lsTimeKey, freshData);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setLoading(false);
          if (!hasDataRef.current) {
            const msg = err instanceof Error ? err.message : '';
            setError(msg === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'FAILED');
            setStatus('OFFLINE');
          }
        }
      }
    };

    const scheduleRefresh = () => {
      if (globalThis.window === undefined) return;
      if (isRateLimited()) {
        if (!hasDataRef.current) {
          setError('RATE_LIMITED');
          setStatus('OFFLINE');
          setLoading(false);
        }
        return;
      }
      const runIdle = () => {
        if ('requestIdleCallback' in window) {
          idleId = window.requestIdleCallback(() => {
            void refreshFromApi();
          }, { timeout: 4000 });
        } else {
          timerId = setTimeout(() => {
            void refreshFromApi();
          }, 1500);
        }
      };
      const startAfterLoad = () => {
        timerId = setTimeout(runIdle, 1500);
      };
      if (document.readyState === 'complete') {
        startAfterLoad();
      } else {
        window.addEventListener('load', startAfterLoad, { once: true });
      }
      return () => {
        window.removeEventListener('load', startAfterLoad);
      };
    };

    const mem = memoryCache.get(config.cacheKey);
    if (mem && config.isValid(mem.data)) {
      hasDataRef.current = true;
      setData(mem.data);
      setStatus('LIVE');
      setError(null);
      setLoading(false);
      if (Date.now() - mem.timestamp < CACHE_TTL) {
        return;
      }
      const cleanupLoad = scheduleRefresh();
      return () => {
        cancelled = true;
        cleanupLoad?.();
        if (idleId !== null && 'cancelIdleCallback' in window) window.cancelIdleCallback(idleId);
        if (timerId !== null) clearTimeout(timerId);
      };
    }

    if (globalThis.window !== undefined) {
      const ls = readLocalStorage<T>(config.lsKey, config.lsTimeKey);
      if (ls && config.isValid(ls.data)) {
        hasDataRef.current = true;
        setData(ls.data);
        setStatus('LIVE');
        setError(null);
        setLoading(false);
        memoryCache.set(config.cacheKey, {
          data: ls.data,
          timestamp: ls.timestamp,
        });
        if (ls.fresh) return;
      }
    }

    if (config.isValid(config.staticFallback)) {
      hasDataRef.current = true;
      setLoading(false);
    }

    const cleanupLoad = scheduleRefresh();
    return () => {
      cancelled = true;
      cleanupLoad?.();
      if (idleId !== null && 'cancelIdleCallback' in window) window.cancelIdleCallback(idleId);
      if (timerId !== null) clearTimeout(timerId);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return { data, status, error, loading };
}

/** Releases feed data with stale-while-revalidate caching. */
export function useGitHubReleases(): GitHubReleasesHookResult {
  // SAFETY: Static releases fallback properties casting
  const fallback: ReleasesPayload = {
    releases: (staticReleases as any).releases || [],
    totalCount: (staticReleases as any).totalCount || 0,
  };

  const { data, status, error, loading } = useGitHubData<ReleasesPayload>({
    cacheKey: 'releases',
    lsKey: LS_KEYS.releases,
    lsTimeKey: LS_KEYS.releasesTime,
    staticFallback: fallback,
    fetcher: fetchReleasesFromAPI,
    isValid: (d) => d.releases.length > 0,
  });

  return { releases: data.releases, totalCount: data.totalCount, status, error, loading };
}

/** Commit history data with stale-while-revalidate caching. */
export function useGitHubCommits(): GitHubCommitsHookResult {
  // SAFETY: Static commits array fallback casting
  const fallback = staticCommits as Commit[];

  const { data, status, error, loading } = useGitHubData<Commit[]>({
    cacheKey: 'commits',
    lsKey: LS_KEYS.commits,
    lsTimeKey: LS_KEYS.commitsTime,
    staticFallback: Array.isArray(fallback) ? fallback : [],
    fetcher: fetchCommitsFromAPI,
    isValid: (d) => d.length > 0,
  });

  return { commits: data, status, error, loading };
}

/** Repository stars and fork count with stale-while-revalidate caching. */
export function useGitHubRepoStats(): GitHubRepoStatsHookResult {
  // SAFETY: Static repo stats fallback properties casting
  const fallback: RepoStats = {
    stars: (staticRepoStats as any).stars || 0,
    forks: (staticRepoStats as any).forks || 0,
  };

  const { data, status, error, loading } = useGitHubData<RepoStats>({
    cacheKey: 'repoStats',
    lsKey: LS_KEYS.repoStats,
    lsTimeKey: LS_KEYS.repoStatsTime,
    staticFallback: fallback,
    fetcher: fetchRepoStatsFromAPI,
    isValid: (d) => d.stars > 0,
  });

  return { stats: data, status, error, loading };
}

/** Contributor list with stale-while-revalidate caching. */
export function useGitHubContributors(): GitHubContributorsHookResult {
  // SAFETY: Static contributors array fallback casting
  const fallback = Array.isArray(staticContributors)
    ? (staticContributors as Contributor[]).filter((c) => !isBotAccount(c.login, c.name))
    : [];

  const { data, status, error, loading } = useGitHubData<Contributor[]>({
    cacheKey: 'contributors',
    lsKey: LS_KEYS.contributors,
    lsTimeKey: LS_KEYS.contributorsTime,
    staticFallback: fallback,
    fetcher: fetchContributorsFromAPI,
    isValid: (d) => d.length > 0,
  });

  return { contributors: data, status, error, loading };
}
