import { beforeEach, expect, it } from 'vitest';
import { PREF_STORAGE_KEYS, readPrefs, writePref } from './prefs';

const DEFAULTS = { theme: 'system', volume: 1, camera: '', mic: '', speaker: '' };

beforeEach(() => localStorage.clear());

it('returns defaults when nothing is stored or values are invalid', () => {
  expect(readPrefs()).toEqual(DEFAULTS);
  localStorage.setItem('latch.pref.volume', '9');
  localStorage.setItem('latch.pref.theme', 'neon');
  localStorage.setItem('latch.pref.camera', '<script>');
  localStorage.setItem('latch.pref.mic', 'x'.repeat(257));
  expect(readPrefs()).toEqual(DEFAULTS);
});
it('round-trips valid values and only writes allowlisted keys', () => {
  writePref('volume', 0.4);
  writePref('theme', 'dark');
  writePref('camera', 'a'.repeat(64));
  writePref('mic', 'Zm9v+/bar=');
  writePref('speaker', 'default');
  expect(readPrefs()).toEqual({ theme: 'dark', volume: 0.4, camera: 'a'.repeat(64), mic: 'Zm9v+/bar=', speaker: 'default' });
  expect(Object.keys(localStorage).sort()).toEqual([...PREF_STORAGE_KEYS].sort());
});
it('a device choice of the default removes its key', () => {
  writePref('camera', 'cam-2');
  expect(localStorage.getItem('latch.pref.camera')).toBe('cam-2');
  writePref('camera', '');
  expect(localStorage.getItem('latch.pref.camera')).toBeNull();
  expect(readPrefs().camera).toBe('');
});
it('ignores invalid writes and never uses sessionStorage', () => {
  writePref('volume', 5);
  writePref('speaker', 'a b');
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});
