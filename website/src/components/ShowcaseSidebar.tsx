/**
 * Persistent left-rail filter panel for desktop viewport (>= 1024px).
 */

import React from 'react';
import {
  FaLayerGroup,
  FaMobileScreenButton,
  FaCode,
  FaAndroid,
  FaApple,
  FaWindows,
  FaLinux,
  FaGlobe,
  FaGooglePlay,
  FaGithub,
  FaChevronRight,
} from 'react-icons/fa6';
import clsx from 'clsx';
import {
  DISTRIBUTION_FILTERS,
  type SourceFilter,
  type PlatformFilter,
  type DistributionFilter,
  type CategoryOption,
  type SubCategoryOption,
  type PricingFilter,
} from '../data/showcase-data';
import styles from './ShowcaseSidebar.module.css';

interface ShowcaseSidebarProps {
  source: SourceFilter;
  onSelectSource: (source: SourceFilter) => void;
  sourceCounts: { all: number; apps: number; projects: number };

  pricing: PricingFilter;
  onSelectPricing: (pricing: PricingFilter) => void;
  pricingCounts: { all: number; free: number; paid: number };

  selectedCategory: string;
  onSelectCategory: (categoryId: string) => void;
  availableCategories: CategoryOption[];

  selectedSubCategory: string;
  onSelectSubCategory: (subCatId: string) => void;
  availableSubCategories: SubCategoryOption[];

  selectedPlatform: PlatformFilter;
  onSelectPlatform: (platform: PlatformFilter) => void;
  availablePlatforms: { id: PlatformFilter; label: string }[];

  selectedDistribution: DistributionFilter;
  onSelectDistribution: (distribution: DistributionFilter) => void;
  isCollapsed?: boolean;
}

function getPlatformIcon(p: PlatformFilter): React.ReactElement {
  switch (p) {
    case 'android':
      return <FaAndroid size={12} />;
    case 'ios':
    case 'macos':
      return <FaApple size={12} />;
    case 'windows':
      return <FaWindows size={11} />;
    case 'linux':
      return <FaLinux size={12} />;
    case 'web':
      return <FaGlobe size={11} />;
    default:
      return <FaLayerGroup size={11} />;
  }
}

export default function ShowcaseSidebar({
  source,
  onSelectSource,
  sourceCounts,
  pricing,
  onSelectPricing,
  pricingCounts,
  selectedCategory,
  onSelectCategory,
  availableCategories,
  selectedSubCategory,
  onSelectSubCategory,
  availableSubCategories,
  selectedPlatform,
  onSelectPlatform,
  availablePlatforms,
  selectedDistribution,
  onSelectDistribution,
  isCollapsed = false,
}: ShowcaseSidebarProps): React.JSX.Element {
  return (
    <aside
      className={clsx(styles.sidebar, isCollapsed && styles.sidebarCollapsed)}
      aria-label="Showcase catalog filters"
      aria-hidden={isCollapsed}
    >
      <div className={styles.sidebarSticky}>
        <div className={styles.sidebarHeader}>
          <span className={styles.sidebarTitle}>Filters</span>
        </div>
        <div className={styles.section}>
          <span className={styles.sectionLabel}>Catalog Source</span>
          <div className={styles.sourceList} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={source === 'all'}
              className={clsx(styles.sourceItem, source === 'all' && styles.sourceItemActive)}
              onClick={() => onSelectSource('all')}
            >
              <span className={styles.sourceItemLeft}>
                <FaLayerGroup size={12} className={styles.sourceIcon} />
                <span>All Catalog</span>
              </span>
              <span className={styles.sourceCount}>{sourceCounts.all}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={source === 'apps'}
              className={clsx(styles.sourceItem, source === 'apps' && styles.sourceItemActive)}
              onClick={() => onSelectSource('apps')}
            >
              <span className={styles.sourceItemLeft}>
                <FaMobileScreenButton size={12} className={styles.sourceIcon} />
                <span>Apps</span>
              </span>
              <span className={styles.sourceCount}>{sourceCounts.apps}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={source === 'projects'}
              className={clsx(styles.sourceItem, source === 'projects' && styles.sourceItemActive)}
              onClick={() => onSelectSource('projects')}
            >
              <span className={styles.sourceItemLeft}>
                <FaCode size={12} className={styles.sourceIcon} />
                <span>Projects</span>
              </span>
              <span className={styles.sourceCount}>{sourceCounts.projects}</span>
            </button>
          </div>
        </div>

        {source === 'apps' && (
          <div className={styles.section}>
            <span className={styles.sectionLabel}>App Pricing</span>
            <div className={styles.sourceList}>
              <button
                type="button"
                className={clsx(styles.sourceItem, pricing === 'free' && styles.sourceItemActive)}
                onClick={() => onSelectPricing(pricing === 'free' ? 'all' : 'free')}
              >
                <span className={styles.sourceItemLeft}>
                  <span>Free</span>
                </span>
                <span className={styles.sourceCount}>{pricingCounts.free}</span>
              </button>

              <button
                type="button"
                className={clsx(styles.sourceItem, pricing === 'paid' && styles.sourceItemActive)}
                onClick={() => onSelectPricing(pricing === 'paid' ? 'all' : 'paid')}
              >
                <span className={styles.sourceItemLeft}>
                  <span>Paid</span>
                </span>
                <span className={styles.sourceCount}>{pricingCounts.paid}</span>
              </button>
            </div>
          </div>
        )}

        <div className={styles.section}>
          <span className={styles.sectionLabel}>Target Platform</span>
          <div className={styles.platformList}>
            {availablePlatforms.map((p) => {
              const isSelected = selectedPlatform === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={clsx(styles.platformItem, isSelected && styles.platformItemActive)}
                  onClick={() => onSelectPlatform(isSelected ? 'all' : p.id)}
                >
                  <span className={styles.platformIconContainer}>{getPlatformIcon(p.id)}</span>
                  <span className={styles.platformLabel}>{p.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.section}>
          <span className={styles.sectionLabel}>Availability</span>
          <div className={styles.platformList}>
            {DISTRIBUTION_FILTERS.map((dist) => {
              const isSelected = selectedDistribution === dist.id;
              return (
                <button
                  key={dist.id}
                  type="button"
                  className={clsx(styles.platformItem, isSelected && styles.platformItemActive)}
                  onClick={() => onSelectDistribution(isSelected ? 'all' : dist.id)}
                >
                  <span className={styles.platformIconContainer}>
                    {dist.id === 'playStore' ? <FaGooglePlay size={11} /> : <FaGithub size={12} />}
                  </span>
                  <span className={styles.platformLabel}>{dist.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.section}>
          <span className={styles.sectionLabel}>Categories</span>
          <div className={styles.categoryList}>
            {availableCategories.map((cat) => {
              const isCatSelected = selectedCategory === cat.id;

              return (
                <div key={cat.id} className={styles.categoryGroup}>
                  <button
                    type="button"
                    className={clsx(
                      styles.categoryItem,
                      isCatSelected && styles.categoryItemActive
                    )}
                    onClick={() => {
                      if (isCatSelected) {
                        onSelectCategory('all');
                        onSelectSubCategory('all');
                      } else {
                        onSelectCategory(cat.id);
                        onSelectSubCategory('all');
                      }
                    }}
                  >
                    <span className={styles.categoryName}>
                      {isCatSelected && (
                        <FaChevronRight size={9} className={styles.categoryChevron} />
                      )}
                      {cat.label}
                    </span>
                    <span className={styles.categoryCount}>{cat.count}</span>
                  </button>

                  {isCatSelected && availableSubCategories.length > 0 && (
                    <div className={styles.subCategoryTree}>
                      {availableSubCategories.map((sub) => {
                        const isSubSelected = selectedSubCategory === sub.id;
                        return (
                          <button
                            key={sub.id}
                            type="button"
                            className={clsx(
                              styles.subCategoryItem,
                              isSubSelected && styles.subCategoryItemActive
                            )}
                            onClick={() => onSelectSubCategory(isSubSelected ? 'all' : sub.id)}
                          >
                            <span className={styles.subCategoryDot} />
                            <span className={styles.subCategoryName}>{sub.label}</span>
                            <span className={styles.subCategoryCount}>{sub.count}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </aside>
  );
}
