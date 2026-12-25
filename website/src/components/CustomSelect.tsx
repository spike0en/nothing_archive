import React, { useEffect, useId, useRef, useState } from 'react';
import clsx from 'clsx';
import { useClickOutside } from '../utils/useClickOutside';
import styles from './CustomSelect.module.css';

export interface CustomSelectOption {
  value: string;
  label: string;
  triggerLabel?: string;
  meta?: string;
  badge?: string;
}

interface CustomSelectProps {
  value: string;
  options: readonly CustomSelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  align?: 'left' | 'right';
  className?: string;
  triggerClassName?: string;
}

export default function CustomSelect({
  value,
  options,
  onChange,
  ariaLabel,
  ariaLabelledBy,
  align = 'left',
  className,
  triggerClassName,
}: CustomSelectProps): React.JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  const listboxId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useClickOutside(wrapperRef, () => setIsOpen(false), isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const selectedIdx = Math.max(
      0,
      options.findIndex((opt) => opt.value === value),
    );
    const el = optionRefs.current[selectedIdx];
    if (el) {
      el.focus();
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [isOpen, options, value]);

  const selectedOption = options.find((opt) => opt.value === value) ?? options[0];

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const count = options.length;
    if (count === 0) return;

    const currentIdx = optionRefs.current.findIndex((el) => el === document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % count;
      optionRefs.current[nextIdx]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIdx = currentIdx <= 0 ? count - 1 : currentIdx - 1;
      optionRefs.current[prevIdx]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      optionRefs.current[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      optionRefs.current[count - 1]?.focus();
    }
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !isOpen) {
      e.preventDefault();
      setIsOpen(true);
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      setIsOpen(false);
    }
  };

  return (
    <div ref={wrapperRef} className={clsx(styles.wrapper, className)}>
      <button
        ref={triggerRef}
        type="button"
        className={clsx(styles.trigger, isOpen && styles.triggerOpen, triggerClassName)}
        onClick={() => setIsOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
      >
        <span className={styles.triggerText}>
          {selectedOption ? (selectedOption.triggerLabel ?? selectedOption.label) : ''}
        </span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={clsx(styles.chevron, isOpen && styles.chevronOpen)}
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {isOpen && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          className={clsx(styles.menuPanel, align === 'right' && styles.menuPanelRight)}
          onKeyDown={handleMenuKeyDown}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={clsx(styles.menuItem, isSelected && styles.menuItemActive)}
                onClick={() => {
                  onChange(opt.value);
                  setIsOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <span className={styles.optionMain}>
                  <span className={styles.optionLabel}>{opt.label}</span>
                  {opt.meta && <span className={styles.optionMeta}>{opt.meta}</span>}
                </span>
                {opt.badge && <span className={styles.optionBadge}>{opt.badge}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
