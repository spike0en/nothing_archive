import React, { useEffect, useState } from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import { usePluginData } from '@docusaurus/useGlobalData';
import clsx from 'clsx';
import { usePinnedDevice } from '../utils/usePinnedDevice';
import styles from './DeviceGrid.module.css';

interface ColorVariant {
  name: string;
  imageUrl: string;
}

interface DeviceItem {
  name: string;
  codename: string;
  variants: ColorVariant[];
  brand: 'Nothing' | 'CMF';
  series: 'number' | 'a' | 'b' | 'cmf';
}

import devicesData from '../data/devices-metadata.json';

// SAFETY: Validated structure matching DeviceItem schema
const devices: DeviceItem[] = devicesData as DeviceItem[];

function ModelCard({
  device,
  latestLink,
  isPinned,
  onTogglePin,
  eager = false,
  highPriority = false,
}: {
  device: DeviceItem;
  latestLink: string;
  isPinned: boolean;
  onTogglePin: (codename: string) => void;
  eager?: boolean;
  highPriority?: boolean;
}): React.JSX.Element {
  const resolvedLink = useBaseUrl(latestLink);
  const [selectedColor, setSelectedColor] = useState<ColorVariant | null>(
    device.variants.length > 0 ? device.variants[0] : null
  );

  const baseImageUrl = useBaseUrl(selectedColor?.imageUrl ?? '');
  const resolvedImageUrl = selectedColor ? baseImageUrl : '';

  const match = device.name.match(/^(.*?)\s*\(([^)]+)\)$/);
  const displayName = match ? match[1] : device.name;
  const displayCodename = match ? match[2] : device.codename;

  return (
    <article className={clsx(styles.card, isPinned && styles.cardPinned)}>
      <button
        type="button"
        className={clsx(styles.pinBtn, isPinned && styles.pinBtnActive)}
        onClick={() => onTogglePin(device.codename)}
        aria-pressed={isPinned}
        aria-label={isPinned ? `Unpin ${displayName}` : `Pin ${displayName} as my device`}
        title={isPinned ? 'Unpin device' : 'Pin as My Device'}
      >
        {isPinned ? (
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 17v5" />
            <path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" />
            <path d="m2 2 20 20" />
            <path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 17v5" />
            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
          </svg>
        )}
        {isPinned && <span>Unpin</span>}
      </button>
      <div className={styles.modelContainer}>
        {selectedColor ? (
          <img
            key={resolvedImageUrl}
            src={resolvedImageUrl}
            alt={`${device.name} - ${selectedColor.name}`}
            className={styles.deviceImage}
            width={800}
            height={800}
            loading={eager ? 'eager' : 'lazy'}
            fetchPriority={highPriority ? 'high' : undefined}
            decoding="async"
          />
        ) : (
          <div className={styles.fallbackContainer}>
            <svg
              className={styles.fallbackIcon}
              viewBox="0 0 120 200"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <rect x="10" y="10" width="100" height="180" rx="16" stroke="currentColor" strokeWidth="1.5" />
              <rect x="7" y="50" width="3" height="20" rx="1" fill="currentColor" />
              <rect x="7" y="75" width="3" height="20" rx="1" fill="currentColor" />
              <rect x="110" y="65" width="3" height="30" rx="1" fill="currentColor" />
              <circle cx="45" cy="80" r="2" fill="currentColor" />
              <circle cx="45" cy="95" r="2" fill="currentColor" />
              <circle cx="45" cy="110" r="2" fill="currentColor" />
              <circle cx="45" cy="125" r="2" fill="currentColor" />
              <circle cx="55" cy="95" r="2" fill="currentColor" />
              <circle cx="65" cy="110" r="2" fill="currentColor" />
              <circle cx="75" cy="80" r="2" fill="currentColor" />
              <circle cx="75" cy="95" r="2" fill="currentColor" />
              <circle cx="75" cy="110" r="2" fill="currentColor" />
              <circle cx="75" cy="125" r="2" fill="currentColor" />
              <text x="60" y="160" textAnchor="middle" fill="currentColor" fontSize="8" fontFamily="var(--ifm-font-family-monospace)" letterSpacing="1">ARCHIVE</text>
            </svg>
            <span className={styles.fallbackText}>{device.codename.toUpperCase()}</span>
          </div>
        )}
      </div>
      <div className={styles.infoContainer}>
        <div className={styles.infoHeader}>
          <div className={styles.titleStack}>
            <span className={styles.deviceBrand}>{displayCodename.toUpperCase()}</span>
            <h4 className={styles.deviceName}>
              <Link to={resolvedLink} className={styles.cardOverlayLink}>
                {displayName}
              </Link>
            </h4>
          </div>
          <span className={styles.cardArrow} aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12h14" />
              <path d="m12 5 7 7-7 7" />
            </svg>
          </span>
        </div>
        {device.variants.length > 1 && (
          <div className={styles.colorSelector} role="group" aria-label={`Color variants for ${device.name}`}>
            {device.variants.map((v) => (
              <button
                key={v.name}
                type="button"
                className={clsx(styles.colorPill, selectedColor?.name === v.name && styles.colorPillActive)}
                onClick={() => setSelectedColor(v)}
                title={`Preview ${displayName} in ${v.name}`}
                aria-pressed={selectedColor?.name === v.name}
              >
                {v.name}
              </button>
            ))}
          </div>
        )}
      </div>
    </article>
  );
}

export default function DeviceGrid(): React.JSX.Element {
  // SAFETY: Validated by Docusaurus plugin contract
  const { latestLinks } = usePluginData('changelogs-plugin') as { latestLinks: Record<string, string> };
  const { pinnedDevices, isDevicePinned, togglePinnedDevice, clearPinnedDevices } = usePinnedDevice();
  const [showAllDevices, setShowAllDevices] = useState(false);

  const pinnedItems = devices.filter((d) => isDevicePinned(d.codename));
  const hasPinned = pinnedItems.length > 0;
  const isFiltered = hasPinned && !showAllDevices;

  useEffect(() => {
    if (!hasPinned) {
      setShowAllDevices(false);
    }
  }, [hasPinned]);

  const sections = [
    { title: 'Nothing', items: devices.filter((d) => d.brand === 'Nothing') },
    { title: 'CMF by Nothing', items: devices.filter((d) => d.brand === 'CMF') },
  ];

  let globalIndex = 0;

  return (
    <div>
      {pinnedDevices.length > 0 && pinnedItems.length > 0 && (
        <div className={styles.pinnedBar} role="region" aria-label="Pinned devices">
          <span className={styles.pinnedBarLabel}>My Devices</span>
          <div className={styles.pinnedBarList}>
            {pinnedItems.map((device) => {
              const target = latestLinks?.[device.codename] || `/docs/changelogs/${device.codename}`;
              const label = device.name.replace(/\s*\([^)]+\)$/, '');
              const fullLabel = device.brand === 'CMF' && !label.startsWith('CMF ') ? `CMF ${label}` : label;
              return (
                <span key={device.codename} className={styles.pinnedBarPill}>
                  <Link to={target} className={styles.pinnedBarLink}>
                    {fullLabel}
                  </Link>
                  <button
                    type="button"
                    onClick={() => togglePinnedDevice(device.codename)}
                    className={styles.pinnedBarRemove}
                    aria-label={`Unpin ${fullLabel}`}
                    title={`Unpin ${fullLabel}`}
                  >
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </button>
                </span>
              );
            })}
          </div>
          <div className={styles.pinnedBarActions}>
            <button
              type="button"
              onClick={() => setShowAllDevices((prev) => !prev)}
              className={styles.pinnedBarToggle}
            >
              {isFiltered ? `Show all (${devices.length})` : `Pinned only (${pinnedItems.length})`}
            </button>
            {pinnedItems.length >= 2 && (
              <button type="button" onClick={clearPinnedDevices} className={styles.pinnedBarClear}>
                Unpin all
              </button>
            )}
          </div>
        </div>
      )}
      {isFiltered ? (
        <div className={styles.grid}>
          {pinnedItems.map((device, idx) => (
            <ModelCard
              key={device.codename}
              device={device}
              latestLink={latestLinks?.[device.codename] || `/docs/changelogs/${device.codename}`}
              isPinned
              onTogglePin={togglePinnedDevice}
              eager
              highPriority={idx === 0}
            />
          ))}
        </div>
      ) : (
        sections.map(section => section.items.length > 0 && (
          <React.Fragment key={section.title}>
            <h3 className={styles.sectionHeader}>{section.title}</h3>
            <div className={styles.grid}>
              {section.items.map(device => {
                const cardIndex = globalIndex++;
                return (
                  <ModelCard
                    key={device.codename}
                    device={device}
                    latestLink={latestLinks?.[device.codename] || `/docs/changelogs/${device.codename}`}
                    isPinned={isDevicePinned(device.codename)}
                    onTogglePin={togglePinnedDevice}
                    eager={cardIndex < 4}
                    highPriority={cardIndex === 0}
                  />
                );
              })}
            </div>
          </React.Fragment>
        ))
      )}
    </div>
  );
}
