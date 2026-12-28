import React, { useState, useRef, useEffect } from 'react';
import clsx from 'clsx';
import styles from './PartitionExplorer.module.css';
import { type PartitionKey } from './partitionData';
import { HierarchyView } from './HierarchyView';
import { DynamicPartitionsView } from './DynamicPartitionsView';
import { AbUpdateSimulator } from './AbUpdateSimulator';
import { AospReferencesSection } from './AospReferencesSection';

type ExplorerTab = 'stack' | 'dynamic' | 'ab_flow';

const EXPLORER_TABS: { id: ExplorerTab; label: string }[] = [
  { id: 'stack', label: 'Partition Hierarchy' },
  { id: 'dynamic', label: 'Dynamic Partitions' },
  { id: 'ab_flow', label: 'A/B Update Engine' },
];

interface PartitionExplorerContentProps {
  onMount?: () => void;
}

export default function PartitionExplorerContent({
  onMount,
}: PartitionExplorerContentProps): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<ExplorerTab>('stack');
  const [selectedPartitionKey, setSelectedPartitionKey] = useState<PartitionKey>('init_boot');
  const [selectedEmptyDeviceCodename, setSelectedEmptyDeviceCodename] = useState<string>('spacewar');
  const [startingSlot, setStartingSlot] = useState<'A' | 'B'>('A');
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (globalThis.window === undefined) return;
    const ensureSuperEmptyVisible = () => {
      // Switch off A/B Update Engine because SuperEmptyRecoveryHub mounts on stack and dynamic tabs.
      setActiveTab((prev) => (prev === 'ab_flow' ? 'stack' : prev));
    };
    const currentHash = window.location.hash.toLowerCase();
    if (currentHash === '#super-empty' || currentHash === '#super_empty') {
      ensureSuperEmptyVisible();
    }
    window.addEventListener('open-super-empty', ensureSuperEmptyVisible);
    return () => window.removeEventListener('open-super-empty', ensureSuperEmptyVisible);
  }, []);

  useEffect(() => {
    onMount?.();
  }, [onMount]);

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = EXPLORER_TABS.findIndex((t) => t.id === activeTab);
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (currentIndex + 1) % EXPLORER_TABS.length;
    else if (e.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + EXPLORER_TABS.length) % EXPLORER_TABS.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = EXPLORER_TABS.length - 1;

    if (nextIndex !== null) {
      e.preventDefault();
      setActiveTab(EXPLORER_TABS[nextIndex].id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <div
          className={styles.tabButtons}
          role="tablist"
          aria-label="Partition Explorer views"
          onKeyDown={handleTabKeyDown}
        >
          {EXPLORER_TABS.map((tab, idx) => {
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                id={`pe-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls={`pe-panel-${tab.id}`}
                tabIndex={isSelected ? 0 : -1}
                className={clsx(styles.tabCtaBtn, isSelected && styles.tabCtaBtnActive)}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {activeTab === 'ab_flow' && (
          <div className={styles.headerCycleControl}>
            <span className={styles.cycleLabel}>Cycle:</span>
            <div className={styles.cycleToggle} role="group" aria-label="A/B slot transition cycle">
              <button
                type="button"
                aria-pressed={startingSlot === 'A'}
                className={clsx(styles.cycleBtn, startingSlot === 'A' && styles.cycleBtnActive)}
                onClick={() => setStartingSlot('A')}
              >
                Slot A ➔ Slot B
              </button>
              <button
                type="button"
                aria-pressed={startingSlot === 'B'}
                className={clsx(styles.cycleBtn, startingSlot === 'B' && styles.cycleBtnActive)}
                onClick={() => setStartingSlot('B')}
              >
                Slot B ➔ Slot A
              </button>
            </div>
          </div>
        )}
      </div>

      {activeTab === 'stack' && (
        <div id="pe-panel-stack" role="tabpanel" aria-labelledby="pe-tab-stack">
          <HierarchyView
            selectedKey={selectedPartitionKey}
            onSelectKey={setSelectedPartitionKey}
            selectedEmptyDeviceCodename={selectedEmptyDeviceCodename}
            onSelectEmptyDeviceCodename={setSelectedEmptyDeviceCodename}
          />
        </div>
      )}

      {activeTab === 'dynamic' && (
        <div id="pe-panel-dynamic" role="tabpanel" aria-labelledby="pe-tab-dynamic">
          <DynamicPartitionsView
            selectedEmptyDeviceCodename={selectedEmptyDeviceCodename}
            onSelectEmptyDeviceCodename={setSelectedEmptyDeviceCodename}
          />
        </div>
      )}

      {activeTab === 'ab_flow' && (
        <div id="pe-panel-ab_flow" role="tabpanel" aria-labelledby="pe-tab-ab_flow">
          <AbUpdateSimulator startingSlot={startingSlot} />
        </div>
      )}

      <AospReferencesSection />
    </div>
  );
}
