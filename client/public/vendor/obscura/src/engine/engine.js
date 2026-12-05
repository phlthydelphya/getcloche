/*
 * Obscura — capture/processing engine.
 *
 * Real camera ──MediaStreamTrackProcessor──▶ VideoFrame ──WebGL2──▶ OffscreenCanvas
 *   ──new VideoFrame()──▶ MediaStreamTrackGenerator ──▶ virtual track handed to the site
 *
 * The same class runs in two places:
 *   - a site's isolated content-script world (the virtual camera itself)
 *   - the extension's preview page (live preview while you tune settings)
 * Frames never leave the renderer process; nothing here touches the network.
 */
(() => {
  'use strict';
  const root = globalThis.Obscura;
  if (!root || root.Engine) return;
  const { clamp, HW_KEYS } = root;

  const named = (name, message) => Object.assign(new Error(message), { name });
  // The desktop camera the native host creates has the virtual camera's name.
  const isOwnCamera = (label) => !!label && label.startsWith(root.VIRTUAL.label);
  // Low-power mode: at most 360p and 15 fps, person detection on every other frame.
  const LOW = { height: 360, fps: 15, segEvery: 2 };

  function createOutput(width, height) {
    if (typeof MediaStreamTrackGenerator === 'function' && typeof OffscreenCanvas === 'function') {
      const gen = new MediaStreamTrackGenerator({ kind: 'video' });
      const writer = gen.writable.getWriter();
      const out = {
        kind: 'generator',
        canvas: new OffscreenCanvas(width, height),
        track: gen,
        canRebuild: true,
        // A write resolves once the frame is delivered, after the GPU has drawn it. Waiting
        // only for `ready` lets the next frame's work overlap that (15 ms a frame on a
        // laptop GPU); `ready` still holds the loop back if frames pile up.
        async push(ts) {
          if (out.error) throw out.error;
          const frame = new VideoFrame(out.canvas, { timestamp: ts });
          try { await writer.ready; } catch (err) { frame.close(); throw err; }
          writer.write(frame).catch((err) => { frame.close(); out.error = err; });
        },
        close() { writer.close().catch(() => {}); try { gen.stop(); } catch (_) { /* noop */ } },
      };
      return out;
    }
    // Fallback: canvas capture (frames are pulled explicitly with requestFrame()).
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const stream = canvas.captureStream(0);
    const track = stream.getVideoTracks()[0];
    return {
      kind: 'canvas-capture', canvas, track, canRebuild: false,
      // Firefox has requestFrame() on the stream rather than the track.
      async push() { if (track.requestFrame) track.requestFrame(); else stream.requestFrame(); },
      close() { track.stop(); },
    };
  }

  // Camera frames as a reader of VideoFrames. Without MediaStreamTrackProcessor (Firefox), the
  // camera plays in a muted <video> and each read copies its picture once a new frame has been
  // shown (requestVideoFrameCallback), or after a short wait if that never fires.
  function createReader(track) {
    if (typeof MediaStreamTrackProcessor === 'function') {
      return new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([track]);
    let ended = false;
    let wake = null;
    const end = () => { ended = true; video.srcObject = null; if (wake) wake(); };
    track.addEventListener('ended', end);
    const playing = video.play().catch(() => {});
    const shown = () => new Promise((resolve) => {
      let id = 0, timer = 0;
      const done = () => { wake = null; clearTimeout(timer); if (id) video.cancelVideoFrameCallback(id); resolve(); };
      wake = done;
      if (video.requestVideoFrameCallback) id = video.requestVideoFrameCallback(done);
      timer = setTimeout(done, id ? 200 : 33);
    });
    return {
      async read() {
        await playing;
        while (!ended) {
          await shown();
          if (ended) break;
          if (video.readyState < 2 || !video.videoWidth) continue;
          return { done: false, value: new VideoFrame(video, { timestamp: Math.round(performance.now() * 1000) }) };
        }
        return { done: true };
      },
      async cancel() { end(); },
    };
  }

  class Engine {
    /**
     * @param {object} o
     * @param {object} o.settings            merged settings (Obscura.mergeSettings)
     * @param {Array}  [o.library]           stored custom LUTs
     * @param {Function} [o.loadSegmenterCode] async; makes Obscura.Segmenter available
     * @param {Function} [o.onHardware]      ({label, caps, current, initial, limits, requestPTZ})
     * @param {Function} [o.onCameras]       ([{label}])
     * @param {Function} [o.onStatus]        ({segmentation?, delegate?, hardware?, source?, message?})
     * @param {Function} [o.onEnded]         (reason)
     */
    constructor(o) {
      this.settings = o.settings;
      this.library = o.library || [];
      this.hooks = o;
      this.bypass = false;
      this.running = false;
      this.stopped = false;
      this.frameNo = 0;
      this.dueTs = -Infinity;
      this.lastFrameTs = -Infinity;
      this.gapAvg = 0;
      this.af = null;
      this.lc = null;
      this.al = null; // Auto light: offsets now, and the reading they ease towards
      this.alTarget = null;
      this.camEv = null; // Auto light's exposure compensation on the camera, when it has one
      this.camAt = 0;
      this.box = null;
      this.group = null;
      this.segmenter = null;
      this.segLoading = null;
      this.segState = 'off';
      this.switching = null;
      this.stats = { fps: 0, ms: 0, segMs: 0, sourceWidth: 0, sourceHeight: 0 };
      this._lastStatTs = 0;
      this.low = false;
      this.ease = 0;
      this.dnOff = false; // grain reduction dropped for load
      this.loadFrom = 0;
      this.slowSince = 0;
    }

    get outputTrack() { return this.out ? this.out.track : null; }

    describe() {
      const { w, h } = this._size();
      return { width: w, height: h, frameRate: this._rate(), source: this.srcLabel || '' };
    }

    _dims(req = {}) {
      const o = this.settings.output;
      const even = (n) => Math.max(2, Math.round(n / 2) * 2);
      const [w, h] = root.cropTo(o.width, o.height, o.aspect);
      return {
        width: even(clamp(req.width || w, 160, 3840)),
        height: even(clamp(req.height || h, 90, 2160)),
        frameRate: clamp(req.frameRate || o.frameRate, 1, 60),
      };
    }

    async start(req = {}) {
      if (typeof MediaStreamTrackProcessor !== 'function' && typeof VideoFrame !== 'function') {
        throw named('NotSupportedError', 'This browser can’t read camera frames; Auteura needs Chrome 116 or Firefox 140 or newer.');
      }
      const d = this._dims(req);
      this.outW = d.width; this.outH = d.height; this.fps = d.frameRate;
      this.low = this.settings.power.mode === 'on';
      this.ease = 0;
      this.dnOff = false;
      this.loadFrom = this.frameNo + 30;
      await this._openSource();
      const { w, h } = this._size();
      this.out = createOutput(w, h);
      this.renderer = new root.Renderer(this.out.canvas, w, h);
      this._status({ lowPower: this.low });
      this._applyLut();
      this.running = true;
      this._onDevices = () => { clearTimeout(this._devTimer); this._devTimer = setTimeout(() => this._devicesChanged(), 500); };
      navigator.mediaDevices.addEventListener('devicechange', this._onDevices);
      this._pump();
      this._syncSegmenter();
      return this.out.track;
    }

    // ---- Source camera --------------------------------------------------------
    async _openSource() {
      const s = this.settings;
      const base = this._sourceConstraints();
      const byLabel = async (label) => {
        if (!label) return null;
        const devs = await navigator.mediaDevices.enumerateDevices();
        const m = devs.find((dv) => dv.kind === 'videoinput' && dv.label === label);
        return m && m.deviceId ? m.deviceId : null;
      };
      const open = async (deviceId) => {
        const video = { ...base };
        if (deviceId) video.deviceId = { exact: deviceId };
        if (s.hardware.requestPTZ) Object.assign(video, { pan: true, tilt: true, zoom: true });
        return navigator.mediaDevices.getUserMedia({ video, audio: false });
      };

      let stream = await open(await byLabel(s.source.label));
      let track = stream.getVideoTracks()[0];
      // Labels are hidden until camera permission exists; retry once now that it does.
      if (s.source.label && track.label !== s.source.label) {
        const id = await byLabel(s.source.label);
        if (id) { track.stop(); stream = await open(id); track = stream.getVideoTracks()[0]; }
      }
      // Never take our own desktop camera (obscura/native) as the source: it shows this
      // engine's output, so the picture would feed back into itself.
      if (isOwnCamera(track.label)) {
        track.stop();
        const devs = await navigator.mediaDevices.enumerateDevices();
        const real = devs.find((dv) => dv.kind === 'videoinput' && dv.deviceId && !isOwnCamera(dv.label));
        if (!real) throw named('NotFoundError', 'No camera was found besides Auteura’s own.');
        stream = await open(real.deviceId);
        track = stream.getVideoTracks()[0];
      }

      this.baseConstraints = base;
      this.srcTrack = track;
      this.srcLabel = track.label;
      track.addEventListener('ended', () => {
        if (this.srcTrack === track && this.running && !this.switching) {
          this._status({ source: 'ended', message: 'The camera stopped or was unplugged.' });
          this._onDevices?.();
        }
      });
      // Remember the camera's own settings before we touch them, so clearing a hardware
      // value in the panel can put the camera back the way it was.
      const got = track.getSettings ? track.getSettings() : {};
      this.hwInitial = Object.fromEntries(HW_KEYS.filter((k) => k in got).map((k) => [k, got[k]]));
      this.hwApplied = new Set();
      this.reader = createReader(track);
      this._publishCameras();
      await this._applyHardware();
    }

    // A square or upright output is cropped from a landscape picture: asked for its own shape,
    // the camera would pick a small 4:3 mode and the crop would be scaled up.
    _sourceConstraints() {
      return {
        width: { ideal: Math.max(this.outW, 640, Math.round(this.outH * 4 / 3)) },
        height: { ideal: Math.max(this.outH, 360) },
        frameRate: { ideal: Math.max(30, this.fps) },
      };
    }

    // The camera was opened at the output size and rate of the time; ask it again when they
    // change (say, raised to the most a newly connected camera gives), or the bigger output
    // would only be the old picture scaled up.
    _refitSource() {
      if (this.switching) { this.switching.then(() => this._refitSource()); return; }
      const base = this._sourceConstraints();
      if (!this.running || !this.srcTrack || JSON.stringify(base) === JSON.stringify(this.baseConstraints)) return;
      this.baseConstraints = base;
      this._applyHardware(true);
    }

    async _switchSource() {
      if (this.switching) return this.switching;
      this.switching = (async () => {
        const oldTrack = this.srcTrack;
        const oldReader = this.reader;
        try { await oldReader.cancel(); } catch (_) { /* noop */ }
        oldTrack.stop();
        try {
          await this._openSource();
        } catch (err) {
          this._status({ source: 'error', message: err.message });
          this.stop('source-error');
        }
      })().finally(() => { this.switching = null; });
      return this.switching;
    }

    // A camera plugged in or out while running: refresh the list, move to the chosen camera
    // once it's there, and replace one that was unplugged with whatever camera is left.
    async _devicesChanged() {
      if (!this.running || this.switching) return;
      this._publishCameras();
      let devs;
      try { devs = await navigator.mediaDevices.enumerateDevices(); } catch (_) { return; }
      const cams = devs.filter((d) => d.kind === 'videoinput' && d.deviceId && !isOwnCamera(d.label));
      const want = this.settings.source.label;
      const t = this.srcTrack;
      const dead = !t || t.readyState === 'ended';
      const wanted = !!want && cams.some((d) => d.label === want) && (dead || t.label !== want);
      if (this.running && !this.switching && (wanted || (dead && cams.length))) this._switchSource();
    }

    async _publishCameras() {
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        const cams = devs.filter((d) => d.kind === 'videoinput' && d.label && !isOwnCamera(d.label)).map((d) => ({ label: d.label }));
        if (cams.length) this.hooks.onCameras?.(cams);
      } catch (_) { /* noop */ }
    }

    // ---- Hardware controls (ImageCapture / PTZ constraints) ------------------
    _publishHardware() {
      const t = this.srcTrack;
      if (!t) return;
      const caps = t.getCapabilities ? t.getCapabilities() : {};
      const cur = t.getSettings ? t.getSettings() : {};
      const pick = (o) => Object.fromEntries(HW_KEYS.filter((k) => k in o).map((k) => [k, o[k]]));
      const max = (k) => (caps[k] && caps[k].max > 0 ? caps[k].max : 0);
      const limits = { width: max('width'), height: max('height'), frameRate: max('frameRate') };
      this.hooks.onHardware?.({ label: t.label, caps: pick(caps), current: pick(cur), initial: this.hwInitial || {}, limits, requestPTZ: this.settings.hardware.requestPTZ });
    }

    async _applyHardware(resize = false) {
      const t = this.srcTrack;
      if (!t || !t.getCapabilities) return;
      const caps = t.getCapabilities();
      const values = this.settings.hardware.values || {};
      const c = {};
      for (const [k, v] of Object.entries(values)) {
        if (!HW_KEYS.includes(k) || !(k in caps)) continue;
        const cap = caps[k];
        if (Array.isArray(cap)) { if (cap.includes(v)) c[k] = v; }
        else if (cap && typeof cap === 'object' && typeof cap.min === 'number') {
          const n = Number(v);
          if (Number.isFinite(n)) c[k] = clamp(n, cap.min, cap.max);
        }
      }
      if (this._ownExposure()) this.camEv = null;
      if (this.camEv != null && caps.exposureCompensation) c.exposureCompensation = this.camEv;
      // Manual values only take effect with their mode set to manual.
      const implied = { exposureTime: 'exposureMode', iso: 'exposureMode', colorTemperature: 'whiteBalanceMode', focusDistance: 'focusMode' };
      for (const [k, mode] of Object.entries(implied)) {
        if (k in c && !(mode in c) && Array.isArray(caps[mode]) && caps[mode].includes('manual')) c[mode] = 'manual';
      }
      // Controls cleared since the last apply go back to the camera's initial state.
      const initial = this.hwInitial || {};
      const applied = new Set(Object.keys(c));
      for (const k of this.hwApplied || []) {
        if (!(k in c) && k in initial) c[k] = initial[k];
      }
      this.hwApplied = applied;
      if (Object.keys(c).length || resize) {
        try {
          // applyConstraints replaces the whole set, so resend the base resolution too.
          await t.applyConstraints({ ...this.baseConstraints, advanced: [c] });
          this._status({ hardware: 'ok' });
        } catch (err) {
          this._status({ hardware: 'error', message: err.message });
        }
      }
      this._publishHardware();
    }

    // ---- Segmentation ---------------------------------------------------------
    _needsSeg() {
      const s = this.settings;
      return s.background.mode === 'blur' || s.frame.autoFrame || s.light.on || s.beauty.smooth > 0 || s.autoLight.on;
    }

    _setSeg(state, extra = {}) {
      this.segState = state;
      this._status({ segmentation: state, ...extra });
    }

    _syncSegmenter() {
      if (!this.running || !this._needsSeg()) return;
      if (this.segmenter || this.segLoading || this.segState === 'unavailable') return;
      this.segLoading = (async () => {
        this._setSeg('loading');
        try {
          if (!root.Segmenter) await this.hooks.loadSegmenterCode?.();
          if (!root.Segmenter) throw new Error('Segmentation code failed to load.');
          // Not the GPU: its delegate compiles its shaders during the first frame, holding
          // this thread (the page's) for seconds, 5 s on a laptop GPU. At the model's 256×144
          // the CPU starts at once and is about as fast.
          const seg = await root.Segmenter.create(['CPU']);
          if (!this.running) { seg.close(); return; }
          this.segmenter = seg;
          this.loadFrom = this.frameNo + 30; // the first masks are slow
          this._setSeg('ready', { delegate: seg.delegate });
        } catch (err) {
          console.warn('[Obscura] segmentation unavailable:', err);
          this._setSeg('unavailable', { message: String(err && err.message || err) });
        } finally {
          this.segLoading = null;
        }
      })();
    }

    // ---- Settings -------------------------------------------------------------
    update(next) {
      const prev = this.settings;
      this.settings = next;
      if (!this.running) return;
      if (prev.look.lutId !== next.look.lutId) this._applyLut();
      const camOff = this.camEv != null && !next.autoLight.on;
      if (camOff) this.camEv = null;
      if (camOff || JSON.stringify(prev.hardware.values) !== JSON.stringify(next.hardware.values)) this._applyHardware();
      if (prev.source.label !== next.source.label || prev.hardware.requestPTZ !== next.hardware.requestPTZ) this._switchSource();
      const po = prev.output, no = next.output;
      if (po.width !== no.width || po.height !== no.height || po.frameRate !== no.frameRate || po.aspect !== no.aspect) this.setOutput({});
      if (prev.power.mode !== next.power.mode) { this.ease = 0; this._setLow(next.power.mode === 'on'); }
      this._syncSegmenter();
    }

    setLibrary(library) {
      const id = this.settings.look.lutId;
      if (id && !id.startsWith('builtin:')) root.Luts.forget(id);
      this.library = library || [];
      if (this.running) this._applyLut();
    }

    _applyLut() {
      if (!this.renderer) return;
      try {
        this.renderer.setLut(root.Luts.resolve(this.settings.look.lutId, this.library));
      } catch (err) {
        console.warn('[Obscura] LUT failed to load:', err);
        this.renderer.setLut(null);
      }
    }

    setOutput(req) {
      const d = this._dims(req);
      if (d.width !== this.outW || d.height !== this.outH) {
        this.outW = d.width; this.outH = d.height;
        const { w, h } = this._size();
        this.renderer.resize(w, h);
      }
      this.fps = d.frameRate;
      this._refitSource();
      return this.describe();
    }

    // ---- Frame loop -----------------------------------------------------------
    async _pump() {
      while (this.running) {
        const reader = this.reader;
        let r;
        try { r = await reader.read(); } catch (_) { r = { done: true }; }
        if (!this.running) { if (r.value) r.value.close(); break; }
        if (r.done) {
          if (this.switching) { await this.switching; continue; }
          if (reader !== this.reader) continue;
          this.stop('source-ended');
          break;
        }
        const frame = r.value;
        try {
          await this._process(frame);
        } catch (err) {
          if (err && err.name === 'InvalidStateError') { frame.close(); this.stop('output-closed'); break; }
          console.warn('[Obscura] frame dropped:', err);
        } finally {
          frame.close();
        }
      }
    }

    async _process(frame) {
      const ts = frame.timestamp;
      // Frame-rate cap, for a camera faster than the output (60 fps into 30 or 24). Frames are
      // sent on a schedule, each one due an interval after the last, and a frame within half
      // the camera's average interval of its due time counts as on time. USB cameras deliver
      // in bursts (20 ms, 44 ms, …); timed frame to frame, a 30 fps camera lost nearly every
      // other frame. Late frames move the schedule on, so a stall isn't followed by a burst.
      const iv = 1e6 / this._rate();
      const gap = ts - this.lastFrameTs;
      this.lastFrameTs = ts;
      if (gap < 0) this.dueTs = -Infinity; // a new camera's clock
      if (gap > 0 && gap < 1e6) this.gapAvg = this.gapAvg ? this.gapAvg * 0.9 + Math.min(gap, iv * 2) * 0.1 : gap;
      if (ts < this.dueTs - this.gapAvg / 2) return;
      this.dueTs = Math.max(this.dueTs, ts - iv / 2) + iv;

      if (this.renderer.gl.isContextLost()) {
        if (!this.out.canRebuild) return;
        const { w, h } = this._size();
        this.out.canvas = new OffscreenCanvas(w, h);
        this.renderer = new root.Renderer(this.out.canvas, w, h);
        this._applyLut();
      }

      const t0 = performance.now();
      const s = this.settings;
      if (!this._needsSeg()) this.renderer.clearMask(); // no stale mask when blur comes back on
      if (this.segmenter && this._needsSeg() && !this.bypass) {
        const every = this.low ? LOW.segEvery : (this.fps > 30 ? 2 : 1) * (this.ease ? 2 : 1);
        if (this.frameNo % every === 0) {
          try {
            this.segmenter.measure = s.autoLight.on;
            const m = this.segmenter.segment(frame, ts / 1000);
            if (m) { this.renderer.setMask(m.data, m.width, m.height); this.box = m.box; this.group = m.group; }
            if (m && m.light) { this._readLight(m.light); this._meterCamera(m.light); }
          } catch (err) {
            console.warn('[Obscura] segmentation error:', err);
            try { this.segmenter.close(); } catch (_) { /* already broken */ }
            this.segmenter = null;
            this.renderer.clearMask();
            this._setSeg('unavailable', { message: String(err && err.message || err) });
          }
        }
      }

      const sw = frame.displayWidth, sh = frame.displayHeight;
      const segOn = !!this.segmenter && this._needsSeg();
      const drawn = this.renderer.render(frame, {
        view: this._view(sw, sh),
        mirror: s.frame.mirror,
        bypass: this.bypass,
        // Not gated on the segmenter: without a mask the renderer blurs the whole frame.
        bgOn: s.background.mode === 'blur',
        failClosed: true,
        blur: s.background.strength,
        edge: s.background.edge,
        color: this._autoLight(),
        lutMix: s.look.intensity,
        finish: s.finish,
        seed: (this.frameNo * 7.13) % 997,
        maskOn: segOn,
        smooth: s.beauty.smooth,
        denoise: s.denoise.on && !this.low && !this.dnOff,
        light: segOn ? this._light(sw / sh) || this._lift(sw / sh) : null,
        srcAspect: sw / sh,
      });
      this.frameNo++;
      if (!drawn) return; // context lost mid-frame: send nothing rather than a stale canvas
      await this.out.push(ts);

      const ms = performance.now() - t0;
      const st = this.stats;
      st.ms = st.ms ? st.ms * 0.9 + ms * 0.1 : ms;
      st.segMs = this.segmenter ? this.segmenter.lastMs : 0;
      st.sourceWidth = sw; st.sourceHeight = sh;
      if (this._lastStatTs) {
        const inst = 1e6 / Math.max(1, ts - this._lastStatTs);
        st.fps = st.fps ? st.fps * 0.9 + inst * 0.1 : inst;
      }
      this._lastStatTs = ts;
      this._checkLoad(ts);
    }

    // ---- Low-power mode -------------------------------------------------------
    // What is actually rendered: the requested size and rate, capped while low.
    _size() {
      if (!this.low || this.outH <= LOW.height) return { w: this.outW, h: this.outH };
      const w = Math.max(2, Math.round(this.outW * LOW.height / this.outH / 2) * 2);
      return { w, h: LOW.height };
    }

    _rate() {
      if (this.low) return Math.min(this.fps, LOW.fps);
      return this.ease > 1 ? Math.min(this.fps, this.fps > 30 ? 30 : LOW.fps) : this.fps;
    }

    _setLow(on) {
      this.slowSince = 0;
      if (on === this.low) return;
      this.low = on;
      if (!this.running) return;
      const { w, h } = this._size();
      this.renderer.resize(w, h);
      this._status({ lowPower: on });
    }

    // 'auto' steps down once a frame's work has taken most of its time for 2 s (not counting
    // start-up): first grain reduction off (a pass over the whole frame at the camera's size),
    // then person detection on every other frame, then half the frame rate, then low-power
    // mode, which also leaves grain reduction off. It stays down until the camera closes: stepping back up would
    // flap under load.
    _checkLoad(ts) {
      if (this.settings.power.mode !== 'auto' || this.low || this.frameNo < this.loadFrom) return;
      if (this.stats.ms < (1000 / this._rate()) * 0.75) { this.slowSince = 0; return; }
      if (!this.slowSince) { this.slowSince = ts; return; }
      if (ts - this.slowSince < 2e6) return;
      this.slowSince = 0;
      this.loadFrom = this.frameNo + 30;
      if (this.settings.denoise.on && !this.dnOff) this.dnOff = true;
      else if (this.ease === 0 && this.segmenter) this.ease = 1;
      else if (this.ease < 2) this.ease = 2;
      else this._setLow(true);
    }

    // Visible source rectangle for the current framing, in source UV.
    _view(sw, sh) {
      const f = this.settings.frame;
      const As = sw / sh, Ao = this.outW / this.outH;
      let bw = 1, bh = 1;
      if (As > Ao) bw = Ao / As; else bh = As / Ao; // cover-crop to the output aspect
      const auto = f.autoFrame && this.box && this.segmenter;
      const group = auto && f.follow === 'group' ? this.group : null;
      let z = clamp(f.zoom, 1, 4);
      if (auto) {
        // Following the group zooms out to fit everyone with a margin, never in past the
        // chosen zoom, and eased slowly so people moving about don't make the picture breathe.
        const fit = group ? clamp(bw / ((group.right - group.left) * 1.3), 1, z) : z;
        if (!this.af) this.af = { z: fit };
        if (!group) this.af.z = fit; // following one person: the zoom slider acts at once
        else if (Math.abs(fit - this.af.z) > 0.01) this.af.z += (fit - this.af.z) * 0.03;
        z = this.af.z;
      }
      const w = bw / z, h = bh / z;
      const panX = f.mirror ? -f.panX : f.panX;
      let cx = 0.5 + panX * (1 - w) / 2;
      let cy = 0.5 + f.panY * (1 - h) / 2;

      if (auto) {
        if (this.af.x == null) { this.af.x = cx; this.af.y = cy; }
        const b = group || this.box;
        const tx = b.cx;
        const ty = b.top + h * 0.38; // keep the top of the (highest) head near the upper eighth
        const k = 0.06;
        if (Math.abs(tx - this.af.x) > 0.008) this.af.x += (tx - this.af.x) * k;
        if (Math.abs(ty - this.af.y) > 0.008) this.af.y += (ty - this.af.y) * k;
        this.af.x = clamp(this.af.x, w / 2, 1 - w / 2);
        this.af.y = clamp(this.af.y, h / 2, 1 - h / 2);
        cx = this.af.x; cy = this.af.y;
      } else {
        this.af = null;
      }
      cx = clamp(cx, w / 2, 1 - w / 2);
      cy = clamp(cy, h / 2, 1 - h / 2);
      return [w, h, cx - w / 2, cy - h / 2];
    }

    // ---- Auto light ----
    // Exposure and white balance set from the camera's own picture, before any correction, so
    // there's no feedback. The face (in linear light) is brought towards 0.25, at most half a
    // stop darker or one and a half brighter: by exposure while the whole picture stays under
    // 0.4 on average, and the rest by a broad light on the person (the portrait light's
    // shader, through the mask), so a face against a bright window comes up without the
    // window burning out. The picture's average colour goes half way to
    // grey (the renderer's white balance: R × 1 + .44T + .08I, G × 1 − .36I, B × 1 − .44T + .08I).
    _readLight(L) {
      const want = clamp(Math.log2(0.25 / Math.max(L.face, 1e-4)), -0.5, 1.5);
      const ev = Math.min(want, Math.max(0, Math.log2(0.4 / Math.max(L.all, 1e-4))));
      const lift = Math.max(0, want - ev); // stops, on the person only
      let temp = 0, tint = 0;
      if (L.r > 1e-4 && L.g > 1e-4 && L.b > 1e-4) {
        const a = L.g / L.r, b = L.g / L.b;
        const I = (a + b - 2) / (0.16 + 0.36 * (a + b));
        const T = (a - b) * (1 - 0.36 * I) / 0.88;
        temp = clamp(T * 0.5, -0.3, 0.3);
        tint = clamp(I * 0.5, -0.3, 0.3);
      }
      this.alTarget = { ev, lift, temp, tint };
    }

    // The colour settings with Auto light's offsets on top, eased frame by frame (about a
    // second) so the picture doesn't flicker as people move or the camera adjusts itself.
    _autoLight() {
      const c = this.settings.color;
      if (!this.settings.autoLight.on || !this.segmenter) { this.al = this.alTarget = null; return c; }
      if (!this.alTarget) return c; // no reading yet
      if (!this.al) this.al = { ev: 0, lift: 0, temp: 0, tint: 0 };
      for (const k of Object.keys(this.al)) this.al[k] += (this.alTarget[k] - this.al[k]) * 0.04;
      return {
        ...c,
        exposure: c.exposure + this.al.ev,
        temperature: clamp(c.temperature + this.al.temp, -1, 1),
        tint: clamp(c.tint + this.al.tint, -1, 1),
      };
    }

    // Auto light's lift on the person, while the portrait light is off: the same shader, wide
    // (three face radii) and centred on the face, at the strength that gives `lift` stops
    // there (the shader multiplies by 1 + 1.1 × intensity at the centre).
    _lift(aspect) {
      const b = this.box;
      if (!this.al || this.al.lift < 0.02 || !b) return null;
      const r = clamp((b.right - b.left) * 0.2 * aspect, 0.07, 0.3);
      return { x: b.cx, y: b.top + r * 0.9, r: r * 3, intensity: (2 ** this.al.lift - 1) / 1.1 };
    }

    // A clipped wall is lost for good, so where the camera offers exposure compensation in
    // stops (ChromeOS's cameras do: a range around 0 of a few stops; Chrome on Windows offers
    // the camera's raw gain under that name, 0 up, and webcams on Linux nothing), Auto light
    // turns it down a third of a stop (or the camera's step) at a time while over 4% of the
    // picture is clipped to white, and back up once under 1% with the face dim, a second apart
    // so the camera's own exposure settles in between. Never above the camera's own choice
    // (0), down to −2: the face is brought back up by the shader, on the person only
    // (`_lift`). Not while exposure is set by hand.
    _meterCamera(L) {
      const t = this.srcTrack;
      const ec = t && t.getCapabilities ? t.getCapabilities().exposureCompensation : null;
      if (!ec || typeof ec.min !== 'number' || !(ec.min < 0 && ec.min >= -6 && ec.max > 0 && ec.max <= 6) || this._ownExposure()) return;
      const now = performance.now();
      if (now - this.camAt < 1000) return;
      const was = this.camEv || 0;
      const d = Math.max(ec.step > 0 ? ec.step : 0, 1 / 3);
      let ev = was;
      if (L.clip > 0.04 && L.face > 0.05) ev -= d;
      else if (L.clip < 0.01 && L.face < 0.12) ev += d;
      if (ec.step > 0) ev = Math.round(ev / ec.step) * ec.step;
      ev = clamp(ev, Math.max(ec.min, -2), Math.min(ec.max, 0));
      if (Math.abs(ev - was) < 1e-6) return;
      this.camEv = ev;
      this.camAt = now;
      this._applyHardware();
    }

    // Exposure set by hand in Camera hardware (Reset's automatic exposure at 0 isn't).
    _ownExposure() {
      const v = this.settings.hardware.values || {};
      return v.exposureMode === 'manual' || 'exposureTime' in v || 'iso' in v || (v.exposureCompensation || 0) !== 0;
    }

    // Portrait light: a point just above the middle of the face, estimated from the person
    // mask's box (head top, centre of mass, shoulder width), moved sideways by the position
    // setting and eased so mask jitter doesn't make the light swim.
    _light(aspect) {
      const L = this.settings.light;
      if (!L.on || L.intensity <= 0 || !this.box) { this.lc = null; return null; }
      const b = this.box;
      const r = clamp((b.right - b.left) * 0.2 * aspect, 0.07, 0.3); // face radius, in source heights
      const side = this.settings.frame.mirror ? -1 : 1;
      const t = { x: b.cx + L.position * side * r * 2 / aspect, y: b.top + r * 0.9, r: r * 1.7 };
      if (!this.lc) this.lc = t;
      else for (const k of ['x', 'y', 'r']) this.lc[k] += (t[k] - this.lc[k]) * 0.15;
      return { ...this.lc, intensity: L.intensity };
    }

    _status(s) { this.hooks.onStatus?.(s); }

    stop(reason = 'stopped') {
      if (this.stopped) return;
      this.stopped = true;
      this.running = false;
      clearTimeout(this._devTimer);
      if (this._onDevices) navigator.mediaDevices.removeEventListener('devicechange', this._onDevices);
      try { this.reader && this.reader.cancel(); } catch (_) { /* noop */ }
      try { this.srcTrack && this.srcTrack.stop(); } catch (_) { /* noop */ }
      try { this.out && this.out.close(); } catch (_) { /* noop */ }
      try { this.segmenter && this.segmenter.close(); } catch (_) { /* noop */ }
      try { this.renderer && this.renderer.dispose(); } catch (_) { /* noop */ }
      this.segmenter = null;
      this.hooks.onEnded?.(reason);
    }
  }

  root.Engine = Engine;
})();
