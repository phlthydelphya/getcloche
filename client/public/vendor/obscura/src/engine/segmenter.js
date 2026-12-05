/*
 * Obscura — person segmentation.
 * Wraps the bundled MediaPipe ImageSegmenter (selfie_segmenter_landscape, 256×144).
 * Everything loads from the extension package; the vendor bundle is wrapped in a
 * network guard that refuses any URL outside chrome-extension://<this extension>/.
 * The Auteura studio app (studio/) serves this same file from a web page, where there
 * is no chrome.runtime.getURL; it sets Obscura.assetBase to the folder that holds
 * manifest.json instead, and the guard is scoped to that folder.
 */
(() => {
  'use strict';
  const root = (globalThis.Obscura = globalThis.Obscura || {});
  if (root.Segmenter) return;

  const MODEL = 'vendor/models/selfie_segmenter_landscape.tflite';
  const MODEL_W = 256, MODEL_H = 144;
  const WASM = 'vendor/mediapipe/vision_wasm_internal.wasm';

  // Following one person. The model has one class for everyone, so with two people in the
  // picture the mask is both of them; the box describes only one (see _people/_follow).
  const DIP = 0.12;      // how far the mask's top must dip between two heads, in frame heights
  const MIN_PART = 0.2;  // each side of a dip holds at least this share of the mask (not an arm)
  const NEAR = 0.2;      // how far the person followed may move between masks, in frame widths
  const LOST = 15;       // masks without them before following someone else
  const ENTER = 20;      // masks someone is seen in (missing at most 2 in a row) before joining the group
  const LEAVE = 45;      // masks without them before they leave it
  const MEASURE_EVERY = 4; // masks between Auto light's readings

  // sRGB byte → linear light, for Auto light's averages.
  const LINEAR = Float32Array.from({ length: 256 }, (_, i) => {
    const c = i / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });

  const inExtension = () => !!(globalThis.chrome && chrome.runtime && typeof chrome.runtime.getURL === 'function');
  const assetURL = (path) => (inExtension() ? chrome.runtime.getURL(path) : new URL(path, root.assetBase).href);

  class Segmenter {
    static async create(delegates = ['GPU', 'CPU']) {
      const MP = globalThis.ObscuraMediaPipe;
      if (!MP) throw new Error('Segmentation code is not loaded.');
      const res = await fetch(assetURL(MODEL));
      if (!res.ok) throw new Error(`Couldn't read the segmentation model (${res.status}).`);
      // Copied into a buffer of our own: in a Firefox content script, fetch's buffer belongs to
      // the page, and slicing it across worlds is refused.
      const bytes = new Uint8Array(await res.arrayBuffer());
      const model = new Uint8Array(bytes.length);
      model.set(bytes);
      const fileset = { wasmLoaderPath: '', wasmBinaryPath: assetURL(WASM) };

      let lastErr;
      for (const delegate of delegates) {
        try {
          // tasks-vision reads these from self and clears them after each use. In a Firefox
          // content script self is the page's window, not this script's global, so set both.
          // self.Module goes to the wasm factory: route its stdout/stderr so MediaPipe's info
          // logging doesn't flood the host page's console; keep glog errors (E…) and fatals (F…).
          const Module = {
            print() {},
            printErr(line) { if (/^[EF]\d{4}\s/.test(String(line))) console.warn('[Obscura] MediaPipe:', line); },
          };
          for (const g of new Set([globalThis, self])) Object.assign(g, { ModuleFactory: MP.moduleFactory, Module });
          const seg = await MP.ImageSegmenter.createFromOptions(fileset, {
            baseOptions: { modelAssetBuffer: model.slice(), delegate },
            runningMode: 'VIDEO',
            outputCategoryMask: false,
            outputConfidenceMasks: true,
          });
          return new Segmenter(seg, delegate);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('Segmentation failed to start.');
    }

    constructor(seg, delegate) {
      this.seg = seg;
      this.delegate = delegate;
      this.lastTs = -1;
      this.acc = null;
      this.bytes = null;
      this.w = 0;
      this.h = 0;
      this.box = null;
      this.lost = 0;
      this.crowd = [];
      this.group = null;
      this.measure = false; // set by the engine while Auto light is on
      this.measureNo = 0;
      this.cols = null;
      this.lastMs = 0;
      this.small = null;
      this.readCtx = null; // Auto light reads a copy of `small` here (_measure)
    }

    // MediaPipe returns masks at the input's size. Given the full frame, that's a mask
    // upscaled to e.g. 1920×1080, read back and smoothed here pixel by pixel. A copy at the
    // model's own size keeps the mask at 256×144; the renderer upscales it against the frame.
    _shrink(frame) {
      const fw = frame.displayWidth || frame.videoWidth || frame.naturalWidth || frame.width;
      const fh = frame.displayHeight || frame.videoHeight || frame.naturalHeight || frame.height;
      const k = Math.max(MODEL_W / fw, MODEL_H / fh);
      if (!(k < 1)) return frame;
      const w = Math.round(fw * k), h = Math.round(fh * k);
      if (!this.small || this.small.width !== w || this.small.height !== h) {
        this.small = new OffscreenCanvas(w, h);
        this.smallCtx = this.small.getContext('2d', { alpha: false });
        this.smallCtx.imageSmoothingQuality = 'medium';
      }
      this.smallCtx.drawImage(frame, 0, 0, w, h);
      return this.small;
    }

    /** Returns { data: Uint8Array, width, height, box } or null. Synchronous. */
    segment(frame, tsMs) {
      const ts = Math.max(this.lastTs + 1, Math.round(tsMs));
      this.lastTs = ts;
      const t0 = performance.now();
      let out = null;
      this.seg.segmentForVideo(this._shrink(frame), ts, (result) => {
        const masks = result.confidenceMasks || [];
        const mask = masks.length > 1 ? masks[1] : masks[0];
        if (!mask) return;
        const f = mask.getAsFloat32Array();
        const w = mask.width, h = mask.height;
        if (!this.acc || this.w !== w || this.h !== h) {
          this.acc = Float32Array.from(f);
          this.bytes = new Uint8Array(w * h);
          this.w = w; this.h = h;
        }
        if (!this.cols || this.cols.n.length !== w) {
          this.cols = { n: new Uint16Array(w), top: new Uint16Array(w), bot: new Uint16Array(w), rmin: new Uint16Array(w) };
        }
        const acc = this.acc, bytes = this.bytes;
        // Per column: how much of it is person, and the rows the person starts and ends on.
        const { n, top, bot } = this.cols;
        n.fill(0); top.fill(h); bot.fill(0);
        for (let i = 0, y = 0; y < h; y++) {
          for (let x = 0; x < w; x++, i++) {
            const d = f[i] - acc[i];
            // Small changes are flicker and get smoothed (rising faster than falling); big ones
            // are movement and are followed at once, so no sharp trail is left behind.
            const t = Math.min(1, Math.max(0, (Math.abs(d) - 0.15) / 0.45));
            const lo = d > 0 ? 0.6 : 0.4;
            const v = acc[i] + d * (lo + (0.95 - lo) * t * t * (3 - 2 * t));
            acc[i] = v;
            bytes[i] = v * 255;
            if (v > 0.5) {
              if (!n[x]++) top[x] = y;
              bot[x] = y + 1;
            }
          }
        }
        const parts = this._people();
        this.box = this._follow(parts);
        this.group = this._group(parts);
        const light = this.measure && this.measureNo++ % MEASURE_EVERY === 0 ? this._measure(bytes, w, h) : null;
        out = { data: bytes, width: w, height: h, box: this.box, group: this.group, light };
        // Masks are owned by MediaPipe and released after this callback returns.
      });
      this.lastMs = performance.now() - t0;
      return out;
    }

    // ---- People ----
    // The mask's columns, split into people: where no column has any of the mask, and where
    // the mask's top dips between two heads (a neck and shoulders between them, not a raised
    // arm). Tiny pieces are noise and are left out.
    _people() {
      const { n } = this.cols;
      const parts = [];
      for (let x = 0; x < this.w;) {
        if (!n[x]) { x++; continue; }
        const a = x;
        while (x < this.w && n[x]) x++;
        this._split(a, x, parts);
      }
      return parts.filter((p) => p.coverage > 0.01);
    }

    // Columns [a, b) without gaps: cut at the column whose top is furthest below the highest
    // points on both sides, when that's at least DIP and leaves each side a fair share.
    _split(a, b, parts) {
      const { n, top, rmin } = this.cols;
      let m = this.h, total = 0;
      for (let x = b - 1; x >= a; x--) { m = Math.min(m, top[x]); rmin[x] = m; total += n[x]; }
      let cut = -1, depth = DIP * this.h, lmin = this.h, left = 0;
      for (let x = a + 1; x < b - 1; x++) {
        lmin = Math.min(lmin, top[x - 1]); left += n[x - 1];
        const d = top[x] - Math.max(lmin, rmin[x + 1]);
        if (d >= depth && left >= total * MIN_PART && total - left - n[x] >= total * MIN_PART) { depth = d; cut = x; }
      }
      if (cut < 0) { parts.push(this._part(a, b)); return; }
      this._split(a, cut, parts);
      this._split(cut, b, parts);
    }

    _part(a, b) {
      const { n, top, bot } = this.cols;
      const { w, h } = this;
      let mass = 0, sx = 0, t = h, btm = 0;
      for (let x = a; x < b; x++) {
        if (!n[x]) continue;
        mass += n[x]; sx += x * n[x];
        if (top[x] < t) t = top[x];
        if (bot[x] > btm) btm = bot[x];
      }
      return { cx: sx / mass / w, top: t / h, bottom: btm / h, left: a / w, right: b / w, coverage: mass / (w * h) };
    }

    // The person followed: whoever is nearest the last one, so framing and light don't swing
    // between two people. When nobody is near, the last box stands for LOST masks (a missed
    // mask or a turn of the head), then the largest person is followed.
    _follow(parts) {
      const last = this.box;
      let pick = null;
      if (last) {
        for (const p of parts) {
          const d = Math.abs(p.cx - last.cx);
          if (d < NEAR && (!pick || d < Math.abs(pick.cx - last.cx))) pick = p;
        }
        if (!pick && ++this.lost < LOST) return last;
      }
      if (!pick) for (const p of parts) if (!pick || p.coverage > pick.coverage) pick = p;
      this.lost = 0;
      return pick;
    }

    // ---- Light ----
    // Auto light's reading, from the small copy the model was given: the face's brightness
    // and the whole picture's average colour (for its colour cast) and brightness, in linear
    // light, and the share of it clipped to white (`clip`, for the camera's exposure). The face is the 70th percentile of the upper part of the person followed, which
    // lands on skin rather than hair, a beard or shadow. Null when there's no one to measure.
    _measure(mask, w, h) {
      const b = this.box;
      if (!b || !this.small || this.small.width !== w || this.small.height !== h) return null;
      // Read through a copy on a canvas kept in memory for reading: the small one stays on the
      // GPU, where the browser shrinks frames into it and the model reads it.
      if (!this.readCtx || this.readCtx.canvas.width !== w || this.readCtx.canvas.height !== h) {
        this.readCtx = new OffscreenCanvas(w, h).getContext('2d', { alpha: false, willReadFrequently: true });
      }
      this.readCtx.drawImage(this.small, 0, 0);
      const px = this.readCtx.getImageData(0, 0, w, h).data;
      let r = 0, g = 0, bl = 0, clipped = 0;
      for (let p = 0; p < px.length; p += 4) {
        r += LINEAR[px[p]]; g += LINEAR[px[p + 1]]; bl += LINEAR[px[p + 2]];
        if (px[p] >= 250 || px[p + 1] >= 250 || px[p + 2] >= 250) clipped++;
      }
      const x0 = Math.floor(b.left * w), x1 = Math.ceil(b.right * w);
      const y0 = Math.floor(b.top * h), y1 = Math.ceil((b.top + (b.bottom - b.top) * 0.45) * h);
      const hist = this.hist || (this.hist = new Uint32Array(256));
      hist.fill(0);
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0, i = y * w + x0; x < x1; x++, i++) {
          if (mask[i] < 128) continue;
          const p = i * 4;
          hist[(px[p] * 54 + px[p + 1] * 183 + px[p + 2] * 19) >> 8]++; // BT.709 luma, on the bytes
          n++;
        }
      }
      if (n < 50) return null;
      let v = 0;
      for (let seen = 0; v < 255 && (seen += hist[v]) < n * 0.7;) v++;
      const all = w * h;
      r /= all; g /= all; bl /= all;
      return { face: LINEAR[v], r, g, b: bl, all: 0.2126 * r + 0.7152 * g + 0.0722 * bl, clip: clipped / all };
    }

    // Everyone in the picture, for group framing: someone joins once seen in ENTER masks and
    // leaves after LEAVE masks without them, so a person half in view at the edge doesn't make
    // the framing breathe in and out. Returns the box around the group, or null.
    _group(parts) {
      const free = new Set(parts);
      for (const t of this.crowd) {
        let pick = null;
        for (const p of free) {
          const d = Math.abs(p.cx - t.box.cx);
          if (d < NEAR && (!pick || d < Math.abs(pick.cx - t.box.cx))) pick = p;
        }
        if (pick) { free.delete(pick); t.box = pick; t.seen++; t.missed = 0; } else t.missed++;
      }
      this.crowd = this.crowd.filter((t) => t.missed <= (t.seen >= ENTER ? LEAVE : 2));
      for (const p of free) this.crowd.push({ box: p, seen: 1, missed: 0 });
      const group = this.crowd.filter((t) => t.seen >= ENTER).map((t) => t.box);
      if (!group.length) return null;
      const left = Math.min(...group.map((b) => b.left)), right = Math.max(...group.map((b) => b.right));
      return {
        cx: (left + right) / 2, left, right, count: group.length,
        top: Math.min(...group.map((b) => b.top)), bottom: Math.max(...group.map((b) => b.bottom)),
      };
    }

    // Edge smoothing belongs to one video stream. The studio segments several timeline
    // clips with one model, so it swaps this state per clip (null starts fresh).
    getState() { return { acc: this.acc, bytes: this.bytes, w: this.w, h: this.h, box: this.box, lost: this.lost, crowd: this.crowd }; }
    setState(s) {
      this.acc = s ? s.acc : null;
      this.bytes = s ? s.bytes : null;
      this.w = s ? s.w : 0;
      this.h = s ? s.h : 0;
      this.box = s ? s.box : null;
      this.lost = s ? s.lost || 0 : 0;
      this.crowd = s ? s.crowd || [] : [];
      this.group = null;
    }

    close() {
      try { this.seg.close(); } catch (_) { /* already closed */ }
    }
  }

  root.Segmenter = Segmenter;
})();
