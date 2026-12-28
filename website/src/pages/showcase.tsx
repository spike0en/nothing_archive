import React, { useState, useMemo, useEffect, useRef, useCallback, useDeferredValue, Suspense } from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import { useHistory, useLocation } from '@docusaurus/router';
import ExecutionEnvironment from '@docusaurus/ExecutionEnvironment';
import {
  FaMagnifyingGlass,
  FaArrowRight,
  FaShuffle,
  FaXmark,
  FaChevronDown,
  FaRotateLeft,
  FaSliders,
  FaArrowDownAZ,
  FaArrowDownZA,
  FaFolder,
  FaCrown,
  FaBookmark,
  FaStar,
  FaClock,
  FaPlus,
  FaShareNodes,
} from 'react-icons/fa6';
import clsx from 'clsx';
import ShowcaseCard from '../components/ShowcaseCard';
import ShowcaseSidebar from '../components/ShowcaseSidebar';
import { LuPanelLeft } from 'react-icons/lu';
import ShowcaseFilterDrawer from '../components/ShowcaseFilterDrawer';
import { useShowcaseBookmarks } from '../utils/useShowcaseBookmarks';

const LazyShowcaseSubmitModal = React.lazy(() => import('../components/ShowcaseSubmitModal'));
import {
  ALL_SHOWCASE_ITEMS,
  FEATURED_COUNT,
  getShowcaseSearchIndex,
  CATEGORIES_BY_SOURCE,
  PLATFORM_FILTERS,
  shuffleItems,
  parseDevelopers,
  isOpenSourceItem,
  normalizeSearchText,
  type SourceFilter,
  type PlatformFilter,
  type DistributionFilter,
  type PricingFilter,
  type SortMode,
  type ShowcaseItem,
  type ShowcaseSearchEntry,
  type SubCategoryOption,
} from '../data/showcase-data';
import { useClickOutside } from '../utils/useClickOutside';
import styles from './showcase.module.css';

// Batch pagination size cleanly divisible by 1, 2, 3, and 4 column grid layouts
const PAGE_SIZE = 24;

const BASE_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });
const DEFAULT_COLLATOR = new Intl.Collator();

interface ParsedSearchToken {
  raw: string;
  clean: string;
}

interface SortOption {
  id: SortMode;
  label: string;
  icon: React.ReactElement;
}

const SORT_OPTIONS: SortOption[] = [
  { id: 'random', label: 'Random', icon: <FaShuffle size={12} /> },
  { id: 'newest', label: 'Latest Added', icon: <FaClock size={12} /> },
  { id: 'stars', label: 'Stars', icon: <FaStar size={12} /> },
  { id: 'az', label: 'Title (A → Z)', icon: <FaArrowDownAZ size={12} /> },
  { id: 'za', label: 'Title (Z → A)', icon: <FaArrowDownZA size={12} /> },
  { id: 'category', label: 'Category', icon: <FaFolder size={12} /> },
];

interface ShowcaseUrlState {
  onlyFeatured: boolean;
  onlySaved: boolean;
  savedSlugs: string[];
  source: SourceFilter;
  pricing: PricingFilter;
  category: string;
  subCategory: string;
  platform: PlatformFilter;
  distribution: DistributionFilter;
  developer: string | null;
  search: string;
  sort: SortMode;
}

function isPlatformFilter(value: string | null): value is PlatformFilter {
  return (
    value === 'all' ||
    value === 'android' ||
    value === 'ios' ||
    value === 'windows' ||
    value === 'linux' ||
    value === 'macos' ||
    value === 'web'
  );
}

function isSortMode(value: string | null): value is SortMode {
  return (
    value === 'random' ||
    value === 'featured' ||
    value === 'newest' ||
    value === 'stars' ||
    value === 'az' ||
    value === 'za' ||
    value === 'category'
  );
}

const VALID_SHOWCASE_SLUGS = new Set(ALL_SHOWCASE_ITEMS.map((item) => item.slug));

function parseUrlState(searchStr: string): ShowcaseUrlState {
  const params = new URLSearchParams(searchStr);
  const onlyFeatured = params.get('featured') === 'true';
  const rawSaved = params.get('saved');
  const savedSlugs =
    rawSaved && rawSaved !== 'true'
      ? Array.from(
          new Set(
            rawSaved
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s && VALID_SHOWCASE_SLUGS.has(s)),
          ),
        ).slice(0, VALID_SHOWCASE_SLUGS.size)
      : [];
  const onlySaved = rawSaved === 'true' || savedSlugs.length > 0;

  const rawSource = params.get('source') || params.get('type');
  const source: SourceFilter = rawSource === 'apps' || rawSource === 'projects' ? rawSource : 'all';

  const rawPricing = params.get('pricing');
  const pricing: PricingFilter = rawPricing === 'paid' ? 'paid' : (rawPricing === 'free' ? 'free' : 'all');

  const category = params.get('category') || 'all';
  const subCategory = params.get('subcategory') || params.get('sub') || 'all';

  const rawPlatform = params.get('platform');
  const platform: PlatformFilter = isPlatformFilter(rawPlatform) ? rawPlatform : 'all';

  const rawDistribution = params.get('via') || params.get('distribution');
  const distribution: DistributionFilter =
    rawDistribution === 'playStore'
      ? 'playStore'
      : (rawDistribution === 'openSource' || rawDistribution === 'github' ? 'openSource' : 'all');

  const developer = params.get('dev') || params.get('developer') || null;
  const search = params.get('q') || params.get('search') || '';

  const rawSort = params.get('sort');
  const sort: SortMode = isSortMode(rawSort) ? rawSort : 'random';

  return {
    onlyFeatured,
    onlySaved,
    savedSlugs,
    source,
    pricing,
    category,
    subCategory,
    platform,
    distribution,
    developer,
    search,
    sort,
  };
}

function buildUrlSearch(state: ShowcaseUrlState): string {
  const params = new URLSearchParams();
  if (state.onlyFeatured) params.set('featured', 'true');
  if (state.savedSlugs.length > 0) params.set('saved', state.savedSlugs.join(','));
  else if (state.onlySaved) params.set('saved', 'true');
  if (state.source !== 'all') params.set('source', state.source);
  if (state.source === 'apps' && state.pricing !== 'all') params.set('pricing', state.pricing);
  if (state.category !== 'all') params.set('category', state.category);
  if (state.subCategory !== 'all') params.set('subcategory', state.subCategory);
  if (state.platform !== 'all') params.set('platform', state.platform);
  if (state.distribution !== 'all') params.set('via', state.distribution);
  if (state.developer) params.set('dev', state.developer);
  if (state.search.trim()) params.set('q', state.search.trim());
  if (state.sort !== 'random') params.set('sort', state.sort);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/**
 * Checks whether an alphanumeric token matches concatenated adjacent words starting at word boundaries.
 * Prevents false substring matches across internal word boundaries (such as 'glyph eyes' matching 'hey').
 */
function matchesCompoundWord(words: string[], token: string): boolean {
  for (let i = 0; i < words.length; i++) {
    let combined = '';
    for (let j = i; j < words.length; j++) {
      combined += words[j];
      if (combined === token || combined.startsWith(token)) return true;
      if (combined.length > token.length) break;
    }
  }
  return false;
}

/** Matches a precomputed search entry against normalized query tokens with word-boundary handling for 1-char tokens. */
function matchesSearchEntry(
  entry: ShowcaseSearchEntry,
  cleanQuery: string,
  parsedTokens: ParsedSearchToken[]
): boolean {
  const matchesAllTokens = parsedTokens.every(({ raw, clean }) => {
    if (clean.length === 1) {
      return entry.words.some((w) => w.startsWith(clean));
    }
    if (clean.length === 0) {
      return entry.fullText.includes(raw);
    }
    return (
      entry.fullText.includes(raw) ||
      (clean !== raw && entry.fullText.includes(clean)) ||
      (entry.compactText.includes(clean) && matchesCompoundWord(entry.words, clean))
    );
  });

  if (matchesAllTokens) return true;

  if (parsedTokens.length === 1 && parsedTokens[0].clean === cleanQuery) {
    return false;
  }

  return (
    cleanQuery.length >= 2 &&
    (entry.fullText.includes(cleanQuery) ||
      (entry.compactText.includes(cleanQuery) && matchesCompoundWord(entry.words, cleanQuery)))
  );
}

/** Scores search relevance so exact and title matches surface ahead of description or metadata matches. */
function getSearchRelevanceScore(
  entry: ShowcaseSearchEntry,
  normalizedQuery: string,
  parsedTokens: ParsedSearchToken[]
): number {
  if (entry.title === normalizedQuery) return 100;
  if (entry.title.startsWith(normalizedQuery)) return 80;
  if (entry.title.includes(normalizedQuery)) return 65;

  const { titleWords } = entry;
  const allInTitle = parsedTokens.every(({ raw, clean }) => {
    if (clean.length === 1) return titleWords.some((w) => w.startsWith(clean));
    if (clean.length === 0) return entry.title.includes(raw);
    return entry.title.includes(raw) || entry.title.includes(clean) || matchesCompoundWord(titleWords, clean);
  });
  if (allInTitle) return 50;

  if (entry.developer === normalizedQuery || entry.developer.includes(normalizedQuery)) return 40;
  if (entry.categoryText.includes(normalizedQuery)) return 25;
  return 10;
}

function CustomSortDropdown({
  value,
  options,
  onChange,
}: {
  value: SortMode;
  options: SortOption[];
  onChange: (mode: SortMode) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useClickOutside(dropdownRef, () => setIsOpen(false), isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const selectedIdx = Math.max(0, options.findIndex((o) => o.id === value));
    optionRefs.current[selectedIdx]?.focus();
  }, [isOpen, options, value]);

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
      return;
    }
    const focusedIdx = optionRefs.current.findIndex((el) => el === document.activeElement);
    let nextIdx: number | null = null;
    if (e.key === 'ArrowDown') nextIdx = (focusedIdx + 1) % options.length;
    else if (e.key === 'ArrowUp') nextIdx = (focusedIdx - 1 + options.length) % options.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = options.length - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      optionRefs.current[nextIdx]?.focus();
    }
  };

  const selectedOption = options.find((o) => o.id === value) || options[0];

  return (
    <div className={styles.customSortDropdown} ref={dropdownRef}>
      <button
        ref={triggerRef}
        type="button"
        className={clsx(styles.sortTriggerBtn, isOpen && styles.sortTriggerBtnActive)}
        onClick={() => setIsOpen((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !isOpen) {
            e.preventDefault();
            setIsOpen(true);
          }
        }}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label="Select sort order"
      >
        <span className={styles.sortTriggerIcon}>{selectedOption?.icon}</span>
        <span className={styles.sortTriggerLabel}>{selectedOption?.label}</span>
        <FaChevronDown
          size={10}
          style={{
            transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 0.15s ease',
          }}
        />
      </button>

      {isOpen && (
        <div className={styles.sortMenuPanel} role="listbox" onKeyDown={handleMenuKeyDown}>
          {options.map((opt, idx) => (
            <button
              key={opt.id}
              ref={(el) => {
                optionRefs.current[idx] = el;
              }}
              type="button"
              role="option"
              aria-selected={opt.id === value}
              className={clsx(
                styles.sortMenuItem,
                opt.id === value && styles.sortMenuItemActive
              )}
              onClick={() => {
                onChange(opt.id);
                setIsOpen(false);
                triggerRef.current?.focus();
              }}
            >
              <span className={styles.sortMenuIcon}>{opt.icon}</span>
              <span>{opt.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const SESSION_SEED_KEY = 'nothing_showcase_seed';

/**
 * Restores the deterministic shuffle seed from URL params or sessionStorage.
 * Generates and stores a new seed on first visit.
 */
function getOrInitSeed(searchStr?: string): number {
  if (!ExecutionEnvironment.canUseDOM) return 42;
  try {
    if (searchStr) {
      const params = new URLSearchParams(searchStr);
      const urlSeed = params.get('seed');
      if (urlSeed && !isNaN(Number(urlSeed))) {
        const parsed = parseInt(urlSeed, 10);
        if (parsed > 0) {
          window.sessionStorage.setItem(SESSION_SEED_KEY, String(parsed));
          return parsed;
        }
      }
    }
    const saved = window.sessionStorage.getItem(SESSION_SEED_KEY);
    if (saved) {
      const parsed = parseInt(saved, 10);
      if (!isNaN(parsed) && parsed > 0) {
        return parsed;
      }
    }
    const newSeed = Math.floor(Math.random() * 100000) + 1;
    window.sessionStorage.setItem(SESSION_SEED_KEY, String(newSeed));
    return newSeed;
  } catch {
    return 42;
  }
}

function generateAndSaveNewSeed(): number {
  const newSeed = Math.floor(Math.random() * 100000) + 1;
  if (ExecutionEnvironment.canUseDOM) {
    try {
      window.sessionStorage.setItem(SESSION_SEED_KEY, String(newSeed));
    } catch {}
  }
  return newSeed;
}

export default function ShowcasePage(): React.JSX.Element {
  const history = useHistory();
  const location = useLocation();

  const { bookmarks, toggleBookmark, importBookmarks } = useShowcaseBookmarks();
  const [onlyFeatured, setOnlyFeaturedState] = useState<boolean>(false);
  const [onlySaved, setOnlySavedState] = useState<boolean>(false);
  const [savedSlugs, setSavedSlugsState] = useState<string[]>([]);
  const [isSubmitOpen, setIsSubmitOpen] = useState<boolean>(false);
  const [shareCopied, setShareCopied] = useState<boolean>(false);
  const [source, setSourceState] = useState<SourceFilter>('all');
  const [pricing, setPricingState] = useState<PricingFilter>('all');
  const [selectedCategory, setSelectedCategoryState] = useState<string>('all');
  const [selectedSubCategory, setSelectedSubCategoryState] = useState<string>('all');
  const [selectedPlatform, setSelectedPlatformState] = useState<PlatformFilter>('all');
  const [selectedDistribution, setSelectedDistributionState] = useState<DistributionFilter>('all');
  const [selectedDeveloper, setSelectedDeveloperState] = useState<string | null>(null);
  const [searchQuery, setSearchQueryState] = useState<string>('');
  const [sortMode, setSortModeState] = useState<SortMode>('random');
  const deferredSearchQuery = useDeferredValue(searchQuery);

  // Start with deterministic SSR seed (42) to prevent hydration mismatch; mount effect restores session seed.
  const [shuffleSeed, setShuffleSeed] = useState<number>(42);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [isFilterDrawerOpen, setIsFilterDrawerOpen] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const stateRef = useRef<ShowcaseUrlState>({
    onlyFeatured: false,
    onlySaved: false,
    savedSlugs: [],
    source: 'all',
    pricing: 'all',
    category: 'all',
    subCategory: 'all',
    platform: 'all',
    distribution: 'all',
    developer: null,
    search: '',
    sort: 'random',
  });
  stateRef.current = {
    onlyFeatured,
    onlySaved,
    savedSlugs,
    source,
    pricing,
    category: selectedCategory,
    subCategory: selectedSubCategory,
    platform: selectedPlatform,
    distribution: selectedDistribution,
    developer: selectedDeveloper,
    search: searchQuery,
    sort: sortMode,
  };

  // Synchronize state when browser navigation events (Back/Forward) update location.search
  useEffect(() => {
    const parsed = parseUrlState(location.search);
    setOnlyFeaturedState(parsed.onlyFeatured);
    setOnlySavedState(parsed.onlySaved);
    setSavedSlugsState(parsed.savedSlugs);
    setSourceState(parsed.source);
    setPricingState(parsed.pricing);
    setSelectedCategoryState(parsed.category);
    setSelectedSubCategoryState(parsed.subCategory);
    setSelectedPlatformState(parsed.platform);
    setSelectedDistributionState(parsed.distribution);
    setSelectedDeveloperState(parsed.developer);
    setSortModeState(parsed.sort);

    const params = new URLSearchParams(location.search);
    const urlSeed = params.get('seed');
    if (urlSeed && !isNaN(Number(urlSeed))) {
      const parsedSeed = parseInt(urlSeed, 10);
      if (parsedSeed > 0) {
        setShuffleSeed(parsedSeed);
        try {
          window.sessionStorage.setItem(SESSION_SEED_KEY, String(parsedSeed));
        } catch {}
      }
    }

    // Prevent overwriting local search input state during active typing or trailing whitespace
    setSearchQueryState((prev) => {
      if (prev.trim() === parsed.search.trim()) {
        return prev;
      }
      return parsed.search;
    });
  }, [location.search]);

  // Uses stateRef so callback identity stays stable across filter changes.
  const applyState = useCallback(
    (
      updater: (prev: ShowcaseUrlState) => ShowcaseUrlState,
      options?: { replace?: boolean }
    ) => {
      const next = updater(stateRef.current);
      stateRef.current = next;

      setOnlyFeaturedState(next.onlyFeatured);
      setOnlySavedState(next.onlySaved);
      setSavedSlugsState(next.savedSlugs);
      setSourceState(next.source);
      setPricingState(next.pricing);
      setSelectedCategoryState(next.category);
      setSelectedSubCategoryState(next.subCategory);
      setSelectedPlatformState(next.platform);
      setSelectedDistributionState(next.distribution);
      setSelectedDeveloperState(next.developer);
      setSearchQueryState(next.search);
      setSortModeState(next.sort);

      const targetSearch = buildUrlSearch(next);
      if (targetSearch !== location.search) {
        if (options?.replace) {
          history.replace({ pathname: location.pathname, search: targetSearch });
        } else {
          history.push({ pathname: location.pathname, search: targetSearch });
        }
      }
    },
    [history, location.pathname, location.search]
  );

  // Compute item counts for each catalog source partition
  const sourceCounts = useMemo(() => {
    const appsCount = ALL_SHOWCASE_ITEMS.filter((i) => i.source === 'apps').length;
    const projectsCount = ALL_SHOWCASE_ITEMS.filter((i) => i.source === 'projects').length;
    return {
      all: ALL_SHOWCASE_ITEMS.length,
      apps: appsCount,
      projects: projectsCount,
    };
  }, []);

  // Focus showcase search input on '/' when not typing in editable fields.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/') return;

      const activeEl = document.activeElement;
      if (activeEl === searchInputRef.current) return;

      const isEditable =
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.hasAttribute('contenteditable'));

      if (!isEditable) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Restore or initialize deterministic session seed on client mount
  useEffect(() => {
    const seed = getOrInitSeed(location.search);
    setShuffleSeed(seed);
  }, []);

  // Available broad categories extracted from markdown docs for active source
  const availableCategories = useMemo(() => {
    return CATEGORIES_BY_SOURCE[source] || CATEGORIES_BY_SOURCE.all || [];
  }, [source]);

  // Active broad category data record
  const activeCategoryData = useMemo(() => {
    if (selectedCategory === 'all') return null;
    return availableCategories.find((c) => c.id === selectedCategory) || null;
  }, [availableCategories, selectedCategory]);

  // Dynamic subcategories based on selectedCategory (Progressive Disclosure)
  const availableSubCategories = useMemo<SubCategoryOption[]>(() => {
    if (activeCategoryData) {
      return activeCategoryData.subCategories;
    }
    return [];
  }, [activeCategoryData]);

  // Debounced search query synchronization with URL query parameter
  useEffect(() => {
    const current = parseUrlState(location.search);
    if (current.search === searchQuery) return;

    const timer = setTimeout(() => {
      const nextState: ShowcaseUrlState = {
        onlyFeatured,
        onlySaved,
        savedSlugs,
        source,
        pricing: pricing,
        category: selectedCategory,
        subCategory: selectedSubCategory,
        platform: selectedPlatform,
        distribution: selectedDistribution,
        developer: selectedDeveloper,
        search: searchQuery,
        sort: sortMode,
      };
      const targetSearch = buildUrlSearch(nextState);
      if (targetSearch !== location.search) {
        history.replace({ pathname: location.pathname, search: targetSearch });
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [
    searchQuery,
    onlyFeatured,
    onlySaved,
    savedSlugs,
    source,
    pricing,
    selectedCategory,
    selectedSubCategory,
    selectedPlatform,
    selectedDistribution,
    selectedDeveloper,
    sortMode,
    history,
    location.pathname,
    location.search,
  ]);

  // Base list processed with sorting / randomization
  const sortedBaseItems = useMemo<ShowcaseItem[]>(() => {
    const list = [...ALL_SHOWCASE_ITEMS];

    if (sortMode === 'newest') {
      return list.sort((a, b) => {
        const addedA = a.addedAt || '';
        const addedB = b.addedAt || '';
        if (addedA !== addedB) return addedB > addedA ? 1 : -1;
        if (a.featured && !b.featured) return -1;
        if (!a.featured && b.featured) return 1;
        return BASE_COLLATOR.compare(a.title, b.title);
      });
    }
    if (sortMode === 'stars') {
      return list.sort((a, b) => {
        const sa = a.stars ?? -1;
        const sb = b.stars ?? -1;
        if (sb !== sa) return sb - sa;
        if (a.featured && !b.featured) return -1;
        if (!a.featured && b.featured) return 1;
        return BASE_COLLATOR.compare(a.title, b.title);
      });
    }
    if (sortMode === 'az') {
      return list.sort((a, b) => BASE_COLLATOR.compare(a.title, b.title));
    }
    if (sortMode === 'za') {
      return list.sort((a, b) => BASE_COLLATOR.compare(b.title, a.title));
    }
    if (sortMode === 'category') {
      return list.sort((a, b) =>
        DEFAULT_COLLATOR.compare(a.category, b.category) ||
        DEFAULT_COLLATOR.compare(a.subCategory || '', b.subCategory || '') ||
        (a.featured === b.featured ? 0 : a.featured ? -1 : 1) ||
        BASE_COLLATOR.compare(a.title, b.title)
      );
    }
    return shuffleItems(list, shuffleSeed);
  }, [sortMode, shuffleSeed]);

  // Dynamically compute platform filters that exist for the selected source catalog
  const availablePlatforms = useMemo(() => {
    let filters = PLATFORM_FILTERS;

    if (source === 'apps') {
      filters = filters.filter((p) => p.id === 'android' || p.id === 'ios');
    }

    return filters;
  }, [source]);

  const handleSelectDeveloper = useCallback((devName: string) => {
    applyState((prev) => {
      const isAlreadySelected =
        prev.developer !== null &&
        prev.developer.toLowerCase().trim() === devName.toLowerCase().trim();
      if (isAlreadySelected) {
        return {
          ...prev,
          developer: null,
        };
      }
      return {
        onlyFeatured: false,
        onlySaved: false,
        savedSlugs: [],
        source: 'all',
        pricing: 'all',
        category: 'all',
        subCategory: 'all',
        platform: 'all',
        distribution: 'all',
        developer: devName,
        search: '',
        sort: 'az',
      };
    });
  }, [applyState]);

  const handleClearDeveloper = () => {
    applyState((prev) => ({
      ...prev,
      developer: null,
    }));
  };

  const handleResetFilters = useCallback(() => {
    applyState(() => ({
      onlyFeatured: false,
      onlySaved: false,
      savedSlugs: [],
      source: 'all',
      pricing: 'all',
      category: 'all',
      subCategory: 'all',
      platform: 'all',
      distribution: 'all',
      developer: null,
      search: '',
      sort: 'random',
    }));
    setShuffleSeed(generateAndSaveNewSeed());
  }, [applyState]);

  /**
   * Toggles the Editor's Choice filter mode on or off.
   */
  const handleToggleFeatured = () => {
    applyState((prev) => ({
      ...prev,
      onlyFeatured: !prev.onlyFeatured,
    }));
  };

  const handleToggleSaved = () => {
    applyState((prev) => ({
      ...prev,
      onlySaved: !prev.onlySaved,
      savedSlugs: [],
    }));
  };

  const handleShareSaved = async () => {
    if (globalThis.navigator?.clipboard === undefined || bookmarks.size === 0) return;
    const shareUrl = `${window.location.origin}${location.pathname}?saved=${Array.from(bookmarks).join(',')}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 1800);
    } catch {
      // Clipboard writes can fail in restricted browser contexts.
    }
  };

  const handleImportShared = () => {
    if (savedSlugs.length === 0) return;
    importBookmarks(savedSlugs);
    applyState((prev) => ({
      ...prev,
      onlySaved: true,
      savedSlugs: [],
    }));
  };

  const handleSelectSource = (newSource: SourceFilter) => {
    applyState((prev) => ({
      ...prev,
      source: newSource,
      pricing: 'all',
      category: 'all',
      subCategory: 'all',
      platform: 'all',
      distribution: 'all',
    }));
  };

  const handleSelectCategory = (categoryId: string) => {
    applyState((prev) => ({
      ...prev,
      category: categoryId,
      subCategory: 'all',
    }));
  };

  const handleSelectSubCategory = (subCatId: string) => {
    applyState((prev) => ({
      ...prev,
      subCategory: subCatId,
    }));
  };

  const handleSelectTagCategory = useCallback((categoryId: string) => {
    applyState((prev) => {
      const isAlreadySelected = prev.category === categoryId && prev.subCategory === 'all';
      return {
        ...prev,
        category: isAlreadySelected ? 'all' : categoryId,
        subCategory: 'all',
      };
    });
  }, [applyState]);

  const handleSelectTagSubCategory = useCallback((categoryId: string, subCatId: string) => {
    applyState((prev) => {
      const isAlreadySelected = prev.category === categoryId && prev.subCategory === subCatId;
      return {
        ...prev,
        category: categoryId,
        subCategory: isAlreadySelected ? 'all' : subCatId,
      };
    });
  }, [applyState]);

  // Compute live Free vs Paid counts strictly for the Apps catalog
  const pricingCounts = useMemo(() => {
    const apps = ALL_SHOWCASE_ITEMS.filter((item) => item.source === 'apps');
    let paid = 0;
    let free = 0;
    for (const app of apps) {
      if (app.isPaid) paid++;
      else free++;
    }
    return { all: apps.length, free, paid };
  }, []);

  const handleSelectPricing = (newPricing: PricingFilter) => {
    applyState((prev) => ({
      ...prev,
      pricing: newPricing,
    }));
  };

  const handleSelectPlatform = (platformId: PlatformFilter) => {
    applyState((prev) => ({
      ...prev,
      platform: platformId,
    }));
  };

  const handleSelectDistribution = (distributionId: DistributionFilter) => {
    applyState((prev) => ({
      ...prev,
      distribution: distributionId,
    }));
  };

  const handleSelectSortMode = (mode: SortMode) => {
    if (mode === 'random') {
      setShuffleSeed(generateAndSaveNewSeed());
    }
    applyState((prev) => ({
      ...prev,
      sort: mode,
    }));
  };

  // Multi-dimensional filtering logic with relevance ranking for search and Editor's Choice boost
  const filteredItems = useMemo(() => {
    const normalizedQuery = normalizeSearchText(deferredSearchQuery.trim());
    const searchIndex = normalizedQuery ? getShowcaseSearchIndex() : null;
    const parsedTokens: ParsedSearchToken[] = normalizedQuery
      ? normalizedQuery
          .split(/\s+/)
          .filter(Boolean)
          .map((raw) => ({ raw, clean: raw.replace(/[^a-z0-9]/g, '') }))
      : [];
    const cleanQuery = normalizedQuery ? normalizedQuery.replace(/[^a-z0-9]/g, '') : '';

    const savedSlugSet = savedSlugs.length > 0 ? new Set(savedSlugs) : null;

    const matched = sortedBaseItems.filter((item) => {
      if (onlyFeatured && !item.featured) return false;
      if (onlySaved) {
        if (savedSlugSet) {
          if (!savedSlugSet.has(item.slug)) return false;
        } else if (!bookmarks.has(item.slug)) {
          return false;
        }
      }
      if (source !== 'all' && item.source !== source) return false;

      if (source === 'apps' && pricing !== 'all') {
        if (pricing === 'paid' && !item.isPaid) return false;
        if (pricing === 'free' && item.isPaid) return false;
      }

      if (selectedCategory !== 'all' && !(item.categoryKeys || [item.categoryKey]).includes(selectedCategory)) return false;
      if (selectedSubCategory !== 'all' && !(item.subCategoryKeys || [item.subCategoryKey]).includes(selectedSubCategory)) return false;
      if (selectedPlatform !== 'all' && !(item.platformOS || []).includes(selectedPlatform)) return false;
      if (selectedDistribution === 'playStore' && !item.links.playStore) return false;
      if (selectedDistribution === 'openSource' && !isOpenSourceItem(item)) return false;

      if (selectedDeveloper) {
        const target = selectedDeveloper.toLowerCase().trim();
        const rawMatch = item.developer.toLowerCase().trim() === target;
        const devMatch = parseDevelopers(item.developer).some((d) => d.toLowerCase().trim() === target);
        if (!rawMatch && !devMatch) return false;
      }

      if (searchIndex) {
        const searchEntry = searchIndex.get(item.id);
        if (!searchEntry || !matchesSearchEntry(searchEntry, cleanQuery, parsedTokens)) {
          return false;
        }
      }

      return true;
    });

    const isFilterOrSearchActive =
      onlyFeatured ||
      onlySaved ||
      source !== 'all' ||
      selectedCategory !== 'all' ||
      selectedSubCategory !== 'all' ||
      selectedPlatform !== 'all' ||
      selectedDistribution !== 'all' ||
      Boolean(selectedDeveloper) ||
      normalizedQuery.length > 0;

    // Rank by search relevance only for default/featured sorts so explicit sorts are preserved.
    if (searchIndex && (sortMode === 'random' || sortMode === 'featured')) {
      const scored = matched.map((item) => {
        const entry = searchIndex.get(item.id);
        return {
          item,
          score: entry ? getSearchRelevanceScore(entry, normalizedQuery, parsedTokens) : 0,
        };
      });
      scored.sort((a, b) => {
        if (a.score !== b.score) return b.score - a.score;
        if (a.item.featured && !b.item.featured) return -1;
        if (!a.item.featured && b.item.featured) return 1;
        return 0;
      });
      return scored.map((entry) => entry.item);
    }

    // Boost Editor's Choice items to the top only for default/featured sorts when filters are active.
    if (isFilterOrSearchActive && (sortMode === 'random' || sortMode === 'featured')) {
      return [...matched].sort((a, b) => {
        if (a.featured && !b.featured) return -1;
        if (!a.featured && b.featured) return 1;
        return 0;
      });
    }

    // Root view and category sort retain natural base order
    return matched;
  }, [
    sortedBaseItems,
    onlyFeatured,
    onlySaved,
    savedSlugs,
    bookmarks,
    source,
    pricing,
    selectedCategory,
    selectedSubCategory,
    selectedPlatform,
    selectedDistribution,
    selectedDeveloper,
    deferredSearchQuery,
    sortMode,
  ]);

  // Reset visible page count when filters change
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [
    onlyFeatured,
    onlySaved,
    savedSlugs,
    source,
    pricing,
    selectedCategory,
    selectedSubCategory,
    selectedPlatform,
    selectedDistribution,
    selectedDeveloper,
    deferredSearchQuery,
    sortMode,
  ]);

  const visibleItems = useMemo(() => {
    return filteredItems.slice(0, visibleCount);
  }, [filteredItems, visibleCount]);

  const handleLoadMore = () => {
    setVisibleCount((prev) => prev + PAGE_SIZE);
  };

  // Count active non-default filters to display badge on Filter button
  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (onlyFeatured) count++;
    if (onlySaved) count++;
    if (source !== 'all') count++;
    if (source === 'apps' && pricing !== 'all') count++;
    if (selectedCategory !== 'all') count++;
    if (selectedSubCategory !== 'all') count++;
    if (selectedPlatform !== 'all') count++;
    if (selectedDistribution !== 'all') count++;
    if (selectedDeveloper !== null) count++;
    if (searchQuery.trim().length > 0) count++;
    return count;
  }, [
    onlyFeatured,
    onlySaved,
    source,
    pricing,
    selectedCategory,
    selectedSubCategory,
    selectedPlatform,
    selectedDistribution,
    selectedDeveloper,
    searchQuery,
  ]);

  const hasActiveFilters = activeFilterCount > 0;

  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);

  useEffect(() => {
    try {
      if (localStorage.getItem('showcase_sidebar_collapsed') === 'true') {
        setIsSidebarCollapsed(true);
      }
    } catch {
      // Ignore storage access failures in restricted browsing modes.
    }
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setIsSidebarCollapsed((prev) => {
      const next = !prev;
      if (ExecutionEnvironment.canUseDOM) {
        localStorage.setItem('showcase_sidebar_collapsed', String(next));
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!ExecutionEnvironment.canUseDOM) return;
    const handleEvent = () => handleToggleSidebar();
    window.addEventListener('toggle-showcase-sidebar', handleEvent);
    return () => window.removeEventListener('toggle-showcase-sidebar', handleEvent);
  }, [handleToggleSidebar]);


  return (
    <Layout
      title="Community Showcase"
      description="Explore apps and projects built by the Nothing community."
    >
      <div className={styles.showcasePage}>
        <div className={styles.glyphGrid} aria-hidden="true" />

        <div className="container">
          <header className={styles.header}>
            <div className={styles.headerLeft}>
              <h1 className={styles.title}>Community Showcase</h1>
              <p className={styles.subtitle}>
                Explore apps and projects built by the Nothing community.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setIsSubmitOpen(true)}
              className={styles.submitTriggerBtn}
            >
              <FaPlus size={11} aria-hidden="true" />
              <span>Submit App / Project</span>
            </button>
          </header>

          {/* Main Showcase Layout: Desktop Left Sidebar + Right Catalog Grid */}
          <div className={styles.showcaseLayout}>
            {/* Persistent Desktop Sidebar (>= 1024px) */}
            <ShowcaseSidebar
              source={source}
              onSelectSource={handleSelectSource}
              sourceCounts={sourceCounts}
              pricing={pricing}
              onSelectPricing={handleSelectPricing}
              pricingCounts={pricingCounts}
              selectedCategory={selectedCategory}
              onSelectCategory={handleSelectCategory}
              availableCategories={availableCategories}
              selectedSubCategory={selectedSubCategory}
              onSelectSubCategory={handleSelectSubCategory}
              availableSubCategories={availableSubCategories}
              selectedPlatform={selectedPlatform}
              onSelectPlatform={handleSelectPlatform}
              availablePlatforms={availablePlatforms}
              selectedDistribution={selectedDistribution}
              onSelectDistribution={handleSelectDistribution}
              isCollapsed={isSidebarCollapsed}
            />

            {/* Main Content Area */}
            <main className={styles.mainContent}>
              {/* Command toolbar */}
              <div className={styles.toolbar}>
                {/* Desktop Sidebar Toggle Button */}
                <button
                  type="button"
                  onClick={handleToggleSidebar}
                  className={clsx(
                    styles.sidebarTriggerBtn,
                    !isSidebarCollapsed && styles.sidebarTriggerBtnActive
                  )}
                  title={isSidebarCollapsed ? "Expand filters" : "Collapse filters"}
                  aria-label="Toggle filters sidebar"
                >
                  <LuPanelLeft size={15} />
                </button>
                {/* Integrated Search Input */}
                <div className={styles.searchSection}>
                  <FaMagnifyingGlass className={styles.searchIcon} size={14} />
                  <input
                    ref={searchInputRef}
                    type="text"
                    placeholder="Search by name, dev, or keyword..."
                    value={searchQuery}
                    onChange={(e) => setSearchQueryState(e.target.value)}
                    className={styles.searchInput}
                    aria-label="Search showcase creations"
                  />
                  {searchQuery ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQueryState('');
                        applyState((prev) => ({ ...prev, search: '' }), { replace: true });
                      }}
                      className={styles.clearSearchBtn}
                      title="Clear search"
                      aria-label="Clear search"
                    >
                      <FaXmark size={12} />
                    </button>
                  ) : (
                    <span className={styles.searchKeyHint}>/</span>
                  )}
                </div>

                {/* Actions: Filter Drawer Trigger (Mobile), Curated Quick Pill & Sort Dropdown */}
                <div className={styles.toolbarActions}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={onlyFeatured}
                    onClick={handleToggleFeatured}
                    className={clsx(
                      styles.featuredToggle,
                      onlyFeatured && styles.featuredToggleActive
                    )}
                    title="Filter by Editor's Choice"
                    aria-label="Filter by Editor's Choice"
                  >
                    <FaCrown size={11} />
                    <span className={styles.featuredToggleLabel}>Editor&apos;s Choice</span>
                    <span className={styles.featuredToggleCount}>{FEATURED_COUNT}</span>
                  </button>

                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={onlySaved}
                    onClick={handleToggleSaved}
                    className={clsx(
                      styles.featuredToggle,
                      onlySaved && styles.featuredToggleActive
                    )}
                    title="Show saved bookmarks"
                    aria-label={`Saved (${bookmarks.size})`}
                  >
                    <FaBookmark size={11} />
                    <span className={styles.featuredToggleLabel}>Saved</span>
                    <span className={styles.featuredToggleCount}>{bookmarks.size}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setIsFilterDrawerOpen(true)}
                    className={clsx(
                      styles.filterBtnMobile,
                      (hasActiveFilters || selectedCategory !== 'all') && styles.filterBtnActive
                    )}
                    title="Open detailed filter drawer"
                    aria-label="Open filter panel"
                    aria-expanded={isFilterDrawerOpen}
                    aria-controls="filter-sheet-drawer"
                  >
                    <FaSliders size={13} />
                    <span>Filters</span>
                    {activeFilterCount > 0 && (
                      <span className={styles.filterBadge}>{activeFilterCount}</span>
                    )}
                  </button>

                  <CustomSortDropdown
                    value={sortMode}
                    options={
                      selectedCategory === 'all' && selectedSubCategory === 'all'
                        ? SORT_OPTIONS
                        : SORT_OPTIONS.filter((o) => o.id !== 'category')
                    }
                    onChange={handleSelectSortMode}
                  />
                </div>
              </div>

              {/* Active Filter Chips & Results Count Bar (Only shown when filters are active) */}
              {hasActiveFilters && (
                <div className={styles.resultsBar}>
                  <div className={styles.resultsInfo}>
                    <span className={styles.matchCount}>
                      <strong>{filteredItems.length}</strong> {filteredItems.length === 1 ? 'result' : 'results'} found
                    </span>

                    {/* Active facet tags list */}
                    <div className={styles.activeTagsList}>
                      {onlyFeatured && (
                        <span className={styles.activeTag}>
                          <span>Editor&apos;s Choice</span>
                          <button
                            type="button"
                            onClick={handleToggleFeatured}
                            aria-label="Remove Editor's Choice filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {onlySaved && (
                        <span className={styles.activeTag}>
                          <span>{savedSlugs.length > 0 ? `Shared (${savedSlugs.length})` : `Saved (${bookmarks.size})`}</span>
                          <button
                            type="button"
                            onClick={handleToggleSaved}
                            aria-label="Remove Saved filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {savedSlugs.length > 0 && (
                        <button
                          type="button"
                          onClick={handleImportShared}
                          className={styles.shareSavedBtn}
                        >
                          <FaBookmark size={10} />
                          <span>Save to my list</span>
                        </button>
                      )}

                      {onlySaved && savedSlugs.length === 0 && bookmarks.size > 0 && (
                        <button
                          type="button"
                          onClick={handleShareSaved}
                          className={styles.shareSavedBtn}
                        >
                          <FaShareNodes size={10} />
                          <span>{shareCopied ? 'Link copied' : 'Share saved'}</span>
                        </button>
                      )}

                      {source !== 'all' && (
                        <span className={styles.activeTag}>
                          <span>Type: {source === 'apps' ? 'Apps' : 'Projects'}</span>
                          <button
                            type="button"
                            onClick={() => handleSelectSource('all')}
                            aria-label="Remove source filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {source === 'apps' && pricing !== 'all' && (
                        <span className={styles.activeTag}>
                          <span>Pricing: {pricing === 'paid' ? 'Paid' : 'Free'}</span>
                          <button
                            type="button"
                            onClick={() => handleSelectPricing('all')}
                            aria-label="Remove pricing filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {selectedPlatform !== 'all' && (
                        <span className={styles.activeTag}>
                          <span>Platform: {selectedPlatform}</span>
                          <button
                            type="button"
                            onClick={() => handleSelectPlatform('all')}
                            aria-label="Remove platform filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {selectedDistribution !== 'all' && (
                        <span className={styles.activeTag}>
                          <span>{selectedDistribution === 'playStore' ? 'Play Store' : 'Open Source'}</span>
                          <button
                            type="button"
                            onClick={() => handleSelectDistribution('all')}
                            aria-label="Remove availability filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {selectedCategory !== 'all' && activeCategoryData && (
                        <span className={styles.activeTag}>
                          <span>Category: {activeCategoryData.label}</span>
                          <button
                            type="button"
                            onClick={() => {
                              handleSelectCategory('all');
                            }}
                            aria-label="Remove category filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {selectedSubCategory !== 'all' && (
                        <span className={styles.activeTag}>
                          <span>Sub: {availableSubCategories.find((s) => s.id === selectedSubCategory)?.label || selectedSubCategory}</span>
                          <button
                            type="button"
                            onClick={() => handleSelectSubCategory('all')}
                            aria-label="Remove subcategory filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {selectedDeveloper && (
                        <span className={styles.activeTag}>
                          <span>Creator: {selectedDeveloper}</span>
                          <button
                            type="button"
                            onClick={handleClearDeveloper}
                            aria-label="Remove creator filter"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}

                      {searchQuery && (
                        <span className={styles.activeTag}>
                          <span>&quot;{searchQuery}&quot;</span>
                          <button
                            type="button"
                            onClick={() => {
                              setSearchQueryState('');
                              applyState((prev) => ({ ...prev, search: '' }), { replace: true });
                            }}
                            aria-label="Clear search"
                          >
                            <FaXmark size={9} />
                          </button>
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className={styles.resetAllBtn}
                    title="Reset all filters"
                  >
                    <FaRotateLeft size={10} />
                    <span>Reset Filters</span>
                  </button>
                </div>
              )}

              {/* Cards Grid or Clean Empty State */}
              {visibleItems.length > 0 ? (
                <>
                  <div className={styles.grid}>
                    {visibleItems.map((item) => (
                      <ShowcaseCard
                        key={item.id}
                        item={item}
                        selectedCategory={selectedCategory}
                        selectedSubCategory={selectedSubCategory}
                        selectedDeveloper={selectedDeveloper}
                        onSelectDeveloper={handleSelectDeveloper}
                        onSelectCategory={handleSelectTagCategory}
                        onSelectSubCategory={handleSelectTagSubCategory}
                        isBookmarked={bookmarks.has(item.slug)}
                        onToggleBookmark={toggleBookmark}
                      />
                    ))}
                  </div>

                  {visibleCount < filteredItems.length && (
                    <div className={styles.loadMoreContainer}>
                      <button
                        type="button"
                        onClick={handleLoadMore}
                        className={styles.loadMoreBtn}
                      >
                        <span>Load More</span>
                        <span className={styles.loadMoreRemaining}>
                          ({filteredItems.length - visibleCount} remaining)
                        </span>
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className={styles.emptyState}>
                  <div className={styles.emptyStateIconContainer}>
                    <FaMagnifyingGlass size={22} />
                  </div>
                  <h3 className={styles.emptyStateTitle}>No results match your query</h3>
                  <p className={styles.emptyStateSubtitle}>
                    Try adjusting your search terms or clearing active filters to browse the full catalog.
                  </p>
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={handleResetFilters}
                      className={styles.emptyStateResetBtn}
                    >
                      <FaRotateLeft size={11} />
                      <span>Reset All Filters</span>
                    </button>
                  )}
                </div>
              )}

              {/* Documentation reference footer */}
              <div className={styles.bottomBanner}>
                <div className={styles.bannerContent}>
                  <h2 className={styles.bannerTitle}>Documentation</h2>
                  <p className={styles.bannerDesc}>
                    Explore the legacy version of this section in the docs.
                  </p>
                </div>
                <div className={styles.bannerActions}>
                  <Link
                    to="/docs/apps"
                    className={clsx(
                      styles.bannerButton,
                      source === 'apps' && styles.bannerButtonActive
                    )}
                  >
                    <span>Apps</span>
                    <FaArrowRight size={11} />
                  </Link>
                  <Link
                    to="/docs/projects"
                    className={clsx(
                      styles.bannerButton,
                      source === 'projects' && styles.bannerButtonActive
                    )}
                  >
                    <span>Projects</span>
                    <FaArrowRight size={11} />
                  </Link>
                </div>
              </div>
            </main>
          </div>
        </div>
      </div>

      {/* Filter Drawer Component */}
      <ShowcaseFilterDrawer
        isOpen={isFilterDrawerOpen}
        onClose={() => setIsFilterDrawerOpen(false)}
        source={source}
        onSelectSource={handleSelectSource}
        sourceCounts={sourceCounts}
        pricing={pricing}
        onSelectPricing={handleSelectPricing}
        pricingCounts={pricingCounts}
        selectedCategory={selectedCategory}
        onSelectCategory={handleSelectCategory}
        availableCategories={availableCategories}
        selectedSubCategory={selectedSubCategory}
        onSelectSubCategory={handleSelectSubCategory}
        availableSubCategories={availableSubCategories}
        selectedPlatform={selectedPlatform}
        onSelectPlatform={handleSelectPlatform}
        availablePlatforms={availablePlatforms}
        selectedDistribution={selectedDistribution}
        onSelectDistribution={handleSelectDistribution}
        sortMode={sortMode}
        onSelectSortMode={handleSelectSortMode}
        onResetAll={handleResetFilters}
        totalMatches={filteredItems.length}
        hasActiveFilters={hasActiveFilters}
      />

      {isSubmitOpen && (
        <Suspense fallback={null}>
          <LazyShowcaseSubmitModal
            isOpen={isSubmitOpen}
            onClose={() => setIsSubmitOpen(false)}
          />
        </Suspense>
      )}
    </Layout>
  );
}

