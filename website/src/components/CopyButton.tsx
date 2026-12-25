import { useEffect } from 'react';

// Suppresses CSS transitions briefly during theme switches to avoid color flashes.
export default function CopyButtonSetup(): null {
  useEffect(() => {
    if (globalThis.window === undefined || globalThis.document === undefined) {
      return;
    }

    let isInitialMount = true;
    const mountTimer = setTimeout(() => {
      isInitialMount = false;
    }, 500);

    let themeTransitionTimeout: ReturnType<typeof setTimeout> | null = null;

    const triggerThemeTransition = () => {
      document.documentElement.classList.add('theme-transition');
      if (themeTransitionTimeout) {
        clearTimeout(themeTransitionTimeout);
      }
      themeTransitionTimeout = setTimeout(() => {
        document.documentElement.classList.remove('theme-transition');
      }, 300);
    };

    const handleToggleClick = (event: MouseEvent) => {
      // SAFETY: Mouse event targets inside the document are Elements for ancestor lookup.
      const target = event.target as HTMLElement | null;
      if (
        target?.closest('button[class*="toggleButton"]') ||
        target?.closest('[aria-label*="Switch between dark and light mode"]') ||
        target?.closest('[class*="toggleContainer"]')
      ) {
        triggerThemeTransition();
      }
    };
    document.addEventListener('click', handleToggleClick, { capture: true, passive: true });

    const themeObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.attributeName === 'data-theme' && !isInitialMount) {
          triggerThemeTransition();
        }
      }
    });

    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });

    return () => {
      clearTimeout(mountTimer);
      if (themeTransitionTimeout) {
        clearTimeout(themeTransitionTimeout);
      }
      themeObserver.disconnect();
      document.removeEventListener('click', handleToggleClick, { capture: true });
    };
  }, []);

  return null;
}
