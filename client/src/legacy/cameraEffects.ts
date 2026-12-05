// Camera effects on Getting ready and in the call: the Auteura 1.5.1 Engine (the owner's own
// MIT code, vendored byte for byte under /vendor/obscura/), loaded the first time an effect is
// turned on. The Engine opens its own camera in the extension; here it is handed a clone of
// the camera Cloche already holds, so device choice, unplug fallback and leave stay Cloche's.
// Its output is a MediaStreamTrackGenerator, so only processed frames ever leave: with blur on
// and no person mask yet (loading, failed, a rebuilt WebGL context), the renderer blurs the
// whole frame (failClosed), and a frame it could not draw is not sent at all.

export type Follow = 'off' | 'one' | 'group';

/** The seven effects (owner, 2026-11-21). Auto focus was dropped. */
export interface Effects {
  /** Background blur (`background.mode: 'blur'`). */
  blur: boolean;
  /** Auto low light: exposure and white balance from the face (`autoLight.on`). */
  lowLight: boolean;
  /** Reduce grain: still parts of the picture averaged over frames (`denoise.on`). */
  grain: boolean;
  /** Mirror: flipped in the sent video, so everyone sees it the same way (`frame.mirror`). */
  mirror: boolean;
  /** Portrait light (`light.on`). */
  light: boolean;
  /** Follow me or group follow (`frame.autoFrame` with `follow: 'one'` or `'group'`). */
  follow: Follow;
}

export const NO_EFFECTS: Readonly<Effects> = Object.freeze({
  blur: false, lowLight: false, grain: false, mirror: false, light: false, follow: 'off',
});

export const anyEffect = (e: Effects) => e.blur || e.lowLight || e.grain || e.mirror || e.light || e.follow !== 'off';

type Settings = Record<string, unknown>;
interface EngineInstance {
  settings: Settings;
  start(req?: { width?: number; height?: number; frameRate?: number }): Promise<MediaStreamTrack>;
  update(next: Settings): void;
  stop(reason?: string): void;
}
type EngineClass = new (o: Record<string, unknown>) => EngineInstance;
interface ObscuraRoot {
  assetBase?: string;
  Engine?: EngineClass;
  mergeSettings?: (stored: object) => Settings;
}
type Generator = MediaStreamTrack & { writable: WritableStream<VideoFrame> };
const g = globalThis as unknown as {
  MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => { readable: ReadableStream<VideoFrame> };
  MediaStreamTrackGenerator?: new (init: { kind: 'video' }) => Generator;
  Obscura?: ObscuraRoot;
  chrome?: { runtime?: { getURL?: unknown } };
};

const VENDOR = '/vendor/obscura/';
// defaults.js before engine.js: the engine reads clamp, cropTo and HW_KEYS from it as it loads.
const SCRIPTS = [
  'vendor/mediapipe/obscura-mediapipe.js',
  'src/engine/defaults.js',
  'src/engine/luts.js',
  'src/engine/segmenter.js',
  'src/engine/renderer.js',
  'src/engine/engine.js',
];

// G1: where chrome.runtime.getURL is a function, the bundle's network guard and
// segmenter.js take their base from the extension instead of /vendor/obscura/
// (obscura-mediapipe.js:19-20, segmenter.js:35-36), so the effects stay off.
function refusal() {
  if (typeof g.chrome?.runtime?.getURL !== 'function') return null;
  const reason = 'chrome.runtime.getURL is a function on this page';
  console.info(`[Latch] camera effects are off: ${reason}`);
  return reason;
}

/** Whether to offer the effects: the page can process video and draw with WebGL2. */
export function effectsSupported() {
  if (typeof g.MediaStreamTrackProcessor !== 'function' || typeof g.MediaStreamTrackGenerator !== 'function') return false;
  if (typeof OffscreenCanvas !== 'function') return false;
  const gl = new OffscreenCanvas(1, 1).getContext('webgl2');
  if (!gl) return false;
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return refusal() === null;
}

const addScript = (src: string) => new Promise<void>((resolve, reject) => {
  const script = document.createElement('script');
  script.src = src;
  script.onload = () => resolve();
  script.onerror = () => reject(new Error(`Couldn't load ${src}`));
  document.head.append(script);
});

export type CallEngineClass = new (o: Record<string, unknown>, camera: MediaStreamTrack) => EngineInstance & { camera: MediaStreamTrack };

/**
 * The Engine with its camera handling taken out: it reads the track it is given and never
 * opens, switches or lists cameras itself (its _openSource, _switchSource and device listing
 * are replaced). Cloche's own device code makes a new pipeline for a new camera. Its picture controls stay the camera's:
 * the constraints it would resend are the track's own, and it never refits the source.
 */
function callEngine(Engine: EngineClass): CallEngineClass {
  return class CallEngine extends (Engine as unknown as new (o: Record<string, unknown>) => EngineInstance & Record<string, unknown>) {
    camera: MediaStreamTrack;
    constructor(o: Record<string, unknown>, camera: MediaStreamTrack) {
      super(o);
      this.camera = camera;
    }
    async _openSource() {
      const track = this.camera;
      this.baseConstraints = track.getConstraints?.() ?? {};
      this.srcTrack = track;
      this.srcLabel = track.label;
      this.hwInitial = {};
      this.hwApplied = new Set();
      this.reader = new g.MediaStreamTrackProcessor!({ track, maxBufferSize: 2 }).readable.getReader();
    }
    async _switchSource() {}
    async _devicesChanged() {}
    async _publishCameras() {}
    _refitSource() {}
  } as unknown as CallEngineClass;
}

let loading: Promise<CallEngineClass> | null = null;
// The loaded defaults.js's merge, kept with the engine class it came with.
let merge: ((stored: object) => Settings) | null = null;

/** Loads the engine once, from this origin's /vendor/obscura/. */
export function loadEffects(): Promise<CallEngineClass> {
  const refused = refusal();
  if (refused) return Promise.reject(new Error(refused));
  loading ??= (async () => {
    const root = (g.Obscura ??= {});
    root.assetBase = new URL(VENDOR, location.origin).href;
    // A retry after a failed load adds them all again; each one returns at once if it ran before.
    for (const path of SCRIPTS) await addScript(root.assetBase + path);
    if (!root.Engine || !root.mergeSettings) throw new Error('The camera effects engine did not load.');
    merge = root.mergeSettings;
    return callEngine(root.Engine);
  })().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

/** The engine's settings for these effects, at the camera's own size (no crop, no zoom). Only
 * once loadEffects has resolved. */
export function settingsFor(effects: Effects, size: { width: number; height: number; frameRate: number }) {
  if (!merge) throw new Error('The camera effects engine is not loaded.');
  return merge({
    // Not one of the engine's aspects, so cropTo leaves the camera's own shape.
    output: { width: size.width, height: size.height, frameRate: size.frameRate, aspect: 'camera' },
    frame: { mirror: effects.mirror, autoFrame: effects.follow !== 'off', follow: effects.follow === 'group' ? 'group' : 'one' },
    background: { mode: effects.blur ? 'blur' : 'off' },
    light: { on: effects.light },
    autoLight: { on: effects.lowLight },
    denoise: { on: effects.grain },
  });
}

function sizeOf(camera: MediaStreamTrack) {
  const s = camera.getSettings?.() ?? {};
  return { width: s.width || 1280, height: s.height || 720, frameRate: Math.round(s.frameRate || 30) };
}

export interface Pipeline {
  /** The processed track. The call turns the camera off and on, and stops it at leave,
   * through the track it was handed (app.js setLocalTrack and leave), so the camera
   * behind this one follows it. */
  track: MediaStreamTrack;
  /** The camera it was handed. */
  input: MediaStreamTrack;
  /** The live camera the engine reads: a clone of the one it was handed, so the camera
   * stays open when the call swaps the processed track in and stops the one it replaced. */
  camera: MediaStreamTrack;
  /** Moves the running engine to these effects; no new track. */
  update(effects: Effects): void;
  /** Stops the engine and its clone, and leaves the camera it was handed to its owner. */
  detach(): void;
}

/** Runs the camera's frames through the engine into a new track until detached or stopped. */
export async function attachEffects(CallEngine: CallEngineClass, camera: MediaStreamTrack, effects: Effects): Promise<Pipeline> {
  const source = camera.clone();
  source.enabled = camera.enabled;
  const size = sizeOf(camera);
  const engine = new CallEngine({ settings: settingsFor(effects, size) }, source);
  let out: MediaStreamTrack;
  try {
    out = await engine.start(size);
  } catch (error) {
    engine.stop('start-failed');
    source.stop();
    throw error;
  }
  let stopped = false;
  // The engine's own stop ends the output through out.stop (engine.js close()); that call
  // must not reach the camera behind it.
  let inside = false;
  const stopOut = out.stop.bind(out);
  const detach = () => {
    if (stopped) return;
    stopped = true;
    inside = true;
    try {
      // Stops the reader, the clone, the output, the segmenter and the renderer.
      engine.stop('detached');
    } finally {
      inside = false;
    }
    stopOut();
  };

  let proto = Object.getPrototypeOf(out);
  while (!Object.getOwnPropertyDescriptor(proto, 'enabled')) proto = Object.getPrototypeOf(proto);
  const enabled = Object.getOwnPropertyDescriptor(proto, 'enabled')!;
  Object.defineProperty(out, 'enabled', {
    configurable: true,
    get: () => enabled.get!.call(out),
    set: (on: boolean) => {
      camera.enabled = on;
      source.enabled = on;
      enabled.set!.call(out, on);
    },
  });
  out.stop = () => {
    if (inside) { stopOut(); return; }
    detach();
    camera.stop();
  };

  return {
    track: out,
    input: camera,
    camera: source,
    update: next => { if (!stopped) engine.update(settingsFor(next, size)); },
    detach,
  };
}
