import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished, vi } from 'vitest';

// Stand-ins for the browser's breakout-box and canvas objects and for the parts of the
// vendored Auteura engine that need a GPU or MediaPipe (the renderer and the segmenter), so
// cameraEffects runs the real engine.js, defaults.js and luts.js against them in jsdom.

export interface TrackLike { kind: string; deviceId?: string; readyState: string; enabled: boolean; stop(): void }

export interface CameraFrame { timestamp: number; displayWidth: number; displayHeight: number; closed: boolean; close(): void }
/** A camera frame; `n` frames apart are 40 ms apart, slower than the engine's 30 fps cap. */
export const cameraFrame = (n: number): CameraFrame => ({
  timestamp: n * 40000, displayWidth: 640, displayHeight: 480, closed: false, close() { this.closed = true; },
});

export class FakeProcessor {
  static all: FakeProcessor[] = [];
  readonly track: TrackLike;
  cancelled = false;
  private queue: CameraFrame[] = [];
  private waiting: ((result: { value?: CameraFrame; done: boolean }) => void) | null = null;
  private reader = {
    read: () => new Promise<{ value?: CameraFrame; done: boolean }>(resolve => {
      const frame = this.queue.shift();
      if (frame) resolve({ value: frame, done: false });
      else if (this.cancelled) resolve({ done: true });
      else this.waiting = resolve;
    }),
    cancel: async () => {
      this.cancelled = true;
      this.waiting?.({ done: true });
      this.waiting = null;
    },
    releaseLock() {},
  };
  readonly readable = { getReader: () => this.reader };
  constructor({ track }: { track: TrackLike }) {
    this.track = track;
    FakeProcessor.all.push(this);
  }
  push(frame: CameraFrame) {
    const waiting = this.waiting;
    this.waiting = null;
    if (waiting) waiting({ value: frame, done: false });
    else this.queue.push(frame);
  }
}

export class FakeVideoFrame {
  readonly timestamp: number;
  closed = false;
  constructor(readonly source: unknown, init: { timestamp: number }) { this.timestamp = init.timestamp; }
  close() { this.closed = true; }
}

// `enabled` is an accessor on the prototype, as it is on the real MediaStreamTrack.
export class FakeGenerator {
  static all: FakeGenerator[] = [];
  readonly kind: string;
  readyState: 'live' | 'ended' = 'live';
  written: FakeVideoFrame[] = [];
  writerClosed = false;
  #enabled = true;
  get enabled() { return this.#enabled; }
  set enabled(on: boolean) { this.#enabled = on; }
  readonly writable = {
    getWriter: () => ({
      ready: Promise.resolve(),
      write: async (frame: FakeVideoFrame) => {
        if (this.readyState === 'ended') throw new DOMException('The track has been stopped.', 'InvalidStateError');
        this.written.push(frame);
      },
      close: async () => { this.writerClosed = true; },
      releaseLock() {},
    }),
  };
  constructor({ kind }: { kind: string }) {
    this.kind = kind;
    FakeGenerator.all.push(this);
  }
  stop() { this.readyState = 'ended'; }
}

export class FakeOffscreenCanvas {
  static webgl2 = true;
  constructor(public width: number, public height: number) {}
  getContext(kind: string) {
    return kind === 'webgl2' && FakeOffscreenCanvas.webgl2 ? { getExtension: () => null } : null;
  }
}

/** The renderer's surface as engine.js uses it; render() records each frame's parameters. */
export class FakeRenderer {
  static all: FakeRenderer[] = [];
  renders: Record<string, unknown>[] = [];
  masks = 0;
  hasMask = false;
  disposed = false;
  contextLost = false;
  readonly gl = { isContextLost: () => this.contextLost };
  constructor(readonly canvas: FakeOffscreenCanvas, public width: number, public height: number) {
    FakeRenderer.all.push(this);
  }
  resize(width: number, height: number) { this.width = width; this.height = height; }
  setMask() { this.masks++; this.hasMask = true; }
  clearMask() { this.hasMask = false; }
  setLut() {}
  render(_frame: unknown, params: Record<string, unknown>) {
    if (this.contextLost) return false;
    this.renders.push({ ...params, hadMask: this.hasMask });
    return true;
  }
  dispose() { this.disposed = true; }
}

// What each segment() call returns, in order; after the list runs out, a mask.
export class FakeSegmenter {
  static all: FakeSegmenter[] = [];
  static script: ('mask' | 'none' | 'throw')[] = [];
  delegate = 'CPU';
  measure = false;
  lastMs = 1;
  closed = false;
  static async create() {
    const segmenter = new FakeSegmenter();
    FakeSegmenter.all.push(segmenter);
    return segmenter;
  }
  segment() {
    const next = FakeSegmenter.script.shift() ?? 'mask';
    if (next === 'throw') throw new Error('segmentation failed');
    const box = { left: 0.3, right: 0.7, top: 0.1, cx: 0.5 };
    return next === 'mask' ? { data: new Uint8Array(4), width: 2, height: 2, box, group: box } : null;
  }
  close() { this.closed = true; }
}

type Global = Record<string, unknown> & { Obscura?: Record<string, unknown> };

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDORED = resolve(HERE, '../../public/vendor/obscura/');
/** Runs one vendored file as the page would: a classic script on this global. */
const runVendored = (path: string) => new Function(readFileSync(resolve(VENDORED, path), 'utf8'))();

/** Forgets the engine globals a load left behind, for a test that loads afresh. */
export function forgetObscura() {
  const g = globalThis as Global;
  delete g.Obscura;
  delete g.ObscuraMediaPipe;
  document.head.querySelectorAll('script').forEach(s => s.remove());
}

/**
 * Installs the fakes for one test. A <script> under /vendor/obscura/ "loads" the
 * way the real file would: the bundle, segmenter.js and renderer.js define their globals as
 * fakes, and defaults.js, luts.js and engine.js run for real. Each one added is recorded with
 * the Obscura.assetBase it found. A path in failOnce fires error the first time it is added,
 * as a dropped connection would.
 */
export function installEffectsFakes({ failOnce = [] as string[] } = {}) {
  FakeProcessor.all = [];
  FakeGenerator.all = [];
  FakeRenderer.all = [];
  FakeSegmenter.all = [];
  FakeSegmenter.script = [];
  FakeOffscreenCanvas.webgl2 = true;
  vi.stubGlobal('MediaStreamTrackProcessor', FakeProcessor);
  vi.stubGlobal('MediaStreamTrackGenerator', FakeGenerator);
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
  vi.stubGlobal('VideoFrame', FakeVideoFrame);
  const scripts: { src: string; assetBase: unknown }[] = [];
  const failing = new Set(failOnce);
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLScriptElement)) continue;
        const g = globalThis as Global;
        scripts.push({ src: node.src, assetBase: g.Obscura?.assetBase });
        const path = new URL(node.src).pathname;
        if (failing.delete(path)) { node.dispatchEvent(new Event('error')); continue; }
        const file = path.replace('/vendor/obscura/', '');
        if (file === 'vendor/mediapipe/obscura-mediapipe.js') g.ObscuraMediaPipe = {};
        else if (file === 'src/engine/segmenter.js') g.Obscura!.Segmenter = FakeSegmenter;
        else if (file === 'src/engine/renderer.js') g.Obscura!.Renderer = FakeRenderer;
        else if (['src/engine/defaults.js', 'src/engine/luts.js', 'src/engine/engine.js'].includes(file)) runVendored(file);
        else { node.dispatchEvent(new Event('error')); continue; }
        node.dispatchEvent(new Event('load'));
      }
    }
  });
  observer.observe(document.head, { childList: true });
  onTestFinished(() => observer.disconnect());
  return { scripts };
}
