/*
 * Obscura — LUT library.
 * - parseCube(): Adobe/Resolve .cube files (3D, and 1D expanded to 3D).
 * - encode()/decode(): 16-bit base64 packing for chrome.storage.
 * - BUILTINS: procedural looks generated on demand, so nothing is downloaded.
 * Data layout matches WebGL texImage3D: R varies fastest, then G, then B.
 */
(() => {
  'use strict';
  const root = (globalThis.Obscura = globalThis.Obscura || {});
  if (root.Luts) return;

  const MAX_SIZE = 65;

  function parseCube(text, fallbackName = 'Imported LUT') {
    let title = '';
    let size3 = 0;
    let size1 = 0;
    let dmin = [0, 0, 0];
    let dmax = [1, 1, 1];
    const values = [];

    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const head = line.split(/\s+/)[0].toUpperCase();
      if (head === 'TITLE') { title = line.replace(/^TITLE\s+/i, '').replace(/^"|"$/g, ''); continue; }
      if (head === 'LUT_3D_SIZE') { size3 = parseInt(line.split(/\s+/)[1], 10); continue; }
      if (head === 'LUT_1D_SIZE') { size1 = parseInt(line.split(/\s+/)[1], 10); continue; }
      if (head === 'DOMAIN_MIN') { dmin = line.split(/\s+/).slice(1, 4).map(Number); continue; }
      if (head === 'DOMAIN_MAX') { dmax = line.split(/\s+/).slice(1, 4).map(Number); continue; }
      if (head === 'LUT_1D_INPUT_RANGE' || head === 'LUT_3D_INPUT_RANGE') {
        const [lo, hi] = line.split(/\s+/).slice(1, 3).map(Number);
        dmin = [lo, lo, lo]; dmax = [hi, hi, hi];
        continue;
      }
      if (/^[A-Z_]+$/.test(head)) continue; // unknown keyword — ignore
      const parts = line.split(/\s+/);
      if (parts.length < 3) continue;
      values.push(Number(parts[0]), Number(parts[1]), Number(parts[2]));
    }

    if (values.some((v) => !Number.isFinite(v))) throw new Error('This .cube file has non-numeric table entries.');

    let size;
    let data;
    if (size3) {
      if (size3 < 2 || size3 > MAX_SIZE) throw new Error(`LUT size ${size3} isn't supported (2–${MAX_SIZE}).`);
      if (values.length !== size3 ** 3 * 3) throw new Error(`Expected ${size3 ** 3} entries for a ${size3}³ LUT, found ${values.length / 3}.`);
      size = size3;
      data = Float32Array.from(values);
    } else if (size1) {
      if (values.length !== size1 * 3) throw new Error(`Expected ${size1} entries for a 1D LUT, found ${values.length / 3}.`);
      // Expand the per-channel curve into a 33³ cube.
      size = 33;
      data = new Float32Array(size ** 3 * 3);
      const curve = (ch, x) => {
        const f = x * (size1 - 1);
        const i = Math.min(size1 - 2, Math.floor(f));
        const t = f - i;
        return values[i * 3 + ch] * (1 - t) + values[(i + 1) * 3 + ch] * t;
      };
      let o = 0;
      for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
        data[o++] = curve(0, r / (size - 1));
        data[o++] = curve(1, g / (size - 1));
        data[o++] = curve(2, b / (size - 1));
      }
    } else {
      throw new Error('It has no LUT_3D_SIZE or LUT_1D_SIZE line, so it isn’t a .cube LUT.');
    }

    return { name: title || fallbackName, size, data, domainMin: dmin, domainMax: dmax };
  }

  // Float32 [0,1] → Uint16 → base64. ~0.0015% step, invisible after 8-bit output.
  function encode(lut) {
    const u16 = new Uint16Array(lut.data.length);
    for (let i = 0; i < u16.length; i++) u16[i] = Math.round(Math.min(1, Math.max(0, lut.data[i])) * 65535);
    const bytes = new Uint8Array(u16.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { name: lut.name, size: lut.size, domainMin: lut.domainMin, domainMax: lut.domainMax, data16: btoa(bin) };
  }

  function decode(stored) {
    const bin = atob(stored.data16);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const u16 = new Uint16Array(bytes.buffer);
    const data = new Float32Array(u16.length);
    for (let i = 0; i < u16.length; i++) data[i] = u16[i] / 65535;
    return { name: stored.name, size: stored.size, data, domainMin: stored.domainMin || [0, 0, 0], domainMax: stored.domainMax || [1, 1, 1] };
  }

  // ---- Built-in looks -------------------------------------------------------
  const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const mix = (a, b, t) => a + (b - a) * t;
  const sat = (x) => Math.min(1, Math.max(0, x));
  const smooth = (x) => x * x * (3 - 2 * x);
  const scurve = (x, k) => mix(x, smooth(sat(x)), k);

  const BUILTIN_DEFS = [
    {
      id: 'builtin:warm-film', name: 'Warm film',
      // The warmth is partly a fixed offset so it shows on dim laptop cameras, not only in
      // bright areas.
      fn(r, g, b) {
        r = scurve(r, 0.3); g = scurve(g, 0.3); b = scurve(b, 0.25);
        const y = luma(r, g, b);
        r = mix(y, r, 0.9) + 0.025 + 0.07 * y; g = mix(y, g, 0.9) + 0.012 + 0.02 * y; b = mix(y, b, 0.9) - 0.02 - 0.06 * y;
        return [0.03 + r * 0.95, 0.025 + g * 0.95, 0.035 + b * 0.93];
      },
    },
    {
      id: 'builtin:teal-orange', name: 'Teal and orange',
      // Colour is pulled onto the orange–teal axis (BT.709 Cb/Cr): skin and warm hues
      // towards orange, the rest towards teal, other hues muted; deep shadows lean teal.
      fn(r, g, b) {
        const y = luma(r, g, b);
        const ax = -0.64, ay = 0.77; // orange, as (Cb, Cr)
        const cb = (b - y) / 1.8556, cr = (r - y) / 1.5748;
        const sh = 1 - smooth(sat(y * 3));
        const hi = smooth(sat((y - 0.5) / 0.5));
        const d = (cb * ax + cr * ay) * 1.5 + 0.035 * (hi - sh);
        const p = (-cb * ay + cr * ax) * 0.55;
        const cb2 = d * ax - p * ay, cr2 = d * ay + p * ax;
        const R = y + 1.5748 * cr2, B = y + 1.8556 * cb2, G = (y - 0.2126 * R - 0.0722 * B) / 0.7152;
        return [scurve(R, 0.25), scurve(G, 0.25), scurve(B, 0.25)];
      },
    },
    {
      id: 'builtin:bleach', name: 'Bleach bypass',
      fn(r, g, b) {
        const y = luma(r, g, b);
        const ov = (a, s) => (s < 0.5 ? 2 * a * s : 1 - 2 * (1 - a) * (1 - s));
        return [mix(r, ov(r, y), 0.7), mix(g, ov(g, y), 0.7), mix(b, ov(b, y), 0.7)].map((c, i) => mix(y, c, 0.55) + [0, 0, 0.01][i]);
      },
    },
    {
      id: 'builtin:mono', name: 'Monochrome',
      fn(r, g, b) {
        const y = scurve(0.25 * r + 0.65 * g + 0.1 * b, 0.4);
        return [y, y, y];
      },
    },
    {
      id: 'builtin:faded', name: 'Faded print',
      fn(r, g, b) {
        const y = luma(r, g, b);
        return [r, g, b].map((c, i) => 0.07 + mix(y, c, 0.75) * 0.86 + [0.01, 0, 0.02][i]);
      },
    },
    {
      id: 'builtin:clean-cool', name: 'Clean daylight',
      fn(r, g, b) {
        r = scurve(r, 0.2) * 0.96; g = scurve(g, 0.2) * 0.995; b = scurve(b, 0.2) * 1.06 + 0.012;
        const y = luma(r, g, b);
        return [mix(y, r, 1.12), mix(y, g, 1.12), mix(y, b, 1.12)];
      },
    },
  ];

  const cache = new Map();
  function buildBuiltin(def, size = 33) {
    if (cache.has(def.id)) return cache.get(def.id);
    const data = new Float32Array(size ** 3 * 3);
    let o = 0;
    for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
      const out = def.fn(r / (size - 1), g / (size - 1), b / (size - 1));
      data[o++] = sat(out[0]); data[o++] = sat(out[1]); data[o++] = sat(out[2]);
    }
    const lut = { name: def.name, size, data, domainMin: [0, 0, 0], domainMax: [1, 1, 1] };
    cache.set(def.id, lut);
    return lut;
  }

  const BUILTINS = BUILTIN_DEFS.map(({ id, name }) => ({ id, name }));

  // Resolve a LUT id against built-ins and the user's stored library.
  function resolve(id, library) {
    if (!id || id === 'none') return null;
    const def = BUILTIN_DEFS.find((d) => d.id === id);
    if (def) return buildBuiltin(def);
    const entry = (library || []).find((l) => l.id === id);
    if (!entry) return null;
    if (!cache.has(id)) cache.set(id, decode(entry));
    return cache.get(id);
  }

  function forget(id) { cache.delete(id); }

  root.Luts = { parseCube, encode, decode, resolve, forget, BUILTINS, MAX_SIZE };
})();
