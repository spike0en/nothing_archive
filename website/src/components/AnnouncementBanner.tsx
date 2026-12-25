import React, { useState, useEffect, useRef, useCallback } from 'react';
import Link from '@docusaurus/Link';
import { usePluginData } from '@docusaurus/useGlobalData';
import { FaChevronLeft, FaChevronRight, FaXmark } from 'react-icons/fa6';
import clsx from 'clsx';
import { useClickOutside } from '../utils/useClickOutside';
import { usePinnedDevice } from '../utils/usePinnedDevice';
import styles from './AnnouncementBanner.module.css';

interface ChangelogEntry {
  tagName: string;
  path: string;
  publishedAt: string;
}

interface ChangelogsPluginData {
  changelogs?: ChangelogEntry[];
}

const DISMISS_KEY = 'na_dismissed_announcement_tag';
const ROTATION_INTERVAL_MS = 6500;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function parseDismissedTags(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    if (raw.startsWith('[')) {
      const parsed: string[] = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
    return [raw];
  } catch {
    return [];
  }
}

export default function AnnouncementBanner(): React.JSX.Element | null {
  // SAFETY: Provided by local changelogs-plugin in docusaurus.config.ts
  const pluginData = usePluginData('changelogs-plugin') as ChangelogsPluginData | undefined;
  const allChangelogs = pluginData?.changelogs || [];
  const { pinnedFolder } = usePinnedDevice();

  const [releases, setReleases] = useState<ChangelogEntry[]>([]);
  const [currentIndex, setCurrentIndex] = useState<number>(0);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [isDismissed, setIsDismissed] = useState<boolean>(true);
  const [isDismissing, setIsDismissing] = useState<boolean>(false);
  const [isListOpen, setIsListOpen] = useState<boolean>(false);
  const [rotationTick, setRotationTick] = useState<number>(0);

  const wrapperRef = useRef<HTMLDivElement>(null);
  const pickerBtnRef = useRef<HTMLButtonElement>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useClickOutside(wrapperRef, () => setIsListOpen(false), isListOpen);

  useEffect(() => {
    return () => {
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!allChangelogs || allChangelogs.length === 0) return;

    const sevenDaysAgo = Date.now() - SEVEN_DAYS_MS;
    const recentReleases = allChangelogs.filter((entry) => {
      const pubTime = new Date(entry.publishedAt).getTime();
      return pubTime >= sevenDaysAgo;
    });

    const dismissedTags = parseDismissedTags(DISMISS_KEY);
    const nonDismissed = recentReleases.filter(
      (entry) => !dismissedTags.includes(entry.tagName)
    );

    if (nonDismissed.length > 0) {
      const matchesPinned = (tag: string) => {
        if (!pinnedFolder) return false;
        const lower = tag.toLowerCase();
        return lower.startsWith(`${pinnedFolder}-`) || lower.startsWith(`${pinnedFolder}_`);
      };
      const sorted = pinnedFolder
        ? [...nonDismissed].sort((a, b) => {
            const aMatch = matchesPinned(a.tagName);
            const bMatch = matchesPinned(b.tagName);
            if (aMatch !== bMatch) return aMatch ? -1 : 1;
            return 0;
          })
        : nonDismissed;
      setReleases(sorted);
      setCurrentIndex(0);
      setIsDismissed(false);
    } else {
      setIsDismissed(true);
    }
  }, [allChangelogs, pinnedFolder]);

  // Reset the rotation interval on manual navigation so the active item stays readable.
  useEffect(() => {
    if (releases.length <= 1 || isPaused || isDismissed || isListOpen) return;

    const interval = setInterval(() => {
      setCurrentIndex((prev) => (prev + 1) % releases.length);
    }, ROTATION_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [releases.length, isPaused, isDismissed, isListOpen, rotationTick]);

  const goToIndex = useCallback(
    (index: number) => {
      if (releases.length === 0) return;
      const wrapped = ((index % releases.length) + releases.length) % releases.length;
      setCurrentIndex(wrapped);
      setRotationTick((t) => t + 1);
    },
    [releases.length]
  );

  const handlePrev = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.stopPropagation();
      goToIndex(currentIndex - 1);
    },
    [currentIndex, goToIndex]
  );

  const handleNext = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.stopPropagation();
      goToIndex(currentIndex + 1);
    },
    [currentIndex, goToIndex]
  );

  const handleDismiss = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (releases.length === 0) return;

    const previouslyDismissed = parseDismissedTags(DISMISS_KEY);
    const newlyDismissed = releases.map((r) => r.tagName);
    const merged = Array.from(new Set([...previouslyDismissed, ...newlyDismissed]));
    try {
      localStorage.setItem(DISMISS_KEY, JSON.stringify(merged));
    } catch {
      // Ignore storage write failures in restricted browsing modes.
    }

    setIsListOpen(false);
    setIsDismissing(true);
    if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    // 250ms matches the opacity and transform exit transition.
    dismissTimerRef.current = setTimeout(() => {
      setIsDismissed(true);
    }, 250);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && isListOpen) {
      e.preventDefault();
      setIsListOpen(false);
      pickerBtnRef.current?.focus();
      return;
    }
    if (releases.length <= 1) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goToIndex(currentIndex - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goToIndex(currentIndex + 1);
    }
  };

  const isVisible = !isDismissed && releases.length > 0;
  const currentRelease = releases[currentIndex] || releases[0];
  const hasMultiple = releases.length > 1;

  const handleTouchEndOrCancel = (e: React.TouchEvent<HTMLDivElement>) => {
    setIsPaused(false);
    if (e.target instanceof HTMLElement) {
      e.target.blur();
    }
  };

  return (
    <div className={styles.bannerSlot}>
      {isVisible && currentRelease && (
        <div
          ref={wrapperRef}
          className={clsx(styles.banner, isDismissing && styles.bannerDismissing)}
          onMouseEnter={() => setIsPaused(true)}
          onMouseLeave={() => setIsPaused(false)}
          onFocus={() => setIsPaused(true)}
          onBlur={(e) => {
            if (!wrapperRef.current?.contains(e.relatedTarget)) {
              setIsPaused(false);
              setIsListOpen(false);
            }
          }}
          onTouchStart={() => setIsPaused(true)}
          onTouchEnd={handleTouchEndOrCancel}
          onTouchCancel={handleTouchEndOrCancel}
          onKeyDown={handleKeyDown}
        >
          <div className={styles.container}>
            <Link
              to={currentRelease.path}
              className={styles.content}
              title={currentRelease.tagName}
              aria-label={`${currentRelease.tagName} available for download`}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={styles.updateIcon}
                aria-hidden="true"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <span key={currentRelease.tagName} className={styles.message}>
                <span className={styles.buildName}>{currentRelease.tagName}</span>
                {pinnedFolder && (
                  currentRelease.tagName.toLowerCase().startsWith(`${pinnedFolder}-`) ||
                  currentRelease.tagName.toLowerCase().startsWith(`${pinnedFolder}_`)
                ) && (
                  <span className={styles.pinnedPill}>My Device</span>
                )}
                <span className={styles.actionText}> available for download</span>
              </span>
            </Link>

            {hasMultiple && (
              <div className={styles.tickerControls} role="group" aria-label="Announcement controls">
                <button
                  type="button"
                  onClick={handlePrev}
                  className={styles.navBtn}
                  aria-label="Previous announcement"
                  title="Previous announcement"
                >
                  <FaChevronLeft size={9} aria-hidden="true" />
                </button>
                <button
                  ref={pickerBtnRef}
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsListOpen((prev) => !prev);
                    setRotationTick((t) => t + 1);
                  }}
                  className={clsx(styles.tickerBadge, isListOpen && styles.tickerBadgeActive)}
                  aria-expanded={isListOpen}
                  aria-haspopup="true"
                  aria-label={`${currentIndex + 1}/${releases.length} announcements`}
                  title="Jump to announcement"
                >
                  {`${currentIndex + 1}/${releases.length}`}
                </button>
                <button
                  type="button"
                  onClick={handleNext}
                  className={styles.navBtn}
                  aria-label="Next announcement"
                  title="Next announcement"
                >
                  <FaChevronRight size={9} aria-hidden="true" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={handleDismiss}
              className={styles.dismissBtn}
              aria-label="Dismiss announcement"
              title="Dismiss"
            >
              <FaXmark size={11} aria-hidden="true" />
            </button>
          </div>

          {hasMultiple && isListOpen && (
            <ul className={styles.pickerMenu} aria-label="Firmware announcements">
              {releases.map((entry, idx) => {
                const isActive = idx === currentIndex;
                return (
                  <li key={entry.tagName}>
                    <button
                      type="button"
                      className={clsx(styles.pickerItem, isActive && styles.pickerItemActive)}
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => {
                        goToIndex(idx);
                        setIsListOpen(false);
                        pickerBtnRef.current?.focus();
                      }}
                    >
                      <span className={styles.pickerIndex}>{`${idx + 1}/${releases.length}`}</span>
                      <span className={styles.pickerTag}>{entry.tagName}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
