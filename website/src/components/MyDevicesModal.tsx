import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from '@docusaurus/Link';
import { useBaseUrlUtils } from '@docusaurus/useBaseUrl';
import clsx from 'clsx';
import { useFocusTrap } from '../utils/useFocusTrap';
import { usePinnedAccessories, usePinnedDevice } from '../utils/usePinnedDevice';
import type { AudioUpdateItem } from '../types/trackers';
import devicesRaw from '../data/devices-metadata.json';
import accessoriesRaw from '../data/accessories_updates.json';
import accessoriesMetaRaw from '../data/accessories-metadata.json';
import styles from './MyDevicesModal.module.css';

interface PhoneDeviceMeta {
  name: string;
  codename: string;
  folder?: string;
  brand: 'Nothing' | 'CMF';
}

interface AccessoryReleaseMeta {
  releaseDate: string;
  timestamp: number;
  order: number;
}

interface MyDevicesModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type PickerTab = 'phones' | 'accessories';

// SAFETY: Generated and validated by scripts/parse-devices.js before build.
const phoneDevices = devicesRaw as PhoneDeviceMeta[];
// SAFETY: Static JSON file maps model IDs to AudioUpdateItem records.
const accessoryRecordMap = accessoriesRaw as Record<string, AudioUpdateItem>;
// SAFETY: Generated and validated by scripts/parse-devices.js before build.
const accessoryReleaseMeta = accessoriesMetaRaw as Record<string, AccessoryReleaseMeta>;

function formatPhoneName(device: PhoneDeviceMeta): string {
  const clean = device.name.replace(/\s*\([^)]+\)\s*$/, '').trim();
  return device.brand === 'CMF' && !clean.startsWith('CMF ') ? `CMF ${clean}` : clean;
}

export default function MyDevicesModal({ isOpen, onClose }: MyDevicesModalProps): React.JSX.Element | null {
  const { withBaseUrl } = useBaseUrlUtils();
  const { pinnedDevices, isDevicePinned, togglePinnedDevice, clearPinnedDevices } = usePinnedDevice();
  const { pinnedAccessories, isAccessoryPinned, togglePinnedAccessory, clearPinnedAccessories } = usePinnedAccessories();
  const [activeTab, setActiveTab] = useState<PickerTab>('phones');
  const [isMounted, setIsMounted] = useState(isOpen);
  const [isExiting, setIsExiting] = useState(false);
  const [imgErrors, setImgErrors] = useState<Record<string, boolean>>({});
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(dialogRef, isMounted && !isExiting, onClose);

  useEffect(() => {
    if (isOpen) {
      setIsMounted(true);
      setIsExiting(false);
    } else if (isMounted) {
      setIsExiting(true);
      // 200ms matches exit animation duration before unmounting from DOM.
      const timer = setTimeout(() => {
        setIsMounted(false);
        setIsExiting(false);
      }, 200);
      return () => clearTimeout(timer);
    }
  }, [isOpen, isMounted]);

  useEffect(() => {
    if (!isMounted || globalThis.document === undefined) return;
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
  }, [isMounted]);

  const phoneGroups = useMemo(
    () => [
      { title: 'Nothing', items: phoneDevices.filter((d) => d.brand === 'Nothing') },
      { title: 'CMF by Nothing', items: phoneDevices.filter((d) => d.brand === 'CMF') },
    ],
    [],
  );

  const accessoryGroups = useMemo(() => {
    const sorted = Object.values(accessoryRecordMap).sort((a, b) => {
      const metaA = accessoryReleaseMeta[a.modelId.toUpperCase()];
      const metaB = accessoryReleaseMeta[b.modelId.toUpperCase()];
      const tsA = metaA?.timestamp ?? 0;
      const tsB = metaB?.timestamp ?? 0;
      if (tsA !== tsB) return tsB - tsA;
      const orderA = metaA?.order ?? Number.MAX_SAFE_INTEGER;
      const orderB = metaB?.order ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      const nameDiff = a.name.localeCompare(b.name);
      if (nameDiff !== 0) return nameDiff;
      return a.modelId.localeCompare(b.modelId);
    });
    return [
      { title: 'Nothing', items: sorted.filter((a) => a.brand === 'Nothing') },
      { title: 'CMF by Nothing', items: sorted.filter((a) => a.brand === 'CMF') },
    ];
  }, []);

  if (!isMounted || globalThis.document === undefined) return null;

  const totalPinned = pinnedDevices.length + pinnedAccessories.length;

  const handleClearAll = () => {
    clearPinnedDevices();
    clearPinnedAccessories();
  };

  return (
    <div
      className={clsx(styles.overlay, isExiting && styles.overlayExiting)}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={clsx(styles.modal, isExiting && styles.modalExiting)}
        role="dialog"
        aria-modal="true"
        aria-labelledby="my-devices-modal-title"
        tabIndex={-1}
      >
        <div className={styles.header}>
          <div className={styles.headerText}>
            <h2 id="my-devices-modal-title" className={styles.title}>
              My Devices
            </h2>
            <p className={styles.subtitle}>
              Select your phones, audio, or watches to keep them pinned across the site.
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="Close My Devices"
            title="Close"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>

        <div className={styles.tabBar} role="tablist" aria-label="Device categories">
          <button
            id="my-devices-tab-phones"
            type="button"
            role="tab"
            aria-selected={activeTab === 'phones'}
            aria-controls="my-devices-panel-phones"
            className={clsx(styles.tabBtn, activeTab === 'phones' && styles.tabBtnActive)}
            onClick={() => setActiveTab('phones')}
          >
            <span>Phones</span>
            {pinnedDevices.length > 0 && <span className={styles.tabCount}>{pinnedDevices.length}</span>}
          </button>
          <button
            id="my-devices-tab-accessories"
            type="button"
            role="tab"
            aria-selected={activeTab === 'accessories'}
            aria-controls="my-devices-panel-accessories"
            className={clsx(styles.tabBtn, activeTab === 'accessories' && styles.tabBtnActive)}
            onClick={() => setActiveTab('accessories')}
          >
            <span>Audio &amp; Watches</span>
            {pinnedAccessories.length > 0 && <span className={styles.tabCount}>{pinnedAccessories.length}</span>}
          </button>
        </div>

        <div className={styles.body}>
          {activeTab === 'phones' ? (
            <div id="my-devices-panel-phones" role="tabpanel" aria-labelledby="my-devices-tab-phones">
              {phoneGroups.map(
                (group) =>
                  group.items.length > 0 && (
                    <div key={group.title} className={styles.group}>
                      <h3 className={styles.groupTitle}>{group.title}</h3>
                      <div className={styles.itemGrid}>
                        {group.items.map((device) => {
                          const code = device.codename.toLowerCase();
                          const isPinned = isDevicePinned(code);
                          const hasImgError = Boolean(imgErrors[`phone-${code}`]);
                          return (
                            <button
                              key={code}
                              type="button"
                              className={clsx(styles.deviceOption, isPinned && styles.deviceOptionPinned)}
                              onClick={() => togglePinnedDevice(code)}
                              aria-pressed={isPinned}
                            >
                              {!hasImgError ? (
                                <img
                                  src={withBaseUrl(`/img/devices/thumbs/${code}.webp`)}
                                  alt=""
                                  aria-hidden="true"
                                  className={styles.itemThumb}
                                  width={24}
                                  height={24}
                                  loading="lazy"
                                  decoding="async"
                                  onError={() => setImgErrors((prev) => ({ ...prev, [`phone-${code}`]: true }))}
                                />
                              ) : (
                                <span className={styles.itemFallback} aria-hidden="true">
                                  {device.brand === 'CMF' ? 'C' : 'N'}
                                </span>
                              )}
                              <span className={styles.itemText}>
                                <span className={styles.itemName}>{formatPhoneName(device)}</span>
                                <span className={styles.itemMeta}>{device.codename.toUpperCase()}</span>
                              </span>
                              <span className={clsx(styles.checkCircle, isPinned && styles.checkCircleActive)} aria-hidden="true">
                                {isPinned && (
                                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="20 6 9 17 4 12" />
                                  </svg>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ),
              )}
            </div>
          ) : (
            <div id="my-devices-panel-accessories" role="tabpanel" aria-labelledby="my-devices-tab-accessories">
              {accessoryGroups.map(
                (group) =>
                  group.items.length > 0 && (
                    <div key={group.title} className={styles.group}>
                      <h3 className={styles.groupTitle}>{group.title}</h3>
                      <div className={styles.itemGrid}>
                        {group.items.map((item) => {
                          const isPinned = isAccessoryPinned(item.modelId);
                          const hasImgError = Boolean(imgErrors[`acc-${item.modelId}`]);
                          return (
                            <button
                              key={item.modelId}
                              type="button"
                              className={clsx(styles.deviceOption, isPinned && styles.deviceOptionPinned)}
                              onClick={() => togglePinnedAccessory(item.modelId)}
                              aria-pressed={isPinned}
                            >
                              {!hasImgError ? (
                                <img
                                  src={withBaseUrl(`/img/accessories/${item.modelId}.webp`)}
                                  alt=""
                                  aria-hidden="true"
                                  className={styles.itemThumb}
                                  width={24}
                                  height={24}
                                  loading="lazy"
                                  decoding="async"
                                  onError={() => setImgErrors((prev) => ({ ...prev, [`acc-${item.modelId}`]: true }))}
                                />
                              ) : (
                                <span className={styles.itemFallback} aria-hidden="true">
                                  {item.brand === 'CMF' ? 'C' : 'N'}
                                </span>
                              )}
                              <span className={styles.itemText}>
                                <span className={styles.itemName}>{item.name}</span>
                                <span className={styles.itemMeta}>{item.modelId} · v{item.version}</span>
                              </span>
                              <span className={clsx(styles.checkCircle, isPinned && styles.checkCircleActive)} aria-hidden="true">
                                {isPinned && (
                                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="20 6 9 17 4 12" />
                                  </svg>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ),
              )}
            </div>
          )}
        </div>

        {pinnedDevices.length > 0 && (
          <div className={styles.quickLinks}>
            <span className={styles.quickLinksLabel}>Jump to</span>
            <Link to="/docs/firmware" className={styles.quickLink} onClick={onClose}>
              Firmware
            </Link>
            <Link to="/docs/changelogs" className={styles.quickLink} onClick={onClose}>
              Changelogs
            </Link>
            <Link to="/compare" className={styles.quickLink} onClick={onClose}>
              Compare
            </Link>
          </div>
        )}

        <div className={styles.footer}>
          <span className={styles.footerSummary}>
            {totalPinned === 0 ? 'No devices pinned' : `${totalPinned} ${totalPinned === 1 ? 'device' : 'devices'} pinned`}
          </span>
          <div className={styles.footerActions}>
            {totalPinned > 0 && (
              <button type="button" className={styles.clearBtn} onClick={handleClearAll}>
                Clear all
              </button>
            )}
            <button type="button" className={styles.doneBtn} onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
