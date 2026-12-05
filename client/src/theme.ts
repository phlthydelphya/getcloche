import { useCallback, useEffect, useState } from 'react';
import { readPrefs, writePref } from './prefs';
import type { Prefs } from './prefs';

export type Theme = 'light' | 'dark';

const darkQuery = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null);

/** The theme the page shows: the one chosen (data-theme on <html>), else the system's. Every sheet
    pairs its dark media query with [data-theme] rules, so the attribute wins everywhere. */
export function effectiveTheme(): Theme {
  const chosen = document.documentElement.dataset.theme;
  if (chosen === 'light' || chosen === 'dark') return chosen;
  return darkQuery()?.matches ? 'dark' : 'light';
}

/** Put a theme preference on the page: 'system' removes the choice and lets the system decide. */
export function applyTheme(pref: Prefs['theme']): void {
  if (pref === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = pref;
}

/** Apply the remembered choice at start, before the first paint of any page. */
export function applyStoredTheme(): void {
  applyTheme(readPrefs().theme);
}

/** The shown theme and a toggle to the other one, remembered on this device (latch.pref.theme). */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(effectiveTheme);
  useEffect(() => {
    const query = darkQuery();
    if (!query) return;
    const follow = () => setTheme(effectiveTheme());
    query.addEventListener('change', follow);
    return () => query.removeEventListener('change', follow);
  }, []);
  const toggle = useCallback(() => {
    const next: Theme = effectiveTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    writePref('theme', next);
    setTheme(next);
  }, []);
  return [theme, toggle];
}
