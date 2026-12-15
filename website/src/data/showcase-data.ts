import rawPayload from './showcase-items.json';

export type SourceFilter = 'all' | 'apps' | 'projects';

export type PricingFilter = 'all' | 'free' | 'paid';

export type PlatformFilter = 'all' | 'android' | 'ios' | 'windows' | 'linux' | 'macos' | 'web';

export type DistributionFilter = 'all' | 'playStore' | 'openSource';

export type SortMode = 'featured' | 'random' | 'az' | 'za' | 'category';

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

/** Precomputed lowercase search corpus keyed by item ID to avoid per-keystroke string allocations. */
export const SHOWCASE_SEARCH_INDEX: Map<string, string> = new Map(
  ALL_SHOWCASE_ITEMS.map((item) => [
    item.id,
    `${item.title} ${item.developer} ${item.description} ${item.category || ''} ${item.subCategory || ''}`.toLowerCase(),
  ])
);

// SAFETY: categories mapping is generated and validated at prebuild by scripts/parse-showcase.js.
const rawCategories = (
  'categories' in rawPayload && rawPayload.categories
    ? rawPayload.categories
    : { all: [], apps: [], projects: [] }
) as Record<SourceFilter, CategoryOption[]>;
export const CATEGORIES_BY_SOURCE: Record<SourceFilter, CategoryOption[]> = rawCategories;

/** Deterministic Fisher-Yates shuffle when a seed is provided. */
export function shuffleItems<T>(array: T[], seed?: number): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = seed !== undefined
      ? Math.floor((Math.sin(seed + i) * 10000) % 1 * (i + 1) + (i + 1)) % (i + 1)
      : Math.floor(Math.random() * (i + 1));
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
