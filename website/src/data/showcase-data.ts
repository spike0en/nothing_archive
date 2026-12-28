import rawPayload from './showcase-items.json';

export type SourceFilter = 'all' | 'apps' | 'projects';

export type PricingFilter = 'all' | 'free' | 'paid';

export type PlatformFilter = 'all' | 'android' | 'ios' | 'windows' | 'linux' | 'macos' | 'web';

export type DistributionFilter = 'all' | 'playStore' | 'openSource';

export type SortMode = 'featured' | 'random' | 'az' | 'za' | 'category' | 'stars' | 'newest';

export interface ShowcaseItem {
  id: string;
  slug: string;
  title: string;
  developer: string;
  developerUrl?: string;
  developerProjectsCount?: number;
  description: string;
  source: 'apps' | 'projects';
  category: string;
  categoryKey: string;
  categoryKeys?: string[];
  subCategory: string;
  subCategoryKey: string;
  subCategoryKeys?: string[];
  hasDistinctSubCategory?: boolean;
  subSubCategory?: string;
  subSubCategoryKey?: string;
  categoryHierarchy?: string[];
  iconUrl?: string;
  platformOS?: string[];
  platform: 'playStore' | 'github' | 'web' | 'other';
  links: {
    playStore?: string;
    appStore?: string;
    github?: string;
    website?: string;
    docs?: string;
  };
  featured?: boolean;
  isPaid?: boolean;
  price?: string;
  stars?: number;
  license?: string;
  archived?: boolean;
  stale?: boolean;
  addedAt?: string;
}

export interface SubCategoryOption {
  id: string;
  label: string;
  count: number;
  categoryKey: string;
}

export interface CategoryOption {
  id: string;
  label: string;
  count: number;
  subCategories: SubCategoryOption[];
}


export const SOURCE_TABS: { id: SourceFilter; label: string; shortLabel: string }[] = [
  { id: 'all', label: 'All Catalog', shortLabel: 'All' },
  { id: 'apps', label: 'Apps', shortLabel: 'Apps' },
  { id: 'projects', label: 'Projects', shortLabel: 'Projects' },
];

export const PLATFORM_FILTERS: { id: PlatformFilter; label: string }[] = [
  { id: 'android', label: 'Android' },
  { id: 'ios', label: 'iOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
  { id: 'macos', label: 'macOS' },
  { id: 'web', label: 'Web' },
];

export const DISTRIBUTION_FILTERS: { id: Exclude<DistributionFilter, 'all'>; label: string }[] = [
  { id: 'playStore', label: 'Play Store' },
  { id: 'openSource', label: 'Open Source' },
];

const OPEN_SOURCE_HOSTS_RE = /(?:github\.com|gitlab\.com|codeberg\.org|f-droid\.org)/i;

/** Returns true when an item links to a known open-source host or forge. */
export function isOpenSourceItem(item: ShowcaseItem): boolean {
  if (item.links.github) return true;
  return Boolean(item.links.website && OPEN_SOURCE_HOSTS_RE.test(item.links.website));
}

// SAFETY: rawPayload schema is generated and validated at prebuild by scripts/parse-showcase.js.
const rawItems = ('items' in rawPayload && Array.isArray(rawPayload.items) ? rawPayload.items : []) as ShowcaseItem[];
export const ALL_SHOWCASE_ITEMS: ShowcaseItem[] = rawItems;

/** Precomputed count of items marked with featured: true in the static payload. */
export const FEATURED_COUNT = ALL_SHOWCASE_ITEMS.filter((i) => i.featured).length;

export interface ShowcaseSearchEntry {
  fullText: string;
  compactText: string;
  words: string[];
  title: string;
  titleWords: string[];
  developer: string;
  categoryText: string;
}

/** Normalizes text for accent-insensitive, punctuation-tolerant showcase search. */
export function normalizeSearchText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00d7/g, 'x')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, '-')
    .toLowerCase();
}

function extractRepoSlug(url?: string): string {
  if (!url) return '';
  const match = url.match(/(?:github\.com|gitlab\.com|codeberg\.org)\/[^/]+\/([^/?#]+)/i);
  const slug = match?.[1];
  if (!slug) return '';
  return `${slug} ${slug.replace(/[-_]+/g, ' ')}`;
}

let showcaseSearchIndexCache: Map<string, ShowcaseSearchEntry> | null = null;

export function getShowcaseSearchIndex(): Map<string, ShowcaseSearchEntry> {
  if (showcaseSearchIndexCache) return showcaseSearchIndexCache;

  const index = new Map<string, ShowcaseSearchEntry>();
  for (const item of ALL_SHOWCASE_ITEMS) {
    const title = normalizeSearchText(item.title);
    const titleWords = title.split(/[^a-z0-9]+/).filter(Boolean);
    const developer = normalizeSearchText(item.developer);
    const categoryText = normalizeSearchText(
      [
        item.category || '',
        item.subCategory || '',
        ...(item.categoryKeys || []).map((k) => k.replace(/-/g, ' ')),
        ...(item.subCategoryKeys || []).map((k) => k.replace(/--?/g, ' ')),
      ].join(' ')
    );
    const metadataParts = [
      ...(item.platformOS || []),
      item.source === 'apps' ? 'app apps' : 'project projects',
      item.links.playStore ? 'play store playstore google play' : '',
      item.links.appStore ? 'app store appstore' : '',
      item.links.github ? 'github' : '',
      isOpenSourceItem(item) ? 'open source opensource foss' : '',
      item.isPaid ? 'paid premium' : 'free',
      item.featured ? "editor's choice editors choice featured" : '',
      extractRepoSlug(item.links.github),
      extractRepoSlug(item.links.website),
    ].filter(Boolean);

    const fullText = normalizeSearchText(
      [item.title, item.developer, item.description, categoryText, ...metadataParts].join(' ')
    );
    const words = fullText.split(/[^a-z0-9]+/).filter(Boolean);
    const compactText = words.join('');

    index.set(item.id, {
      fullText,
      compactText,
      words,
      title,
      titleWords,
      developer,
      categoryText,
    });
  }

  showcaseSearchIndexCache = index;
  return index;
}

// SAFETY: categories mapping is generated and validated at prebuild by scripts/parse-showcase.js.
const rawCategories = (
  'categories' in rawPayload && rawPayload.categories
    ? rawPayload.categories
    : { all: [], apps: [], projects: [] }
) as Record<SourceFilter, CategoryOption[]>;
export const CATEGORIES_BY_SOURCE: Record<SourceFilter, CategoryOption[]> = rawCategories;

/** Mulberry32 deterministic PRNG for unbiased seeded shuffling. */
function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Fisher-Yates shuffle when a seed is provided. */
export function shuffleItems<T>(array: T[], seed?: number): T[] {
  const result = [...array];
  const nextRand = seed !== undefined ? createSeededRandom(seed) : Math.random;
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Splits composite developer strings (such as "Dev1, Dev2" or "A & B") into individual names. */
export function parseDevelopers(devString?: string): string[] {
  if (!devString) return [];
  return devString
    .split(/\s*&\s*|\s*,\s*|\s+and\s+|\s*\/\s*/i)
    .map((d) => d.trim())
    .filter(Boolean);
}

/** Precomputed creation counts keyed by lowercase developer name across all showcase items. */
export const DEVELOPER_CREATION_COUNTS: Map<string, number> = (() => {
  const counts = new Map<string, number>();
  for (const item of ALL_SHOWCASE_ITEMS) {
    for (const dev of parseDevelopers(item.developer)) {
      const key = dev.toLowerCase().trim();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
})();

/** Returns the number of showcase creations attributed to an individual developer. */
export function getDeveloperCreationCount(devName: string): number {
  return DEVELOPER_CREATION_COUNTS.get(devName.toLowerCase().trim()) ?? 1;
}
