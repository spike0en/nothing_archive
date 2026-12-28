import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import { FaXmark, FaCheck, FaArrowUpRightFromSquare, FaTriangleExclamation, FaBookOpen } from 'react-icons/fa6';
import { ALL_SHOWCASE_ITEMS, CATEGORIES_BY_SOURCE, type ShowcaseItem } from '../data/showcase-data';
import { useFocusTrap } from '../utils/useFocusTrap';
import styles from './ShowcaseSubmitModal.module.css';

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      size?: 'normal' | 'compact' | 'flexible';
      theme?: 'auto' | 'light' | 'dark';
      callback?: (token: string) => void;
      'expired-callback'?: () => void;
      'error-callback'?: () => void;
    },
  ) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

interface ShowcaseSubmitModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface DuplicateMatch {
  exact: ShowcaseItem | null;
  similarName: ShowcaseItem | null;
}

interface WorkerResponse {
  ok?: boolean;
  message?: string;
  error?: string;
}

interface LookupResponse {
  ok?: boolean;
  kind?: 'playStore' | 'appStore' | 'forge';
  platform?: 'Android' | 'iOS';
  name?: string;
  developer?: string;
}

type LookupStatus =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'filled'; sourceLabel: string }
  | { kind: 'error'; message: string };

type SubmitState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'success'; message: string }
  | { kind: 'error'; message: string };

const TURNSTILE_ACTION = 'showcase-submit';
const FORBIDDEN_CATEGORIES = new Set(['ported apps']);
const TWO_COLUMN_SUBCATEGORIES = new Set(['icon packs']);
const PLACEHOLDER_RE = /^(n\/?a|tbd|todo|none|null|test|testing|demo|sample|placeholder|app name|developer|desc|description|string)$/i;
const FORGE_HOSTS = new Set(['github.com', 'gitlab.com', 'codeberg.org']);
const WEB_HOST_SUFFIXES = ['github.io', 'vercel.app', 'pages.dev', 'netlify.app', 'chromewebstore.google.com', 'nothingarchive.tech'];
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SPAM_URL_RE = /(?:https?:\/\/|www\.)/i;
const REPEAT_CHAR_RE = /(.)\1{6,}/;
const LAST_SUBMIT_KEY = 'na_showcase_last_submit_ts';
const COOLDOWN_SECONDS = 60;

const APP_PLATFORMS = ['Android', 'iOS'];
const PROJECT_PLATFORMS = ['Windows', 'Linux', 'macOS', 'Web', 'Android', 'iOS'];

const PLATFORM_PATTERNS = {
  Windows: /\bwindows\b/i,
  Linux: /\blinux\b/i,
  macOS: /\bmac\s?os\b/i,
  Android: /\bandroid\b/i,
  iOS: /\b(?:ios|iphone|ipad)\b/i,
  Web: /\b(?:web-based|web app|online tool|browser extension|chrome extension|web portal)\b/i,
} as const;

type KnownPlatform = keyof typeof PLATFORM_PATTERNS;

function matchesPlatformInText(platform: string, text: string): boolean {
  if (platform in PLATFORM_PATTERNS) {
    // SAFETY: Key membership verified on PLATFORM_PATTERNS before indexing.
    return PLATFORM_PATTERNS[platform as KnownPlatform].test(text);
  }
  return false;
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? ' ' : value[i];
  }
  return out;
}

function sanitizeCell(value: string): string {
  return stripControlChars(value)
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\|/g, '/')
    .replace(/[<>{}[\]\\]/g, '')
    .trim();
}

function sanitizeUrl(value: string): string {
  const trimmed = value.trim();
  let canonical = trimmed;
  try {
    canonical = new URL(trimmed).href;
  } catch {
    // Preserve partial URL while typing preview.
  }
  return canonical.replace(/[\s()|<>{}[\]`]/g, (ch) => encodeURIComponent(ch));
}

function hasMeaningfulText(value: string, minAlnum: number): boolean {
  const cleaned = sanitizeCell(value);
  if (!cleaned || PLACEHOLDER_RE.test(cleaned)) return false;
  const alnum = cleaned.match(/[a-z0-9]/gi) || [];
  return alnum.length >= minAlnum;
}

function hasSpamPattern(value: string): boolean {
  const cleaned = sanitizeCell(value);
  return SPAM_URL_RE.test(cleaned) || REPEAT_CHAR_RE.test(cleaned);
}

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 400 || hasControlOrSpace(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('.') || IPV4_RE.test(host) || host.startsWith('[')) return false;
    if (
      host === 'localhost' ||
      host === 'example.com' ||
      host.endsWith('.example.com') ||
      host.endsWith('.local') ||
      host.endsWith('.invalid')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getNormalizedHost(raw: string): string {
  try {
    return new URL(raw.trim()).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isPlayStoreUrl(raw: string): boolean {
  return getNormalizedHost(raw) === 'play.google.com';
}

function isAppStoreUrl(raw: string): boolean {
  return getNormalizedHost(raw) === 'apps.apple.com';
}

function isStoreUrl(raw: string): boolean {
  return isPlayStoreUrl(raw) || isAppStoreUrl(raw);
}

function isForgeUrl(raw: string): boolean {
  return FORGE_HOSTS.has(getNormalizedHost(raw));
}

function isWebHostedUrl(raw: string): boolean {
  const host = getNormalizedHost(raw);
  if (!host) return false;
  return WEB_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function humanizeRepoSlug(repoSlug: string): string {
  return repoSlug
    .replace(/\.git$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function parseForgeInfo(raw: string): { owner: string; name: string } | null {
  if (!isValidHttpUrl(raw)) return null;
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!FORGE_HOSTS.has(host)) return null;
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return {
      owner: sanitizeCell(parts[0]).slice(0, 80),
      name: sanitizeCell(humanizeRepoSlug(parts[1])).slice(0, 80),
    };
  } catch {
    return null;
  }
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    // Play Store apps share /store/apps/details and differ only by the id parameter.
    if (host === 'play.google.com' && path === '/store/apps/details') {
      const appId = parsed.searchParams.get('id')?.toLowerCase() || '';
      return appId ? `${host}${path}?id=${appId}` : '';
    }
    if (host === 'apps.apple.com') {
      const idMatch = path.match(/\/id(\d+)/);
      return idMatch ? `${host}/app/id${idMatch[1]}` : `${host}${path}`;
    }
    if (FORGE_HOSTS.has(host)) {
      const parts = path.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const repo = parts[1].replace(/\.git$/, '');
        return `${host}/${parts[0]}/${repo}`;
      }
    }
    return `${host}${path.replace(/\.git$/, '')}`;
  } catch {
    return '';
  }
}

function joinNaturalList(items: string[]): string {
  if (items.length <= 1) return items[0] || '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

interface DuplicateIndex {
  byUrl: Map<string, number>;
  byTitleAndDev: Map<string, number>;
  byTitle: Map<string, number>;
}

let duplicateIndexCache: DuplicateIndex | null = null;

function getDuplicateIndex(): DuplicateIndex {
  if (duplicateIndexCache) return duplicateIndexCache;

  const byUrl = new Map<string, number>();
  const byTitleAndDev = new Map<string, number>();
  const byTitle = new Map<string, number>();

  for (let i = 0; i < ALL_SHOWCASE_ITEMS.length; i++) {
    const item = ALL_SHOWCASE_ITEMS[i];
    const links = [
      item.links.playStore,
      item.links.appStore,
      item.links.github,
      item.links.website,
    ];
    for (const link of links) {
      if (!link) continue;
      const normalized = normalizeUrl(link);
      if (normalized && !byUrl.has(normalized)) {
        byUrl.set(normalized, i);
      }
    }

    const normTitle = normalizeName(item.title);
    if (normTitle.length >= 2) {
      if (!byTitle.has(normTitle)) {
        byTitle.set(normTitle, i);
      }
      const normDev = normalizeName(item.developer);
      if (normDev.length >= 2) {
        const key = `${normTitle}\0${normDev}`;
        if (!byTitleAndDev.has(key)) {
          byTitleAndDev.set(key, i);
        }
      }
    }
  }

  duplicateIndexCache = { byUrl, byTitleAndDev, byTitle };
  return duplicateIndexCache;
}

function findDuplicates(
  name: string,
  developer: string,
  primaryUrl: string,
  repoUrl: string,
  iosUrl: string,
): DuplicateMatch {
  const normName = normalizeName(name);
  const normDev = normalizeName(developer);
  const normPrimary = normalizeUrl(primaryUrl);
  const normRepo = normalizeUrl(repoUrl);
  const normIos = normalizeUrl(iosUrl);

  const index = getDuplicateIndex();

  let exactIdx = Infinity;
  if (normPrimary) {
    const idx = index.byUrl.get(normPrimary);
    if (idx !== undefined && idx < exactIdx) exactIdx = idx;
  }
  if (normRepo) {
    const idx = index.byUrl.get(normRepo);
    if (idx !== undefined && idx < exactIdx) exactIdx = idx;
  }
  if (normIos) {
    const idx = index.byUrl.get(normIos);
    if (idx !== undefined && idx < exactIdx) exactIdx = idx;
  }
  if (normName.length >= 2 && normDev.length >= 2) {
    const idx = index.byTitleAndDev.get(`${normName}\0${normDev}`);
    if (idx !== undefined && idx < exactIdx) exactIdx = idx;
  }

  const exact = exactIdx < ALL_SHOWCASE_ITEMS.length ? ALL_SHOWCASE_ITEMS[exactIdx] : null;

  let similarName: ShowcaseItem | null = null;
  if (normName.length >= 2) {
    const titleIdx = index.byTitle.get(normName);
    if (titleIdx !== undefined && titleIdx < exactIdx) {
      similarName = ALL_SHOWCASE_ITEMS[titleIdx];
    }
  }

  return { exact, similarName };
}

function readCooldownRemaining(): number {
  if (globalThis.localStorage === undefined) return 0;
  try {
    const raw = localStorage.getItem(LAST_SUBMIT_KEY);
    if (!raw) return 0;
    const elapsed = Math.floor((Date.now() - Number(raw)) / 1000);
    return elapsed >= 0 && elapsed < COOLDOWN_SECONDS ? COOLDOWN_SECONDS - elapsed : 0;
  } catch {
    return 0;
  }
}

export default function ShowcaseSubmitModal({
  isOpen,
  onClose,
}: ShowcaseSubmitModalProps): React.JSX.Element | null {
  const { siteConfig } = useDocusaurusContext();
  const dialogRef = useRef<HTMLDivElement>(null);
  const turnstileRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const devTouchedRef = useRef(false);
  const nameTouchedRef = useRef(false);
  useFocusTrap(dialogRef, isOpen, onClose);

  const rawEndpoint = siteConfig.customFields?.showcaseSubmitEndpoint;
  const rawSiteKey = siteConfig.customFields?.showcaseTurnstileSiteKey;
  const submitEndpoint = rawEndpoint ? String(rawEndpoint).trim() : '';
  const turnstileSiteKey = rawSiteKey ? String(rawSiteKey).trim() : '';
  const directSubmitEnabled = Boolean(submitEndpoint && turnstileSiteKey);

  const [source, setSource] = useState<'apps' | 'projects'>('apps');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [iosUrl, setIosUrl] = useState('');
  const [developer, setDeveloper] = useState('');
  const [category, setCategory] = useState('');
  const [subCategory, setSubCategory] = useState('');
  const [osSelection, setOsSelection] = useState<string[]>(['Android']);
  const [description, setDescription] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [honeypot, setHoneypot] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [lookupStatus, setLookupStatus] = useState<LookupStatus>({ kind: 'idle' });
  const [submitState, setSubmitState] = useState<SubmitState>({ kind: 'idle' });
  const [cooldownSec, setCooldownSec] = useState(0);

  const primaryIsForge = isForgeUrl(url);
  const primaryIsPlay = isPlayStoreUrl(url);
  const primaryIsAppStore = isAppStoreUrl(url);
  const showRepoInput = Boolean(url.trim()) && !primaryIsForge;
  const repoContainsStoreLink = source === 'apps' && isStoreUrl(repoUrl);
  const showIosUrlInput = source === 'apps' && !primaryIsAppStore && osSelection.includes('iOS');

  useEffect(() => {
    if (!isOpen) return;
    setCooldownSec(readCooldownRemaining());
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || globalThis.document === undefined) return;
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
    const prevOverflow = document.body.style.overflow;
    const prevPaddingRight = document.body.style.paddingRight;
    document.documentElement.dataset.modalOpen = 'true';
    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }
    return () => {
      delete document.documentElement.dataset.modalOpen;
      document.body.style.overflow = prevOverflow;
      document.body.style.paddingRight = prevPaddingRight;
    };
  }, [isOpen]);

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = setTimeout(() => setCooldownSec((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldownSec]);

  useEffect(() => {
    if (!isOpen || !directSubmitEnabled) return;
    let cancelled = false;

    const mountWidget = () => {
      if (cancelled || !turnstileRef.current || !window.turnstile) return;
      if (widgetIdRef.current !== null) return;
      widgetIdRef.current = window.turnstile.render(turnstileRef.current, {
        sitekey: turnstileSiteKey,
        action: TURNSTILE_ACTION,
        size: window.innerWidth < 360 ? 'compact' : 'normal',
        theme: 'auto',
        callback: (token: string) => setTurnstileToken(token),
        'expired-callback': () => setTurnstileToken(''),
        'error-callback': () => setTurnstileToken(''),
      });
    };

    const handleScriptError = (el: Element) => {
      el.remove();
      if (!cancelled) {
        setTurnstileToken('');
        setSubmitState({
          kind: 'error',
          message: 'Verification widget failed to load. Disable blockers or use Edit on GitHub.',
        });
      }
    };

    if (window.turnstile) {
      mountWidget();
    } else {
      const existing = document.querySelector('script[data-na-turnstile="true"]');
      if (existing) {
        existing.addEventListener('load', mountWidget, { once: true });
        existing.addEventListener('error', () => handleScriptError(existing), { once: true });
      } else {
        const script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.dataset.naTurnstile = 'true';
        script.addEventListener('load', mountWidget, { once: true });
        script.addEventListener('error', () => handleScriptError(script), { once: true });
        document.head.appendChild(script);
      }
    }

    return () => {
      cancelled = true;
      if (widgetIdRef.current !== null && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
      setTurnstileToken('');
    };
  }, [isOpen, directSubmitEnabled, turnstileSiteKey]);

  useEffect(() => {
    const trimmed = url.trim();
    if (!trimmed || !isValidHttpUrl(trimmed)) return;

    if (source === 'apps') {
      if (isPlayStoreUrl(trimmed)) {
        setOsSelection((prev) => (prev.includes('iOS') && iosUrl.trim() ? ['Android', 'iOS'] : ['Android']));
      } else if (isAppStoreUrl(trimmed)) {
        setOsSelection(['iOS']);
        setIosUrl('');
      } else {
        setOsSelection((prev) => (prev.length === 0 ? ['Android'] : prev));
      }
    } else if (isWebHostedUrl(trimmed)) {
      setOsSelection((prev) => (prev.length === 0 ? ['Web'] : prev));
    }

    const forge = parseForgeInfo(trimmed);
    if (forge) {
      setRepoUrl('');
      if (!devTouchedRef.current && forge.owner) setDeveloper(forge.owner);
      if (!nameTouchedRef.current && forge.name) setName(forge.name);
      setLookupStatus({ kind: 'filled', sourceLabel: 'repository URL (editable)' });
    }
  }, [url, source, iosUrl]);

  useEffect(() => {
    const forge = parseForgeInfo(repoUrl);
    if (forge && !devTouchedRef.current && !developer.trim() && !isStoreUrl(url)) {
      setDeveloper(forge.owner);
    }
  }, [repoUrl, developer, url]);

  useEffect(() => {
    if (!isOpen || !submitEndpoint) return;
    const trimmed = url.trim();
    if (!isValidHttpUrl(trimmed) || !isStoreUrl(trimmed)) {
      if (!isForgeUrl(trimmed)) setLookupStatus({ kind: 'idle' });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const lookupEndpoint = new URL('/lookup', submitEndpoint);
        lookupEndpoint.searchParams.set('url', trimmed);
        setLookupStatus({ kind: 'loading' });
        const res = await fetch(lookupEndpoint.toString(), { signal: controller.signal });
        if (!res.ok) {
          setLookupStatus({ kind: 'error', message: 'Could not auto-fill from store. Enter name and developer manually.' });
          return;
        }
        // SAFETY: Worker /lookup endpoint returns a JSON LookupResponse object on 200.
        const data = (await res.json()) as LookupResponse;
        if (data.ok) {
          if (data.developer && !devTouchedRef.current) setDeveloper(data.developer);
          if (data.name && !nameTouchedRef.current) setName(data.name);
          const label = data.kind === 'appStore' ? 'App Store' : 'Google Play';
          setLookupStatus({ kind: 'filled', sourceLabel: `${label} (editable)` });
        } else {
          setLookupStatus({ kind: 'idle' });
        }
      } catch {
        if (!controller.signal.aborted) {
          setLookupStatus({ kind: 'idle' });
        }
      }
    }, 400);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, submitEndpoint, url]);

  const categories = useMemo(
    () => (CATEGORIES_BY_SOURCE[source] || CATEGORIES_BY_SOURCE.all || []).filter(
      (cat) => !FORBIDDEN_CATEGORIES.has(cat.label.toLowerCase()),
    ),
    [source],
  );

  const selectedCategoryObj = useMemo(
    () => categories.find((cat) => cat.label === category) ?? null,
    [categories, category],
  );

  const subCategories = useMemo(
    () => selectedCategoryObj?.subCategories ?? [],
    [selectedCategoryObj],
  );

  const isTwoColTable = TWO_COLUMN_SUBCATEGORIES.has(subCategory.toLowerCase());
  const platformChoices = source === 'apps' ? APP_PLATFORMS : PROJECT_PLATFORMS;

  const clearFeedback = () => {
    setSubmitState((prev) => (prev.kind === 'idle' || prev.kind === 'submitting' ? prev : { kind: 'idle' }));
  };

  const switchSource = (next: 'apps' | 'projects') => {
    if (next === source) return;
    setSource(next);
    setCategory('');
    setSubCategory('');
    setUrl('');
    setRepoUrl('');
    setIosUrl('');
    setName('');
    setDeveloper('');
    setDescription('');
    setOsSelection(next === 'apps' ? ['Android'] : []);
    setConfirmed(false);
    setLookupStatus({ kind: 'idle' });
    setSubmitState({ kind: 'idle' });
    devTouchedRef.current = false;
    nameTouchedRef.current = false;
  };

  const handleCategoryChange = (nextCategory: string) => {
    setCategory(nextCategory);
    setSubCategory('');
    clearFeedback();
    if (source === 'projects' && osSelection.length === 0) {
      const lower = nextCategory.toLowerCase();
      if (lower === 'web apps' || lower === 'extensions') {
        setOsSelection(['Web']);
      } else if (lower === 'root modules') {
        setOsSelection(['Android']);
      }
    }
  };

  const handleSwapStoreToPrimary = () => {
    const storeLink = repoUrl.trim();
    const otherLink = url.trim();
    setUrl(storeLink);
    setRepoUrl(isForgeUrl(otherLink) ? otherLink : '');
    clearFeedback();
  };

  const toggleOs = (label: string) => {
    clearFeedback();
    setOsSelection((prev) => {
      if (prev.includes(label)) {
        if (label === 'iOS') setIosUrl('');
        return prev.filter((item) => item !== label);
      }
      return [...prev, label];
    });
  };

  const duplicates = useMemo(
    () => findDuplicates(name, developer, url, repoUrl, iosUrl),
    [name, developer, url, repoUrl, iosUrl],
  );

  const validationErrors = useMemo(() => {
    const errors: string[] = [];
    if (!isValidHttpUrl(url)) errors.push('valid Primary URL (https://)');
    if (repoUrl.trim() && !isValidHttpUrl(repoUrl)) errors.push('valid Source repo URL');
    if (iosUrl.trim() && (!isValidHttpUrl(iosUrl) || !isAppStoreUrl(iosUrl))) errors.push('valid App Store iOS URL');
    if (!hasMeaningfulText(name, 2)) errors.push('Name');
    if (!hasMeaningfulText(developer, 2)) errors.push('Developer');
    if (!category) errors.push('Category');
    if (subCategories.length > 0 && !subCategory) errors.push('Subcategory');
    if (!isTwoColTable && source === 'projects' && osSelection.length === 0) errors.push('at least one platform');
    if (!isTwoColTable && !hasMeaningfulText(description, 10)) errors.push('Description (10+ characters)');
    if (hasSpamPattern(name) || hasSpamPattern(developer) || (!isTwoColTable && hasSpamPattern(description))) {
      errors.push('no raw URLs or repeated spam text');
    }
    return errors;
  }, [url, repoUrl, iosUrl, name, developer, category, subCategories.length, subCategory, isTwoColTable, source, osSelection.length, description]);

  const canSubmit = validationErrors.length === 0 && !duplicates.exact;
  const canDirectSubmit =
    canSubmit &&
    confirmed &&
    cooldownSec === 0 &&
    directSubmitEnabled &&
    Boolean(turnstileToken) &&
    submitState.kind !== 'submitting';

  const markdownRow = useMemo(() => {
    const fallbackName = source === 'apps' ? 'Glyphify' : 'Nothing Archive';
    const fallbackUrl = source === 'apps'
      ? 'https://play.google.com/store/apps/details?id=com.frank.glyphify'
      : 'https://nothingarchive.tech';
    const fallbackDev = source === 'apps' ? 'Fr4nKB' : 'spike0en';
    const fallbackDesc = source === 'apps'
      ? 'Advanced notifications, charging meter, battery alarms, ringtone composer, dimmable torch, and glyph toys'
      : 'Curated hub for official Nothing and CMF firmware, community apps, projects, and resources';

    const safeName = sanitizeCell(name) || fallbackName;
    const safeUrl = isValidHttpUrl(url) ? sanitizeUrl(url) : fallbackUrl;
    const safeDev = sanitizeCell(developer) || fallbackDev;
    if (isTwoColTable) {
      return `| [${safeName}](${safeUrl}) | ${safeDev} |`;
    }

    const rawDesc = sanitizeCell(description) || fallbackDesc;
    const iosSuffix = isValidHttpUrl(iosUrl) && isAppStoreUrl(iosUrl) && !primaryIsAppStore
      ? ` ([iOS](${sanitizeUrl(iosUrl)}))`
      : '';
    const repoSuffix = isValidHttpUrl(repoUrl) && !primaryIsForge
      ? ` ([Repo](${sanitizeUrl(repoUrl)}))`
      : '';
    const hasLinks = Boolean(iosSuffix || repoSuffix);

    if (source === 'apps') {
      const body = hasLinks
        ? `${rawDesc.replace(/[.!?]+$/, '')}.${iosSuffix}${repoSuffix}`
        : rawDesc;
      return `| [${safeName}](${safeUrl}) | ${safeDev} | ${body} |`;
    }

    const missing = osSelection.filter((p) => !matchesPlatformInText(p, rawDesc));
    const desktopMobile = missing.filter((p) => p !== 'Web');
    const needsWeb = missing.includes('Web');
    const cleanDesc = rawDesc.replace(/[.!?]+$/, '');

    let descBody = rawDesc;
    if (desktopMobile.length > 0 && needsWeb) {
      descBody = `${cleanDesc} for ${joinNaturalList(desktopMobile)}. Web-based.`;
    } else if (desktopMobile.length > 0) {
      descBody = `${cleanDesc} for ${joinNaturalList(desktopMobile)}.`;
    } else if (needsWeb) {
      descBody = `${cleanDesc}. Web-based.`;
    } else if (hasLinks) {
      descBody = `${cleanDesc}.`;
    }

    return `| [${safeName}](${safeUrl}) | ${safeDev} | ${descBody}${iosSuffix}${repoSuffix} |`;
  }, [source, name, url, developer, description, osSelection, repoUrl, iosUrl, isTwoColTable, primaryIsAppStore, primaryIsForge]);

  const targetFile = source === 'apps' ? 'website/docs/apps.md' : 'website/docs/projects.md';
  const editUrl = `https://github.com/spike0en/nothing_archive/edit/main/${targetFile}`;

  const handleDirectSubmit = async () => {
    if (!canDirectSubmit) return;
    setSubmitState({ kind: 'submitting' });
    try {
      const response = await fetch(submitEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          name: name.trim(),
          developer: developer.trim(),
          url: url.trim(),
          repoUrl: repoUrl.trim(),
          iosUrl: iosUrl.trim(),
          category,
          subCategory,
          platforms: osSelection,
          description: description.trim(),
          confirmed,
          hp: honeypot,
          turnstileToken,
        }),
      });
      const rawBody = await response.text();
      let data: WorkerResponse = {};
      if (rawBody.trim()) {
        try {
          // SAFETY: Worker endpoint responds with a JSON WorkerResponse object when returning JSON.
          data = JSON.parse(rawBody) as WorkerResponse;
        } catch {
          data = {};
        }
      }
      if (response.ok && data.ok) {
        try {
          localStorage.setItem(LAST_SUBMIT_KEY, String(Date.now()));
        } catch {
          // Ignore storage write failures in restricted browsing modes.
        }
        setCooldownSec(COOLDOWN_SECONDS);
        setSubmitState({
          kind: 'success',
          message: data.message || 'Submission queued. A review PR will open shortly.',
        });
        setName('');
        setUrl('');
        setRepoUrl('');
        setIosUrl('');
        setDeveloper('');
        setDescription('');
        setConfirmed(false);
        setLookupStatus({ kind: 'idle' });
        devTouchedRef.current = false;
        nameTouchedRef.current = false;
      } else if (response.status === 429) {
        setSubmitState({
          kind: 'error',
          message: data.error || 'Too many requests or queue full. Wait a few minutes or use Edit on GitHub.',
        });
      } else {
        setSubmitState({
          kind: 'error',
          message: data.error || `Submission failed (HTTP ${response.status}). Retry or use Edit on GitHub.`,
        });
      }
    } catch {
      setSubmitState({
        kind: 'error',
        message: 'Network error while sending submission. Use Edit on GitHub instead.',
      });
    } finally {
      if (widgetIdRef.current !== null && window.turnstile) {
        window.turnstile.reset(widgetIdRef.current);
      }
      setTurnstileToken('');
    }
  };

  if (!isOpen) return null;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="showcase-submit-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.modal}>
        <div className={styles.header}>
          <h2 id="showcase-submit-title" className={styles.title}>
            Submit to Community Showcase
          </h2>
          <div className={styles.headerActions}>
            <Link
              to="/docs/contributing#documentation-guidelines"
              target="_blank"
              rel="noopener noreferrer"
              className={styles.guideLink}
            >
              <FaBookOpen size={11} aria-hidden="true" />
              <span>Guidelines</span>
            </Link>
            <button
              type="button"
              onClick={onClose}
              className={styles.closeBtn}
              aria-label="Close submission dialog"
            >
              <FaXmark size={15} />
            </button>
          </div>
        </div>

        <div className={styles.body}>
          <div className={styles.typeRow} role="group" aria-label="Entry type">
            <button
              type="button"
              className={`${styles.typeBtn} ${source === 'apps' ? styles.typeBtnActive : ''}`}
              aria-pressed={source === 'apps'}
              onClick={() => switchSource('apps')}
            >
              App
            </button>
            <button
              type="button"
              className={`${styles.typeBtn} ${source === 'projects' ? styles.typeBtnActive : ''}`}
              aria-pressed={source === 'projects'}
              onClick={() => switchSource('projects')}
            >
              Project
            </button>
          </div>

          <label className={styles.field}>
            <span>Primary URL</span>
            <input
              type="url"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                clearFeedback();
              }}
              placeholder={
                source === 'apps'
                  ? 'https://play.google.com/store/apps/details?id=com.frank.glyphify'
                  : 'https://nothingarchive.tech'
              }
            />
            <span className={styles.fieldHint}>
              {source === 'apps'
                ? 'Paste Google Play or App Store first when published. Use GitHub or a site for APK-only or open-source apps.'
                : 'Paste the live website or Chrome Web Store link first, or paste the GitHub repository URL.'}
            </span>
          </label>

          {source === 'apps' && primaryIsForge && (
            <div className={styles.infoNote}>
              <span>
                Published on Google Play or the App Store? Paste the store link in Primary URL, then add GitHub in Source repo URL.
              </span>
            </div>
          )}

          {lookupStatus.kind === 'loading' && (
            <span className={styles.lookupStatus}>Looking up store details...</span>
          )}
          {lookupStatus.kind === 'filled' && (
            <span className={styles.lookupStatus}>Auto-filled from {lookupStatus.sourceLabel}.</span>
          )}
          {lookupStatus.kind === 'error' && (
            <span className={styles.lookupStatus}>{lookupStatus.message}</span>
          )}

          {showRepoInput && (
            <label className={styles.field}>
              <span>Source repo URL (optional, if open source)</span>
              <input
                type="url"
                value={repoUrl}
                onChange={(e) => {
                  setRepoUrl(e.target.value);
                  clearFeedback();
                }}
                placeholder={
                  source === 'apps'
                    ? 'https://github.com/Fr4nKB/glyphify'
                    : 'https://github.com/spike0en/nothing_archive'
                }
              />
              {repoContainsStoreLink && (
                <button
                  type="button"
                  onClick={handleSwapStoreToPrimary}
                  className={styles.inlineSwapBtn}
                >
                  Move store link to Primary URL
                </button>
              )}
            </label>
          )}

          <div className={styles.grid}>
            <label className={styles.field}>
              <span>Name</span>
              <input
                maxLength={80}
                value={name}
                onChange={(e) => {
                  nameTouchedRef.current = e.target.value.trim().length > 0;
                  setName(e.target.value);
                  clearFeedback();
                }}
                placeholder={source === 'apps' ? 'Glyphify' : 'Nothing Archive'}
              />
            </label>
            <label className={styles.field}>
              <span>Developer</span>
              <input
                maxLength={80}
                value={developer}
                onChange={(e) => {
                  devTouchedRef.current = e.target.value.trim().length > 0;
                  setDeveloper(e.target.value);
                  clearFeedback();
                }}
                placeholder={source === 'apps' ? 'Fr4nKB' : 'spike0en'}
              />
            </label>
          </div>

          <div className={subCategories.length > 0 ? styles.grid : undefined}>
            <label className={styles.field}>
              <span>Category</span>
              <select
                value={category}
                onChange={(e) => handleCategoryChange(e.target.value)}
              >
                <option value="">Select category</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.label}>
                    {cat.label}
                  </option>
                ))}
              </select>
            </label>

            {subCategories.length > 0 && (
              <label className={styles.field}>
                <span>Subcategory</span>
                <select
                  value={subCategory}
                  onChange={(e) => {
                    setSubCategory(e.target.value);
                    clearFeedback();
                  }}
                >
                  <option value="">Select subcategory</option>
                  {subCategories.map((sub) => (
                    <option key={sub.id} value={sub.label}>
                      {sub.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {!isTwoColTable && (
            <div className={styles.field}>
              <span>{source === 'apps' ? 'Mobile platforms' : 'Supported platforms'}</span>
              <div className={styles.osRow}>
                {platformChoices.map((label) => {
                  const active = osSelection.includes(label);
                  return (
                    <button
                      key={label}
                      type="button"
                      className={`${styles.osChip} ${active ? styles.osChipActive : ''}`}
                      aria-pressed={active}
                      onClick={() => toggleOs(label)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <span className={styles.fieldHint}>
                {source === 'apps'
                  ? primaryIsPlay
                    ? 'Android is selected from Google Play. No "Available on Android" text is added.'
                    : primaryIsAppStore
                      ? 'iOS is selected from the App Store link.'
                      : 'App entries are tagged for mobile automatically. Add iOS only if an App Store build exists.'
                  : 'Select target platforms so Showcase filters tag this project accurately.'}
              </span>
            </div>
          )}

          {showIosUrlInput && (
            <label className={styles.field}>
              <span>iOS App Store URL (optional)</span>
              <input
                type="url"
                value={iosUrl}
                onChange={(e) => {
                  setIosUrl(e.target.value);
                  clearFeedback();
                }}
                placeholder="https://apps.apple.com/app/..."
              />
            </label>
          )}

          {!isTwoColTable && (
            <label className={styles.field}>
              <span>Short description</span>
              <textarea
                rows={2}
                maxLength={360}
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value);
                  clearFeedback();
                }}
                placeholder={
                  source === 'apps'
                    ? 'Advanced notifications, charging meter, battery alarms, ringtone composer, dimmable torch, and glyph toys'
                    : 'Curated hub for official Nothing and CMF firmware, community apps, projects, and resources'
                }
              />
            </label>
          )}

          <input
            type="text"
            name="na_hp_field"
            value={honeypot}
            onChange={(e) => setHoneypot(e.target.value)}
            tabIndex={-1}
            autoComplete="new-password"
            aria-hidden="true"
            className={styles.honeypot}
          />

          {duplicates.exact && (
            <div className={styles.dupAlert} role="alert">
              <FaTriangleExclamation size={13} aria-hidden="true" />
              <span>
                This entry or link already exists as <strong>{duplicates.exact.title}</strong> ({duplicates.exact.category}).
                Request blocked so no duplicate is sent.
              </span>
            </div>
          )}

          {!duplicates.exact && duplicates.similarName && (
            <div className={styles.warnAlert} role="status" aria-live="polite">
              <FaTriangleExclamation size={13} aria-hidden="true" />
              <span>
                An entry named <strong>{duplicates.similarName.title}</strong> already exists in {duplicates.similarName.category}.
                Confirm this is a different project before submitting.
              </span>
            </div>
          )}

          <div className={styles.previewBox}>
            <span className={styles.previewLabel}>Generated Markdown row</span>
            <code className={styles.previewCode}>{markdownRow}</code>
          </div>

          <label className={styles.confirmRow}>
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => {
                setConfirmed(e.target.checked);
                clearFeedback();
              }}
            />
            <span>
              I read the{' '}
              <Link to="/docs/contributing#documentation-guidelines" target="_blank" rel="noopener noreferrer">
                Contribution Guidelines
              </Link>{' '}
              and confirmed this entry is accurate and not a duplicate.
            </span>
          </label>

          {directSubmitEnabled && (
            <div className={styles.turnstileWrap} ref={turnstileRef} />
          )}

          {submitState.kind === 'success' && (
            <div className={styles.successAlert} role="status" aria-live="polite">
              <FaCheck size={12} aria-hidden="true" />
              <span>{submitState.message}</span>
            </div>
          )}

          {submitState.kind === 'error' && (
            <div className={styles.dupAlert} role="alert">
              <FaTriangleExclamation size={13} aria-hidden="true" />
              <span>{submitState.message}</span>
            </div>
          )}

          {!duplicates.exact && validationErrors.length > 0 && (
            <p className={styles.hintText} aria-live="polite">
              Required to submit: {validationErrors.join(', ')}.
            </p>
          )}

          {!directSubmitEnabled && (
            <p className={styles.hintText}>
              Automated PR submission runs on nothingarchive.tech. Use Edit on GitHub to propose this entry directly.
            </p>
          )}
        </div>

        <div className={styles.footer}>
          {directSubmitEnabled && (
            <button
              type="button"
              onClick={handleDirectSubmit}
              className={styles.primaryBtn}
              disabled={!canDirectSubmit}
            >
              <span>
                {submitState.kind === 'submitting'
                  ? 'Submitting PR...'
                  : cooldownSec > 0
                    ? `Wait ${cooldownSec}s`
                    : 'Submit PR for review'}
              </span>
            </button>
          )}

          <a
            href={editUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={directSubmitEnabled ? styles.actionBtn : styles.primaryBtn}
          >
            <span>Edit on GitHub</span>
            <FaArrowUpRightFromSquare size={10} />
          </a>
        </div>
      </div>
    </div>
  );
}
