/**
 * Firmware release updates feed on the homepage.
 */

import React, { useState } from 'react';
import Link from '@docusaurus/Link';
import { useBaseUrlUtils } from '@docusaurus/useBaseUrl';
import { usePluginData } from '@docusaurus/useGlobalData';
import clsx from 'clsx';
import styles from './ReleaseFeed.module.css';
import { getTimeLag } from '../utils/time';
import { useScrollLight } from '../utils/useScrollLight';
import { useGitHubReleases } from '../utils/github-cache';
import type { Release } from '../utils/github-cache';
import { usePinnedDevice } from '../utils/usePinnedDevice';
import devicesData from '../data/devices-metadata.json';

interface ChangelogsPluginData {
  latestLinks: Record<string, string>;
}

const KNOWN_CODENAMES = new Set(devicesData.map((d) => d.codename.toLowerCase()));

function getDeviceNameInfo(codename: string): { name: string; brand: 'Nothing' | 'CMF' } | undefined {
  const key = codename.toLowerCase();
  const meta = devicesData.find((d) => d.codename.toLowerCase() === key);
  if (meta) {
    const cleanName = meta.name.replace(/\s*\([^)]+\)\s*$/, '').trim();
    const brand = meta.brand === 'CMF' ? 'CMF' : 'Nothing';
    return {
      name: brand === 'CMF' && !cleanName.startsWith('CMF ') ? `CMF ${cleanName}` : cleanName,
      brand,
    };
  }
  return undefined;
}

function getBuildStamp(tagName: string): string {
  const match = tagName.match(/(\d{6})-(\d{4})/);
  return match ? match[1] + match[2] : '';
}

export default function ReleaseFeed(): React.JSX.Element {
  const [consoleBodyRef, isScrolling] = useScrollLight<HTMLDivElement>();
  const { withBaseUrl } = useBaseUrlUtils();
  const [imgErrors, setImgErrors] = useState<Record<string, boolean>>({});
  const { releases, totalCount: totalReleasesCount, error: errorState, loading } = useGitHubReleases();
  const { pinnedFolder, setPinnedDevice } = usePinnedDevice();
  // SAFETY: Validated by Docusaurus plugin contract
  const { latestLinks } = usePluginData('changelogs-plugin') as ChangelogsPluginData;

  const latestReleasesPerModel = React.useMemo(() => {
    const modelMap = new Map<string, Release>();

    for (const release of releases) {
      const code = release.codename.toLowerCase();
      const existing = modelMap.get(code);

      if (!existing) {
        modelMap.set(code, release);
        continue;
      }

      const existingTime = existing.publishedAt ? new Date(existing.publishedAt).getTime() : 0;
      const candidateTime = release.publishedAt ? new Date(release.publishedAt).getTime() : 0;

      if (candidateTime > existingTime) {
        modelMap.set(code, release);
      } else if (candidateTime === existingTime) {
        const existingStamp = getBuildStamp(existing.tagName);
        const candidateStamp = getBuildStamp(release.tagName);
        if (candidateStamp > existingStamp) {
          modelMap.set(code, release);
        }
      }
    }

    return Array.from(modelMap.values()).sort((a, b) => {
      const aPinned = pinnedFolder === a.codename.toLowerCase();
      const bPinned = pinnedFolder === b.codename.toLowerCase();
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      const timeA = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
      const timeB = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
      if (timeA !== timeB) {
        return timeB - timeA;
      }
      const stampA = getBuildStamp(a.tagName);
      const stampB = getBuildStamp(b.tagName);
      return stampB.localeCompare(stampA);
    });
  }, [releases, pinnedFolder]);

  const totalDownloads = React.useMemo(() => {
    return releases.reduce((sum: number, r: Release) => sum + (r.downloads || 0), 0);
  }, [releases]);

  return (
    <div className={styles.container}>
      {loading && <div className={styles.loadingBar} />}

      <div className={styles.widgetHeader}>
        <div className={styles.headerTitleGroup}>
          <span className={styles.widgetTitle}>Phone Firmware</span>
        </div>
        <div className={styles.headerRight}>
          <a
            href="https://github.com/spike0en/nothing_archive/tags"
            target="_blank"
            rel="noopener noreferrer"
            className={styles.metricPill}
            title="View release tags on GitHub"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
              <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
              <line x1="12" y1="22.08" x2="12" y2="12" />
            </svg>
            <span suppressHydrationWarning>{loading ? '—' : `${totalReleasesCount} builds`}</span>
          </a>
          <a
            href="https://github.com/spike0en/nothing_archive/releases"
            target="_blank"
            rel="noopener noreferrer"
            className={styles.metricPill}
            title="View releases and assets on GitHub"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            <span suppressHydrationWarning>{loading ? '—' : totalDownloads.toLocaleString()}</span>
          </a>
        </div>
      </div>

      <div className={styles.consolePanel}>
        <div ref={consoleBodyRef} className={clsx(styles.consoleBody, isScrolling && styles.isScrolling)}>
          {loading ? (
            <div className={styles.consoleLine}>
              <span className={styles.statusDot} />
              <span className={styles.messageText}>Connecting telemetry feed...</span>
            </div>
          ) : errorState === 'RATE_LIMITED' ? (
            <div className={styles.errorContainer}>
              <div className={styles.errorHeader}>&gt; RATE LIMIT REACHED</div>
              <div className={styles.errorMessage}>
                GitHub API limit exceeded. Please refresh again later.
              </div>
            </div>
          ) : errorState === 'FAILED' ? (
            <div className={styles.errorContainer}>
              <div className={styles.errorHeader}>&gt; CONNECTION ERROR</div>
              <div className={styles.errorMessage}>
                Could not sync with repository. Check network connection.
              </div>
            </div>
          ) : releases.length === 0 ? (
            <div className={styles.consoleLine}>
              <span className={styles.statusDot} />
              <span className={styles.messageText}>No releases found</span>
            </div>
          ) : (
            latestReleasesPerModel.map((release, idx) => {
              const codenameLower = release.codename.toLowerCase();
              const changelogKey = `${release.codename}-${release.version}`.toLowerCase();
              const latestPath = latestLinks[codenameLower];
              const hasChangelog = Boolean(
                latestPath && latestPath.toLowerCase().endsWith(`/${changelogKey}`),
              );
              const targetUrl = hasChangelog ? latestPath : release.htmlUrl;
              const devInfo = getDeviceNameInfo(release.codename);
              const isCmf = devInfo?.brand === 'CMF';
              const hasThumb = KNOWN_CODENAMES.has(codenameLower) && !imgErrors[codenameLower];
              const isPinned = pinnedFolder === codenameLower;

              return (
                <div key={release.id} className={clsx(styles.consoleLine, isPinned && styles.consoleLinePinned)}>
                  <span className={clsx(styles.timeLag, idx === 0 && styles.timeLagActive)} suppressHydrationWarning>
                    {getTimeLag(release.publishedAt)}
                  </span>
                  {hasThumb ? (
                    <img
                      src={withBaseUrl(`/img/devices/thumbs/${codenameLower}.webp`)}
                      alt=""
                      aria-hidden="true"
                      className={styles.phoneCutoutImg}
                      width={24}
                      height={24}
                      loading="lazy"
                      decoding="async"
                      onError={() => {
                        setImgErrors((prev) => ({ ...prev, [codenameLower]: true }));
                      }}
                    />
                  ) : (
                    <span className={styles.phoneCutoutFallback} aria-hidden="true">
                      {isCmf ? 'C' : 'N'}
                    </span>
                  )}
                  <Link
                    to={targetUrl}
                    target={hasChangelog ? undefined : '_blank'}
                    rel={hasChangelog ? undefined : 'noopener noreferrer'}
                    className={styles.releaseLink}
                  >
                    {devInfo && (
                      <span className={styles.deviceBadge}>
                        {devInfo.name}
                      </span>
                    )}
                    <span className={styles.releaseBody}>
                      <span className={clsx(styles.messageText, idx === 0 && styles.messageTextLatest)}>
                        <span className={idx === 0 ? styles.buildTextLatest : styles.buildText}>
                          {release.name}
                        </span>
                      </span>
                    </span>
                  </Link>
                  <button
                    type="button"
                    className={clsx(styles.pinBtn, isPinned && styles.pinBtnActive)}
                    onClick={() => {
                      if (isPinned) {
                        setPinnedDevice(null);
                      } else {
                        setPinnedDevice(codenameLower);
                        consoleBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
                      }
                    }}
                    aria-pressed={isPinned}
                    aria-label={isPinned ? `Unpin ${devInfo?.name || release.codename}` : `Pin ${devInfo?.name || release.codename} as my device`}
                    title={isPinned ? 'Unpin device' : 'Pin as My Device'}
                  >
                    <svg viewBox="0 0 24 24" width={isPinned ? 13 : 12} height={isPinned ? 13 : 12} fill={isPinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 17v5" />
                      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                    </svg>
                  </button>
                  <a
                    href={release.htmlUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.downloadIconBtn}
                    title={`Download ${release.name}`}
                    aria-label={`Download ${release.name}`}
                  >
                    <svg
                      viewBox="0 0 28 28"
                      fill="none"
                      className={styles.downloadIcon}
                      aria-hidden="true"
                    >
                      <circle cx="14" cy="14" r="11.5" className={styles.downloadFill} />
                      <circle cx="14" cy="14" r="12.5" strokeWidth="2" className={styles.downloadRing} />
                      <g
                        transform="translate(8 8) scale(0.5)"
                        stroke="currentColor"
                        strokeWidth="2.1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="7 10 12 15 17 10" />
                        <line x1="12" y1="15" x2="12" y2="3" />
                      </g>
                    </svg>
                  </a>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
