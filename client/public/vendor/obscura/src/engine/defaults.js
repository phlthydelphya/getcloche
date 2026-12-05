/*
 * Obscura — shared settings schema.
 * Classic script: loaded by the service worker (importScripts), the isolated-world
 * content script, and the extension UI pages. Attaches to globalThis.Obscura.
 */
(() => {
  'use strict';
  const root = (globalThis.Obscura = globalThis.Obscura || {});
  if (root.DEFAULTS) return;

  const VIRTUAL = Object.freeze({
    deviceId: 'obscura-virtual-camera',
    groupId: 'obscura-virtual-group',
    label: 'Auteura Virtual Camera',
  });

  const DEFAULTS = Object.freeze({
    version: 1,
    enabled: true, // list the virtual camera in enumerateDevices()
    preferVirtual: true, // hand it out when a site doesn't ask for a specific camera
    source: { label: '' }, // '' = system default; matched by label because deviceIds are per-origin
    output: { width: 1280, height: 720, frameRate: 30, aspect: '16:9' },
    frame: { zoom: 1, panX: 0, panY: 0, mirror: false, autoFrame: false, follow: 'one' }, // follow: 'one' person or the 'group'
    background: { mode: 'off', strength: 0.6, edge: 0.45 },
    light: { on: false, intensity: 0.5, position: 0 }, // portrait light; position −1 left … 1 right of the picture
    beauty: { smooth: 0 }, // skin smoothing, 0 = off
    look: { lutId: 'none', intensity: 1 },
    color: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, temperature: 0, tint: 0, saturation: 0 },
    autoLight: { on: false }, // exposure and white balance set from the face, on top of `color`
    denoise: { on: false }, // grain reduction: still parts of the picture averaged over frames
    finish: { sharpen: 0, vignette: 0, grain: 0 },
    hardware: { requestPTZ: false, values: {} },
    power: { mode: 'auto' }, // low-power mode: 'auto' steps down on slow machines, 'on', 'off'
  });

  // Output sizes and frame rates: offered in the panel, and fitted to each camera by the worker.
  const RESOLUTIONS = Object.freeze([[640, 360], [960, 540], [1280, 720], [1920, 1080], [2560, 1440], [3840, 2160]]);
  const FRAME_RATES = Object.freeze([15, 24, 30, 60]);

  // Aspect ratios the output can be cropped to, from the middle of the chosen resolution (or
  // around the person, with auto-framing on).
  const ASPECTS = Object.freeze({ '16:9': 16 / 9, '4:3': 4 / 3, '1:1': 1, '9:16': 9 / 16 });
  function cropTo(width, height, aspect) {
    const ar = ASPECTS[aspect];
    const even = (n) => Math.max(2, Math.round(n / 2) * 2);
    if (!ar || Math.abs(ar - width / height) < 1e-3) return [width, height];
    return ar < width / height ? [even(height * ar), height] : [width, even(width / ar)];
  }

  // A camera's output fitted to what it can give. Fresh (a camera seen for the first time, or
  // reset): its largest size and 30 fps at most, since cameras on automatic exposure rarely give
  // 60 indoors and 60 doubles each second's work. Otherwise people's own choice stands, stepped
  // down only if the camera can't give it.
  function fitOutput(settings, lim, fresh) {
    const o = settings.output;
    if (lim.width && lim.height && (fresh || o.width > lim.width || o.height > lim.height)) {
      const fit = RESOLUTIONS.filter(([w, h]) => w <= lim.width && h <= lim.height).pop();
      if (fit) [o.width, o.height] = fit;
    }
    const top = Math.round(lim.frameRate || 0);
    if (top && (fresh || o.frameRate > top)) {
      const r = FRAME_RATES.filter((x) => x <= (fresh ? Math.min(top, 30) : top)).pop();
      if (r) o.frameRate = r;
    }
  }

  // Hardware controls Chrome exposes through MediaStreamTrack constraints (ImageCapture +
  // PTZ). On ChromeOS these go through the camera HAL, so they reach the sensor without v4l2.
  const HW_KEYS = Object.freeze([
    'exposureMode', 'exposureCompensation', 'exposureTime', 'iso',
    'whiteBalanceMode', 'colorTemperature',
    'focusMode', 'focusDistance',
    'brightness', 'contrast', 'saturation', 'sharpness',
    'zoom', 'pan', 'tilt', 'torch', 'backgroundBlur',
  ]);

  // The camera's picture controls. Chrome gives no factory values for them, so each camera's
  // own are noted (`hwBase`, by label) the first time Auteura opens it, before it changes any.
  const PICTURE_KEYS = Object.freeze(['brightness', 'contrast', 'saturation', 'sharpness']);
  const isRange = (c) => !!c && typeof c.min === 'number' && c.max > c.min;
  // The middle of a control's range: what 1.4.14 and earlier reset to, far from many cameras'
  // own (contrast 48 of 0–95 and sharpness 4 of 1–7 on a webcam whose defaults are 0 and 2).
  function hwMiddle(c) {
    const step = c.step > 0 ? c.step : 1;
    return c.min + Math.round((c.max - c.min) / 2 / step) * step;
  }

  // The camera's own processing put back to neutral, whatever the OS or another app left it
  // at: automatic exposure, white balance and focus, no compensation, zoomed out and centred,
  // the camera's light and the OS's background blur off, and its picture controls as the
  // camera had them when Auteura first saw it (`base`). Without those, picture controls are
  // left alone, except saturation at its lowest (black and white), which goes to the middle.
  function hwNeutral(caps, base = {}, current = {}) {
    const out = {};
    for (const k of ['exposureMode', 'whiteBalanceMode', 'focusMode']) {
      if (Array.isArray(caps[k]) && caps[k].includes('continuous')) out[k] = 'continuous';
    }
    for (const k of ['exposureCompensation', 'pan', 'tilt']) {
      if (caps[k] && caps[k].min <= 0 && caps[k].max >= 0) out[k] = 0;
    }
    for (const k of PICTURE_KEYS) {
      const c = caps[k];
      if (!isRange(c)) continue;
      if (typeof base[k] === 'number') out[k] = clamp(base[k], c.min, c.max);
      else if (k === 'saturation' && current[k] === c.min) out[k] = hwMiddle(c);
    }
    if (caps.zoom && typeof caps.zoom.min === 'number') out.zoom = caps.zoom.min;
    for (const k of ['torch', 'backgroundBlur']) {
      if (Array.isArray(caps[k]) && caps[k].includes(false)) out[k] = false;
    }
    return out;
  }

  const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  function deepClone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  // Deep-merge `over` onto `base`, keeping only keys the base schema knows about
  // (except inside hardware.values, which is open-ended).
  function mergeInto(base, over, path) {
    const out = deepClone(base);
    if (!isPlain(over)) return out;
    for (const [k, v] of Object.entries(over)) {
      const p = path ? `${path}.${k}` : k;
      if (p === 'hardware.values') { out[k] = isPlain(v) ? deepClone(v) : {}; continue; }
      if (!(k in base)) continue;
      if (isPlain(base[k])) out[k] = mergeInto(base[k], v, p);
      else if (typeof v === typeof base[k]) out[k] = v;
    }
    return out;
  }

  function mergeSettings(stored) {
    return mergeInto(DEFAULTS, stored, '');
  }

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }

  function setPath(obj, path, value) {
    const keys = path.split('.');
    let o = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      if (!isPlain(o[keys[i]])) o[keys[i]] = {};
      o = o[keys[i]];
    }
    o[keys[keys.length - 1]] = value;
    return obj;
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // Imported looks (extension only): `luts` lists them ({ id, name, pack? }) and each table has
  // its own key, `lut:<id>`, so a page loads only the look in use. Returns the library to hand
  // an engine: the chosen look's table, plus the previous one until the engine moves on.
  async function lookLibrary(id, library = []) {
    if (!id.startsWith('custom:')) return library;
    const key = `lut:${id}`;
    const table = (await chrome.storage.local.get(key))[key];
    return [...(table ? [{ ...table, id }] : []), ...library.filter((l) => l.id !== id)].slice(0, 2);
  }

  Object.assign(root, { VIRTUAL, DEFAULTS, RESOLUTIONS, FRAME_RATES, ASPECTS, cropTo, fitOutput, HW_KEYS, PICTURE_KEYS, hwMiddle, hwNeutral, lookLibrary, mergeSettings, deepClone, getPath, setPath, clamp });
})();
