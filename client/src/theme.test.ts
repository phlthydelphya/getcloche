import { afterEach, expect, it } from 'vitest';
import { applyStoredTheme, applyTheme, effectiveTheme } from './theme';

afterEach(() => {
  delete document.documentElement.dataset.theme;
  localStorage.clear();
});

it('applies the remembered light or dark choice at start, and leaves the system to decide otherwise', () => {
  localStorage.setItem('latch.pref.theme', 'dark');
  applyStoredTheme();
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(effectiveTheme()).toBe('dark');
  localStorage.setItem('latch.pref.theme', 'system');
  applyStoredTheme();
  expect(document.documentElement.dataset.theme).toBeUndefined();
  localStorage.setItem('latch.pref.theme', 'purple');
  applyTheme('light');
  applyStoredTheme();
  expect(document.documentElement.dataset.theme).toBeUndefined();
});
