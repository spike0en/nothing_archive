import { useCallback, useEffect, useMemo, useState } from 'react';
import devicesMetadata from '../data/devices-metadata.json';

const PINNED_DEVICES_KEY = 'na_pinned_devices_v2';
const LEGACY_PINNED_DEVICE_KEY = 'na_pinned_device_v1';
const PINNED_ACCESSORIES_KEY = 'na_pinned_accessories_v1';

const deviceListeners = new Set<(value: string[]) => void>();
let currentPinnedDevices: string[] = [];
let devicesInitialized = false;

const accessoryListeners = new Set<(value: string[]) => void>();
let currentPinnedAccessories: string[] = [];
let accessoriesInitialized = false;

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

function normalizeStringList(raw: string | null, transform: (v: string) => string): string[] {
  if (!raw) return [];
  try {
    const parsed: string[] = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (!item) continue;
      const clean = transform(String(item).trim());
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        result.push(clean);
      }
    }
    return result;
  } catch {
    return [];
  }
}

function readPinnedDevices(): string[] {
  if (globalThis.localStorage === undefined) return [];
  try {
    const rawV2 = localStorage.getItem(PINNED_DEVICES_KEY);
    if (rawV2 !== null) {
      return normalizeStringList(rawV2, (v) => v.toLowerCase());
    }
    const legacy = localStorage.getItem(LEGACY_PINNED_DEVICE_KEY);
    if (legacy) {
      const normalized = legacy.trim().toLowerCase();
      if (normalized) {
        const migrated = [normalized];
        localStorage.setItem(PINNED_DEVICES_KEY, JSON.stringify(migrated));
        return migrated;
      }
    }
    return [];
  } catch {
    return [];
  }
}

function writePinnedDevices(values: string[]): void {
  if (globalThis.localStorage === undefined) return;
  try {
    if (values.length > 0) {
      localStorage.setItem(PINNED_DEVICES_KEY, JSON.stringify(values));
    } else {
      localStorage.removeItem(PINNED_DEVICES_KEY);
    }
    localStorage.removeItem(LEGACY_PINNED_DEVICE_KEY);
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

function notifyDeviceListeners(values: string[]): void {
  deviceListeners.forEach((cb) => cb(values));
}

function readPinnedAccessories(): string[] {
  if (globalThis.localStorage === undefined) return [];
  try {
    return normalizeStringList(localStorage.getItem(PINNED_ACCESSORIES_KEY), (v) => v.toUpperCase());
  } catch {
    return [];
  }
}

function writePinnedAccessories(values: string[]): void {
  if (globalThis.localStorage === undefined) return;
  try {
    if (values.length > 0) {
      localStorage.setItem(PINNED_ACCESSORIES_KEY, JSON.stringify(values));
    } else {
      localStorage.removeItem(PINNED_ACCESSORIES_KEY);
    }
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

function notifyAccessoryListeners(values: string[]): void {
  accessoryListeners.forEach((cb) => cb(values));
}

let storageListenerAttached = false;

function handleSharedStorage(e: StorageEvent): void {
  if (e.key === null || e.key === PINNED_DEVICES_KEY || e.key === LEGACY_PINNED_DEVICE_KEY) {
    currentPinnedDevices = readPinnedDevices();
    notifyDeviceListeners(currentPinnedDevices);
  }
  if (e.key === null || e.key === PINNED_ACCESSORIES_KEY) {
    currentPinnedAccessories = readPinnedAccessories();
    notifyAccessoryListeners(currentPinnedAccessories);
  }
}

function attachSharedStorageListener(): void {
  if (globalThis.window === undefined) return;
  if (!storageListenerAttached && deviceListeners.size + accessoryListeners.size > 0) {
    window.addEventListener('storage', handleSharedStorage);
    storageListenerAttached = true;
  }
}

function detachSharedStorageListenerIfIdle(): void {
  if (globalThis.window === undefined) return;
  if (storageListenerAttached && deviceListeners.size + accessoryListeners.size === 0) {
    window.removeEventListener('storage', handleSharedStorage);
    storageListenerAttached = false;
  }
}

export function usePinnedDevice() {
  const [pinnedDevices, setPinnedDevicesState] = useState<string[]>([]);
  const [hydrated, setHydrated] = useState<boolean>(false);

  useEffect(() => {
    if (!devicesInitialized) {
      currentPinnedDevices = readPinnedDevices();
      devicesInitialized = true;
    }
    const sync = (values: string[]) => setPinnedDevicesState(values);
    sync(currentPinnedDevices);
    setHydrated(true);
    deviceListeners.add(sync);
    attachSharedStorageListener();
    return () => {
      deviceListeners.delete(sync);
      detachSharedStorageListenerIfIdle();
    };
  }, []);

  const commitDevices = useCallback((next: string[]) => {
    currentPinnedDevices = next;
    devicesInitialized = true;
    writePinnedDevices(next);
    notifyDeviceListeners(next);
  }, []);

  const clearPinnedDevices = useCallback(() => {
    commitDevices([]);
  }, [commitDevices]);

  const togglePinnedDevice = useCallback(
    (codenameOrFolder: string) => {
      const normalized = codenameOrFolder.trim().toLowerCase();
      if (!normalized) return;

      if (currentPinnedDevices.includes(normalized)) {
        commitDevices(currentPinnedDevices.filter((item) => item !== normalized));
        return;
      }

      const resolved = resolvePinnedFolder(normalized);
      const isFolderQuery = resolved === normalized;
      if (isFolderQuery && resolved) {
        const matchesFolder = currentPinnedDevices.some((item) => resolvePinnedFolder(item) === resolved);
        if (matchesFolder) {
          commitDevices(currentPinnedDevices.filter((item) => resolvePinnedFolder(item) !== resolved));
          return;
        }
      }

      commitDevices([...currentPinnedDevices, normalized]);
    },
    [commitDevices],
  );

  const setPinnedDevice = useCallback(
    (codename: string | null) => {
      if (!codename) {
        commitDevices([]);
        return;
      }
      const normalized = codename.trim().toLowerCase();
      if (!normalized) {
        commitDevices([]);
        return;
      }
      if (!currentPinnedDevices.includes(normalized)) {
        commitDevices([...currentPinnedDevices, normalized]);
      }
    },
    [commitDevices],
  );

  const pinnedFolders = useMemo(() => {
    const seen = new Set<string>();
    const folders: string[] = [];
    for (const code of pinnedDevices) {
      const folder = resolvePinnedFolder(code);
      if (folder && !seen.has(folder)) {
        seen.add(folder);
        folders.push(folder);
      }
    }
    return folders;
  }, [pinnedDevices]);

  const isDevicePinned = useCallback(
    (codename: string) => pinnedDevices.includes(codename.trim().toLowerCase()),
    [pinnedDevices],
  );

  const isFolderPinned = useCallback(
    (folderOrCodename: string) => {
      const folder = resolvePinnedFolder(folderOrCodename);
      return Boolean(folder && pinnedFolders.includes(folder));
    },
    [pinnedFolders],
  );

  return {
    pinnedDevices,
    pinnedFolders,
    pinnedDevice: pinnedDevices[0] ?? null,
    pinnedFolder: pinnedFolders[0] ?? null,
    hydrated,
    isDevicePinned,
    isFolderPinned,
    setPinnedDevice,
    togglePinnedDevice,
    clearPinnedDevices,
  };
}

export function usePinnedAccessories() {
  const [pinnedAccessories, setPinnedAccessoriesState] = useState<string[]>([]);
  const [hydrated, setHydrated] = useState<boolean>(false);

  useEffect(() => {
    if (!accessoriesInitialized) {
      currentPinnedAccessories = readPinnedAccessories();
      accessoriesInitialized = true;
    }
    const sync = (values: string[]) => setPinnedAccessoriesState(values);
    sync(currentPinnedAccessories);
    setHydrated(true);
    accessoryListeners.add(sync);
    attachSharedStorageListener();
    return () => {
      accessoryListeners.delete(sync);
      detachSharedStorageListenerIfIdle();
    };
  }, []);

  const commitAccessories = useCallback((next: string[]) => {
    currentPinnedAccessories = next;
    accessoriesInitialized = true;
    writePinnedAccessories(next);
    notifyAccessoryListeners(next);
  }, []);

  const togglePinnedAccessory = useCallback(
    (modelId: string) => {
      const normalized = modelId.trim().toUpperCase();
      if (!normalized) return;
      if (currentPinnedAccessories.includes(normalized)) {
        commitAccessories(currentPinnedAccessories.filter((item) => item !== normalized));
      } else {
        commitAccessories([...currentPinnedAccessories, normalized]);
      }
    },
    [commitAccessories],
  );

  const clearPinnedAccessories = useCallback(() => {
    commitAccessories([]);
  }, [commitAccessories]);

  const isAccessoryPinned = useCallback(
    (modelId: string) => pinnedAccessories.includes(modelId.trim().toUpperCase()),
    [pinnedAccessories],
  );

  return {
    pinnedAccessories,
    hydrated,
    isAccessoryPinned,
    togglePinnedAccessory,
    clearPinnedAccessories,
  };
}
