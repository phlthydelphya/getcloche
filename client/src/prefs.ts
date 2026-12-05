// The only module allowed to touch browser storage (enforced by npm run check:privacy).
// camera, mic and speaker are the deviceIds last chosen ('' is the browser's default). The
// browser scopes them to this origin; they never leave the device (owner, 2026-11-18).
export interface Prefs { theme: 'system' | 'light' | 'dark'; volume: number; camera: string; mic: string; speaker: string }

const KEYS = {
  theme: 'latch.pref.theme',
  volume: 'latch.pref.volume',
  camera: 'latch.pref.camera',
  mic: 'latch.pref.mic',
  speaker: 'latch.pref.speaker',
} as const;
export const PREF_STORAGE_KEYS = Object.values(KEYS);
const DEFAULTS: Prefs = { theme: 'system', volume: 1, camera: '', mic: '', speaker: '' };

// A deviceId is an opaque token: Chrome's are 64 hex characters, Firefox's base64.
const deviceId = (v: unknown): v is string => typeof v === 'string' && v.length <= 256 && /^[\w+/=.-]*$/.test(v);

const valid: { [K in keyof Prefs]: (v: unknown) => v is Prefs[K] } = {
  theme: (v): v is Prefs['theme'] => v === 'system' || v === 'light' || v === 'dark',
  volume: (v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1,
  camera: deviceId,
  mic: deviceId,
  speaker: deviceId,
};

function store(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function readPrefs(): Prefs {
  const s = store();
  const out = { ...DEFAULTS };
  if (!s) return out;
  try {
    const theme = s.getItem(KEYS.theme);
    if (valid.theme(theme)) out.theme = theme;
    const raw = s.getItem(KEYS.volume);
    const volume = raw === null ? NaN : Number(raw);
    if (valid.volume(volume)) out.volume = volume;
    for (const key of ['camera', 'mic', 'speaker'] as const) {
      const id = s.getItem(KEYS[key]);
      if (valid[key](id)) out[key] = id;
    }
  } catch { /* storage unavailable: defaults */ }
  return out;
}

/** Stores one preference. A device choice of '' (the default) removes its key. */
export function writePref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  if (!valid[key](value)) return;
  try {
    if (value === '') store()?.removeItem(KEYS[key]);
    else store()?.setItem(KEYS[key], String(value));
  } catch { /* storage unavailable */ }
}
