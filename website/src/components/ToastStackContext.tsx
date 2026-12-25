import React, { useSyncExternalStore } from 'react';

interface ToastStackValue {
  supportNudgeActive: boolean;
  setSupportNudgeActive: (active: boolean) => void;
}

// External store keeps <Root> and plugin-pwa's separate PwaReloadPopup React root in sync.
let supportNudgeActiveStore = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return supportNudgeActiveStore;
}

function getServerSnapshot(): boolean {
  return false;
}

function setStoreActive(active: boolean): void {
  if (supportNudgeActiveStore === active) return;
  supportNudgeActiveStore = active;
  listeners.forEach((listener) => listener());
}

export function ToastStackProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <>{children}</>;
}

export function useToastStack(): ToastStackValue {
  const supportNudgeActive = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return { supportNudgeActive, setSupportNudgeActive: setStoreActive };
}
