import React, { useState } from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import { usePluginData } from '@docusaurus/useGlobalData';
import clsx from 'clsx';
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

function ModelCard({ device, latestLink }: { device: DeviceItem; latestLink: string }): React.JSX.Element {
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
    <article className={styles.card}>
      <div className={styles.modelContainer}>
        {selectedColor ? (
          <img
            key={resolvedImageUrl}
            src={resolvedImageUrl}
            alt={`${device.name} - ${selectedColor.name}`}
            className={styles.deviceImage}
            width={800}
            height={800}
            loading="lazy"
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

  const sections = [
    { title: 'Nothing Phone Series', items: devices.filter(d => d.brand === 'Nothing' && d.series === 'number') },
    { title: 'Nothing Phone (a) Series', items: devices.filter(d => d.brand === 'Nothing' && d.series === 'a') },
    { title: 'Nothing Phone (b / Lite) Series', items: devices.filter(d => d.brand === 'Nothing' && d.series === 'b') },
    { title: 'CMF by Nothing Phone Series', items: devices.filter(d => d.brand === 'CMF') },
  ];

  return (
    <div>
      {sections.map(section => section.items.length > 0 && (
        <React.Fragment key={section.title}>
          <h3 className={styles.sectionHeader}>{section.title}</h3>
          <div className={styles.grid}>
            {section.items.map(device => (
              <ModelCard
                key={device.codename}
                device={device}
                latestLink={latestLinks?.[device.codename] || `/docs/changelogs/${device.codename}`}
              />
            ))}
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}
