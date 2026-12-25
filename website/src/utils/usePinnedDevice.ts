import { useCallback, useEffect, useState } from 'react';
import devicesMetadata from '../data/devices-metadata.json';

const PINNED_DEVICE_KEY = 'na_pinned_device_v1';
const listeners = new Set<(value: string | null) => void>();
let currentPinned: string | null = null;
let initializedFromStorage = false;

const CODENAME_TO_FOLDER = new Map<string, string>();
for (const device of devicesMetadata) {
  const folder = (device.folder || device.codename).toLowerCase();
  CODENAME_TO_FOLDER.set(device.codename.toLowerCase(), folder);
  CODENAME_TO_FOLDER.set(folder, folder);
}

export function resolvePinnedFolder(codename: string | null): string | null {
  if (!codename) return null;
  const key = codename.trim().toLowerCase();
  if (!key) return null;
  return CODENAME_TO_FOLDER.get(key) ?? key;
}

function readPinned(): string | null {
  if (globalThis.localStorage === undefined) return null;
  try {
    const raw = localStorage.getItem(PINNED_DEVICE_KEY);
    return raw ? raw.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

function notifyAll(value: string | null): void {
  listeners.forEach((cb) => cb(value));
}

export function usePinnedDevice() {
  const [pinnedDevice, setPinnedState] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState<boolean>(false);

  useEffect(() => {
    if (!initializedFromStorage) {
      currentPinned = readPinned();
      initializedFromStorage = true;
    }
    const sync = (value: string | null) => setPinnedState(value);
    sync(currentPinned);
    setHydrated(true);
    listeners.add(sync);

    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === PINNED_DEVICE_KEY) {
        currentPinned = readPinned();
        notifyAll(currentPinned);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setPinnedDevice = useCallback((codename: string | null) => {
    const normalized = codename ? codename.trim().toLowerCase() : null;
    currentPinned = normalized;
    initializedFromStorage = true;
    try {
      if (normalized) localStorage.setItem(PINNED_DEVICE_KEY, normalized);
      else localStorage.removeItem(PINNED_DEVICE_KEY);
    } catch {
      // Ignore storage write failures in restricted browsing modes.
    }
    notifyAll(normalized);
  }, []);

  const togglePinnedDevice = useCallback(
    (codename: string) => {
      const normalized = codename.trim().toLowerCase();
      setPinnedDevice(currentPinned === normalized ? null : normalized);
    },
    [setPinnedDevice],
  );

  return {
    pinnedDevice,
    pinnedFolder: resolvePinnedFolder(pinnedDevice),
    hydrated,
    setPinnedDevice,
    togglePinnedDevice,
  };
}
