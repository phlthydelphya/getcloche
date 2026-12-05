import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cameraFrame, FakeGenerator, FakeOffscreenCanvas, FakeProcessor, FakeRenderer, FakeSegmenter, FakeVideoFrame,
  forgetObscura, installEffectsFakes,
} from './cameraEffects.fakes';
import type { Effects } from './cameraEffects';

// Each test gets the module afresh, so the engine it loads is its own.
async function fresh() {
  vi.resetModules();
  return import('./cameraEffects');
}
// A camera track: clone() gives a second track on the same camera, ended on its own.
class Camera {
  static clones: Camera[] = [];
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  readonly kind = 'video';
  readonly label = 'Front camera';
  constructor(readonly from: Camera | null = null) {}
  stop() { this.readyState = 'ended'; }
  clone() { const c = new Camera(this); Camera.clones.push(c); return c; }
  getSettings() { return { width: 640, height: 480, frameRate: 30 }; }
  getConstraints() { return { width: { ideal: 640 } }; }
  getCapabilities() { return {}; }
  applyConstraints = vi.fn(async () => {});
  addEventListener() {}
}
const asTrack = (camera: Camera) => camera as unknown as MediaStreamTrack;
const VENDOR = `${location.origin}/vendor/obscura/`;
const SCRIPTS = [
  'vendor/mediapipe/obscura-mediapipe.js',
  'src/engine/defaults.js',
  'src/engine/luts.js',
  'src/engine/segmenter.js',
  'src/engine/renderer.js',
  'src/engine/engine.js',
].map(path => VENDOR + path);
const NONE: Effects = { blur: false, lowLight: false, grain: false, mirror: false, light: false, follow: 'off' };
const getUserMedia = vi.fn();
const enumerateDevices = vi.fn(async () => []);

beforeEach(() => {
  forgetObscura();
  Camera.clones = [];
  getUserMedia.mockClear();
  enumerateDevices.mockClear();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia, enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function attached(effects: Partial<Effects> = {}) {
  installEffectsFakes();
  const fx = await fresh();
  const camera = new Camera();
  const pipe = await fx.attachEffects(await fx.loadEffects(), asTrack(camera), { ...NONE, ...effects });
  const processor = FakeProcessor.all.at(-1)!;
  const generator = FakeGenerator.all.at(-1)!;
  return { fx, camera, pipe, processor, generator };
}

it('offers the effects only with MediaStreamTrackProcessor, MediaStreamTrackGenerator and WebGL2', async () => {
  installEffectsFakes();
  const { effectsSupported } = await fresh();
  expect(effectsSupported()).toBe(true);
  FakeOffscreenCanvas.webgl2 = false;
  expect(effectsSupported()).toBe(false);
  FakeOffscreenCanvas.webgl2 = true;
  vi.stubGlobal('MediaStreamTrackGenerator', undefined);
  expect(effectsSupported()).toBe(false);
  vi.stubGlobal('MediaStreamTrackGenerator', FakeGenerator);
  vi.stubGlobal('MediaStreamTrackProcessor', undefined);
  expect(effectsSupported()).toBe(false);
});

it('refuses to load, injects nothing and offers no effects when chrome.runtime.getURL is a function (G1)', async () => {
  const { scripts } = installEffectsFakes();
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => `chrome-extension://abc/${path}` } });
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { effectsSupported, loadEffects } = await fresh();
  expect(effectsSupported()).toBe(false);
  await expect(loadEffects()).rejects.toThrow(/getURL/);
  expect(scripts).toEqual([]);
  expect(document.head.querySelectorAll('script')).toHaveLength(0);
  expect((globalThis as { Obscura?: unknown }).Obscura).toBeUndefined();
  expect(info).toHaveBeenCalledWith(expect.stringMatching(/getURL/));
});

it('sets Obscura.assetBase to /vendor/obscura/ on this origin before it adds the bundle (G1)', async () => {
  const { scripts } = installEffectsFakes();
  const { loadEffects } = await fresh();
  await loadEffects();
  expect(scripts[0]).toEqual({ src: SCRIPTS[0], assetBase: VENDOR });
});

it('adds only the six engine scripts, all from /vendor/obscura/, in order and only once (G2)', async () => {
  const { scripts } = installEffectsFakes();
  const { loadEffects } = await fresh();
  const engine = await loadEffects();
  expect(await loadEffects()).toBe(engine);
  expect(scripts.map(s => s.src)).toEqual(SCRIPTS);
  expect([...document.querySelectorAll('script')].map(s => s.src)).toEqual(SCRIPTS);
});

it('a failed load can be tried again, and the retry adds only the same six scripts, in order (G2, N1)', async () => {
  const { scripts } = installEffectsFakes({ failOnce: ['/vendor/obscura/src/engine/segmenter.js'] });
  const { loadEffects } = await fresh();
  await expect(loadEffects()).rejects.toThrow(/segmenter\.js/);
  const firstTry = scripts.length;
  await loadEffects();
  expect(scripts.slice(firstTry).map(s => s.src)).toEqual(SCRIPTS);
  expect(scripts.every(s => SCRIPTS.includes(s.src))).toBe(true);
});

it('the vendored files are Auteura 1.5.1 byte for byte (sha256 prefixes of the shipped extension)', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../public/vendor/obscura');
  const sha = (path: string) => createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex').slice(0, 16);
  expect({
    bundle: sha('vendor/mediapipe/obscura-mediapipe.js'),
    wasm: sha('vendor/mediapipe/vision_wasm_internal.wasm'),
    model: sha('vendor/models/selfie_segmenter_landscape.tflite'),
    defaults: sha('src/engine/defaults.js'),
    engine: sha('src/engine/engine.js'),
    luts: sha('src/engine/luts.js'),
    renderer: sha('src/engine/renderer.js'),
    segmenter: sha('src/engine/segmenter.js'),
  }).toEqual({
    bundle: '0d9cda0a3c0cf023',
    wasm: '8da277a733926eac',
    model: '490e9ea734313e0d',
    defaults: '6f6039f227d28954',
    engine: '3f69d6f7b6a2918a',
    luts: 'c305943816569505',
    renderer: '2b21baa3b1f03eea',
    segmenter: '6615f8b455d8bdc6',
  });
});

it('maps each of the seven effects onto the engine settings, at the camera\'s own size and shape', async () => {
  installEffectsFakes();
  const fx = await fresh();
  await fx.loadEffects();
  const size = { width: 640, height: 480, frameRate: 30 };
  const all = fx.settingsFor({ blur: true, lowLight: true, grain: true, mirror: true, light: true, follow: 'group' }, size);
  expect(all).toMatchObject({
    output: { width: 640, height: 480, frameRate: 30 },
    frame: { mirror: true, autoFrame: true, follow: 'group', zoom: 1 },
    background: { mode: 'blur', strength: 0.6, edge: 0.45 },
    light: { on: true },
    autoLight: { on: true },
    denoise: { on: true },
  });
  expect(fx.settingsFor({ ...NONE, follow: 'one' }, size)).toMatchObject({ frame: { autoFrame: true, follow: 'one', mirror: false } });
  expect(fx.settingsFor(NONE, size)).toMatchObject({
    frame: { autoFrame: false, mirror: false }, background: { mode: 'off' }, light: { on: false }, autoLight: { on: false }, denoise: { on: false },
  });
  // No crop: the engine keeps a 4:3 camera 4:3.
  const g = globalThis as unknown as { Obscura: { cropTo(w: number, h: number, a: string): number[] } };
  expect(g.Obscura.cropTo(640, 480, String((all.output as { aspect: string }).aspect))).toEqual([640, 480]);
});

it('reads a clone of the camera it is handed, and never opens or lists a camera itself', async () => {
  const { camera, pipe, processor } = await attached({ mirror: true });
  expect(processor.track).toBe(Camera.clones[0]);
  expect(Camera.clones[0].from).toBe(camera);
  expect(pipe.camera).toBe(Camera.clones[0]);
  expect(pipe.input).toBe(camera);
  processor.push(cameraFrame(1));
  await vi.waitFor(() => expect(FakeGenerator.all.at(-1)!.written).toHaveLength(1));
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(enumerateDevices).not.toHaveBeenCalled();
  expect(camera.applyConstraints).not.toHaveBeenCalled();
});

it('sends each camera frame out processed with its own timestamp, and closes the camera frame', async () => {
  const { pipe, processor, generator } = await attached({ mirror: true });
  expect(pipe.track).toBe(generator);
  const frame = cameraFrame(1);
  processor.push(frame);
  await vi.waitFor(() => expect(generator.written).toHaveLength(1));
  expect(generator.written[0].timestamp).toBe(frame.timestamp);
  expect(generator.written[0]).toBeInstanceOf(FakeVideoFrame);
  expect(generator.written[0].source).toBe(FakeRenderer.all.at(-1)!.canvas);
  await vi.waitFor(() => expect(frame.closed).toBe(true));
  expect(FakeRenderer.all.at(-1)!.renders[0]).toMatchObject({ mirror: true, bgOn: false, bypass: false, failClosed: true });
});

it('with blur on and no mask yet, the frame is drawn blurred all over (failClosed), never sharp', async () => {
  const { processor, generator } = await attached({ blur: true });
  FakeSegmenter.script = ['none', 'none', 'none'];
  processor.push(cameraFrame(1));
  await vi.waitFor(() => expect(generator.written).toHaveLength(1));
  const [first] = FakeRenderer.all.at(-1)!.renders;
  expect(first).toMatchObject({ bgOn: true, failClosed: true, hadMask: false, blur: 0.6, edge: 0.45 });
});

it('update moves the running engine to new effects without a new track', async () => {
  const { pipe, processor, generator } = await attached({ mirror: true });
  processor.push(cameraFrame(1));
  await vi.waitFor(() => expect(generator.written).toHaveLength(1));
  pipe.update({ ...NONE, grain: true });
  processor.push(cameraFrame(2));
  await vi.waitFor(() => expect(generator.written).toHaveLength(2));
  expect(FakeGenerator.all).toHaveLength(1);
  const renders = FakeRenderer.all.at(-1)!.renders;
  expect(renders.at(-1)).toMatchObject({ mirror: false, denoise: true });
});

it('a frame the renderer could not draw is not sent, so no camera frame goes out as it came (R2)', async () => {
  const { processor, generator } = await attached({ mirror: true });
  processor.push(cameraFrame(1));
  await vi.waitFor(() => expect(generator.written).toHaveLength(1));
  const renderer = FakeRenderer.all.at(-1)!;
  // Lost between the engine's check and the draw: render() returns false.
  vi.spyOn(renderer, 'render').mockReturnValue(false as never);
  const frames = [2, 3].map(cameraFrame);
  frames.forEach(f => processor.push(f));
  await vi.waitFor(() => expect(frames.every(f => f.closed)).toBe(true));
  expect(generator.written).toHaveLength(1);
});

it('detach stops the engine, its clone and the processed track, and the camera it was handed stays live', async () => {
  const { camera, pipe, processor, generator } = await attached({ blur: true });
  processor.push(cameraFrame(1));
  await vi.waitFor(() => expect(generator.written).toHaveLength(1));
  pipe.detach();
  expect(processor.cancelled).toBe(true);
  expect(generator.readyState).toBe('ended');
  expect(generator.writerClosed).toBe(true);
  expect(Camera.clones[0].readyState).toBe('ended');
  await vi.waitFor(() => expect(FakeRenderer.all.at(-1)!.disposed).toBe(true));
  expect(camera.readyState).toBe('live');
});

it("the call's camera toggle and leave on the processed track reach the camera behind it (R2)", async () => {
  const { camera, pipe, processor } = await attached({ mirror: true });
  const [clone] = Camera.clones;
  // app.js setLocalTrack: track.enabled = on, on every track it was handed.
  pipe.track.enabled = false;
  expect(pipe.track.enabled).toBe(false);
  expect(camera.enabled).toBe(false);
  expect(clone.enabled).toBe(false);
  pipe.track.enabled = true;
  expect(camera.enabled).toBe(true);
  expect(clone.enabled).toBe(true);
  // app.js leave: track.stop() on every track it was handed.
  pipe.track.stop();
  expect(pipe.track.readyState).toBe('ended');
  expect(camera.readyState).toBe('ended');
  expect(clone.readyState).toBe('ended');
  expect(processor.cancelled).toBe(true);
});

it('a camera handed over off starts its clone off too', async () => {
  installEffectsFakes();
  const fx = await fresh();
  const camera = new Camera();
  camera.enabled = false;
  await fx.attachEffects(await fx.loadEffects(), asTrack(camera), { ...NONE, mirror: true });
  expect(Camera.clones[0].enabled).toBe(false);
});

it('anyEffect is false only with all seven off', async () => {
  const { anyEffect, NO_EFFECTS } = await fresh();
  expect(anyEffect(NO_EFFECTS)).toBe(false);
  for (const on of [{ blur: true }, { lowLight: true }, { grain: true }, { mirror: true }, { light: true }, { follow: 'one' as const }, { follow: 'group' as const }]) {
    expect(anyEffect({ ...NO_EFFECTS, ...on })).toBe(true);
  }
});

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '..');
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

// Slice 1 (AGENTS.md §3 A): a mid-call device switch opens the new device itself, so the
// call's device hook is the one other caller. Both open a camera through devices.ts
// openCamera, which waits for its first frame.
it('preJoinMedia, the call\'s device switch and their camera opener are the only getUserMedia callers in client/src (R1)', () => {
  const callers = sources(SRC)
    .filter(path => readFileSync(path, 'utf8').includes('getUserMedia'))
    .map(path => relative(SRC, path).replaceAll('\\', '/'));
  expect(callers.sort()).toEqual(['legacy/callDevices.ts', 'legacy/devices.ts', 'legacy/preJoinMedia.ts']);
});

it('the call puts every track it is handed through the encode transform, so the processed track is encrypted too (R3)', () => {
  const app = readFileSync(resolve(HERE, '../../app.js'), 'utf8');
  expect(app).toMatch(
    /for \(const track of state\.localStream\.getTracks\(\)\) \{\n\s+if \(!pc\.getSenders\(\)\.some\(sender => sender\.track === track\)\) \{\n\s+attachTransform\(pc\.addTrack\(track, state\.localStream\), 'encode', track\.kind\);/,
  );
});
