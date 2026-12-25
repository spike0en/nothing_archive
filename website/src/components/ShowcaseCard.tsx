/**
 * Community showcase catalog card with icon preview, creator attribution,
 * platform badges, and action links.
 */

import React, { useState } from 'react';
import {
  FaGooglePlay,
  FaGithub,
  FaArrowUpRightFromSquare,
  FaCrown,
  FaAndroid,
  FaWindows,
  FaLinux,
  FaApple,
  FaGlobe,
  FaRocket,
  FaCode,
  FaBookmark,
  FaRegBookmark,
  FaStar,
} from 'react-icons/fa6';
import clsx from 'clsx';
import {
  getDeveloperCreationCount,
  parseDevelopers,
  type ShowcaseItem,
} from '../data/showcase-data';
import styles from './ShowcaseCard.module.css';

interface ShowcaseCardProps {
  item: ShowcaseItem;
  className?: string;
  selectedCategory?: string;
  selectedSubCategory?: string;
  selectedDeveloper?: string | null;
  onSelectDeveloper?: (devName: string) => void;
  onSelectCategory?: (categoryKey: string) => void;
  onSelectSubCategory?: (categoryKey: string, subCategoryKey: string) => void;
  isBookmarked?: boolean;
  onToggleBookmark?: (slug: string) => void;
}

function formatStars(count: number): string {
  if (count >= 1000) {
    return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
  }
  return String(count);
}

interface PlatformDisplayInfo {
  key: string;
  icon: React.ReactElement;
  title: string;
}

/** Resolves the primary OS badge and icon for a showcase item. */
function getPlatformInfo(item: ShowcaseItem): PlatformDisplayInfo {
  const osList = item.platformOS || [];
  if (osList.includes('ios')) {
    return { key: 'platformApple', icon: <FaApple size={13} />, title: 'iOS Platform' };
  }
  if (osList.includes('android')) {
    return { key: 'platformAndroid', icon: <FaAndroid size={13} />, title: 'Android Platform' };
  }
  if (osList.includes('windows')) {
    return { key: 'platformWindows', icon: <FaWindows size={12} />, title: 'Windows OS' };
  }
  if (osList.includes('linux')) {
    return { key: 'platformLinux', icon: <FaLinux size={13} />, title: 'Linux System' };
  }
  if (osList.includes('macos')) {
    return { key: 'platformApple', icon: <FaApple size={13} />, title: 'macOS' };
  }
  return { key: 'platformWeb', icon: <FaGlobe size={13} />, title: 'Web App & Portal' };
}

function ShowcaseCard({
  item,
  className,
  selectedCategory,
  selectedSubCategory,
  selectedDeveloper,
  onSelectDeveloper,
  onSelectCategory,
  onSelectSubCategory,
  isBookmarked = false,
  onToggleBookmark,
}: ShowcaseCardProps): React.JSX.Element {
  const [imgError, setImgError] = useState(false);
  const platformInfo = getPlatformInfo(item);

  const developers = parseDevelopers(item.developer);
  const isCategoryActive = selectedCategory === item.categoryKey;
  const isSubCategoryActive =
    isCategoryActive && Boolean(item.subCategoryKey) && selectedSubCategory === item.subCategoryKey;

  return (
    <article className={clsx(styles.card, item.featured && styles.featuredCard, className)}>
      <div className={styles.header}>
        <div className={styles.titleWrapper}>
          {item.iconUrl && !imgError ? (
            <img
              src={item.iconUrl}
              alt={`${item.title} icon`}
              className={styles.appIcon}
              width={42}
              height={42}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={() => setImgError(true)}
            />
          ) : (
            <div className={styles.fallbackIconContainer}>
              {item.source === 'apps' ? <FaRocket size={16} /> : <FaCode size={16} />}
            </div>
          )}

          <div className={styles.titleGroup}>
            <h2 className={styles.title}>{item.title}</h2>
            <div className={styles.developerRow}>
              <span className={styles.developerPrefix}>by</span>
              {developers.length > 0 ? (
                developers.map((dev, idx) => {
                  const devCount = getDeveloperCreationCount(dev);
                  const isClickable = devCount > 1 && Boolean(onSelectDeveloper);
                  const isDevActive = Boolean(
                    selectedDeveloper &&
                      selectedDeveloper.toLowerCase().trim() === dev.toLowerCase().trim()
                  );
                  return (
                    <span key={dev} className={styles.developerUnit}>
                      {idx > 0 && <span className={styles.devSeparator}>&amp;</span>}
                      {isClickable ? (
                        <button
                          type="button"
                          onClick={() => onSelectDeveloper?.(dev)}
                          className={clsx(
                            styles.developerBtn,
                            isDevActive && styles.developerBtnActive
                          )}
                          aria-pressed={isDevActive}
                          title={
                            isDevActive
                              ? `Clear ${dev} filter`
                              : `Filter all ${devCount} creations by ${dev}`
                          }
                        >
                          <span className={styles.developerName}>{dev}</span>
                          {!isDevActive && (
                            <span className={styles.developerCount} aria-hidden="true">
                              {devCount}
                            </span>
                          )}
                        </button>
                      ) : (
                        <span className={styles.developerStatic}>{dev}</span>
                      )}
                    </span>
                  );
                })
              ) : (
                <span className={styles.developerStatic}>{item.developer}</span>
              )}
            </div>
          </div>
        </div>

        <div className={styles.badgeGroup}>
          {item.isPaid && (
            <span
              className={styles.paidBadge}
              title={item.price ? `Paid Application (${item.price})` : 'Paid Application'}
            >
              PAID
            </span>
          )}
          {item.featured && (
            <span className={styles.crownBadge} title="Editor's Choice">
              <FaCrown size={11} className={styles.crownIcon} />
            </span>
          )}
          <span
            className={clsx(styles.platformBadge, styles[platformInfo.key])}
            title={platformInfo.title}
          >
            {platformInfo.icon}
          </span>
          {onToggleBookmark && (
            <button
              type="button"
              onClick={() => onToggleBookmark(item.slug)}
              className={clsx(styles.bookmarkBtn, isBookmarked && styles.bookmarkBtnActive)}
              aria-pressed={isBookmarked}
              aria-label={isBookmarked ? `Remove ${item.title} from saved` : `Save ${item.title}`}
              title={isBookmarked ? 'Remove from Saved' : 'Save bookmark'}
            >
              {isBookmarked ? <FaBookmark size={11} /> : <FaRegBookmark size={11} />}
            </button>
          )}
        </div>
      </div>

      <p className={styles.description}>{item.description}</p>

      <div className={styles.tagContainer}>
        {item.category && (
          onSelectCategory ? (
            <button
              type="button"
              onClick={() => onSelectCategory(item.categoryKey)}
              className={clsx(
                styles.tag,
                styles.tagBtn,
                isCategoryActive && styles.tagActive
              )}
              aria-pressed={isCategoryActive}
              title={
                isCategoryActive && (!selectedSubCategory || selectedSubCategory === 'all')
                  ? `Remove ${item.category} filter`
                  : `Filter by ${item.category}`
              }
            >
              {item.category}
            </button>
          ) : (
            <span className={styles.tag}>
              {item.category}
            </span>
          )
        )}
        {Boolean(item.subCategory) && item.subCategory !== item.category && (
          onSelectSubCategory ? (
            <button
              type="button"
              onClick={() => onSelectSubCategory(item.categoryKey, item.subCategoryKey)}
              className={clsx(
                styles.tag,
                styles.subTag,
                styles.tagBtn,
                isSubCategoryActive && styles.tagActive
              )}
              aria-pressed={isSubCategoryActive}
              title={
                isSubCategoryActive
                  ? `Remove ${item.subCategory} filter`
                  : `Filter by ${item.subCategory}`
              }
            >
              {item.subCategory}
            </button>
          ) : (
            <span className={clsx(styles.tag, styles.subTag)}>
              {item.subCategory}
            </span>
          )
        )}
        {item.stars !== undefined && (
          <span className={clsx(styles.metaPill)} title={`${item.stars} GitHub stars`}>
            <FaStar size={9} aria-hidden="true" />
            <span>{formatStars(item.stars)}</span>
          </span>
        )}
        {item.license && (
          <span className={styles.metaPill} title={`License: ${item.license}`}>
            {item.license}
          </span>
        )}
        {item.archived && (
          <span className={styles.warnPill} title="Repository is archived on GitHub">
            Archived
          </span>
        )}
        {!item.archived && item.stale && (
          <span className={styles.stalePill} title="No repository updates in over 18 months">
            Stale
          </span>
        )}
      </div>

      <div className={styles.actions}>
        {item.links.playStore && (
          <a
            href={item.links.playStore}
            target="_blank"
            rel="noopener noreferrer"
            className={clsx(styles.actionButton, styles.actionPlayStore)}
            aria-label={`Get ${item.title} on Google Play`}
          >
            <FaGooglePlay size={11} />
            <span>Play Store</span>
          </a>
        )}

        {item.links.appStore && (
          <a
            href={item.links.appStore}
            target="_blank"
            rel="noopener noreferrer"
            className={clsx(styles.actionButton, styles.actionAppStore)}
            aria-label={`Get ${item.title} on Apple App Store`}
          >
            <FaApple size={12} />
            <span>App Store</span>
          </a>
        )}

        {item.links.github && (
          <a
            href={item.links.github}
            target="_blank"
            rel="noopener noreferrer"
            className={clsx(styles.actionButton, styles.actionGithub)}
            aria-label={`View ${item.title} repository on GitHub`}
          >
            <FaGithub size={12} />
            <span>GitHub</span>
          </a>
        )}

        {item.links.website && (
          <a
            href={item.links.website}
            target="_blank"
            rel="noopener noreferrer"
            className={clsx(styles.actionButton, styles.actionWeb)}
            aria-label={`Visit ${item.title} website`}
          >
            <FaArrowUpRightFromSquare size={10} />
            <span>Web</span>
          </a>
        )}
      </div>
    </article>
  );
}

export default React.memo(ShowcaseCard);
