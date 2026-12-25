import { useCallback, useEffect, useState } from 'react';

const BOOKMARKS_KEY = 'na_showcase_bookmarks_v1';

function readBookmarks(): string[] {
  if (globalThis.localStorage === undefined) return [];
  try {
    const raw = localStorage.getItem(BOOKMARKS_KEY);
    if (!raw) return [];
    const parsed: string[] = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s) => Boolean(s) && s.constructor === String);
  } catch {
    return [];
  }
}

function writeBookmarks(next: Set<string>): void {
  try {
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(Array.from(next)));
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

export function useShowcaseBookmarks() {
  const [bookmarks, setBookmarks] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setBookmarks(new Set(readBookmarks()));
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === BOOKMARKS_KEY) {
        setBookmarks(new Set(readBookmarks()));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const toggleBookmark = useCallback((slug: string) => {
    setBookmarks((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      writeBookmarks(next);
      return next;
    });
  }, []);

  const importBookmarks = useCallback((slugs: string[]) => {
    setBookmarks((prev) => {
      const next = new Set(prev);
      for (const s of slugs) {
        if (s) next.add(s);
      }
      writeBookmarks(next);
      return next;
    });
  }, []);

  const clearBookmarks = useCallback(() => {
    const empty = new Set<string>();
    writeBookmarks(empty);
    setBookmarks(empty);
  }, []);

  return { bookmarks, toggleBookmark, importBookmarks, clearBookmarks };
}
