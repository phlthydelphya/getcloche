import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LegacyHandle } from './adapter';
import { useCallDevices } from './callDevices';
import { readPrefs, writePref } from '../prefs';

type FakePipe = { track: { kind: string; processed: true; enabled: boolean; stop(): void }; input: FakeTrack; camera: FakeTrack; update: ReturnType<typeof vi.fn>; detach(): void };
const fx = vi.hoisted(() => ({
  loadEffects: vi.fn(async () => class {}),
  attachEffects: vi.fn(async (_engine: unknown, camera: { clone(): unknown }, _effects: unknown) => ({
    track: { kind: 'video', processed: true, enabled: true, stop() {} },
    input: camera,
    camera: camera.clone(),
    update: vi.fn(),
    detach() {},
  })),
}));
vi.mock('./cameraEffects', async importOriginal => ({ ...(await importOriginal<object>()), ...fx }));
// Whether a camera that has opened shows a frame (devices.ts openCamera); every one does unless a test says not.
const look = vi.hoisted(() => ({ firstFrame: vi.fn(async (_track: unknown) => true) }));
vi.mock('./firstFrame', () => look);
const NONE = { blur: false, lowLight: false, grain: false, mirror: false, light: false, follow: 'off' as const };
const BLUR = { ...NONE, blur: true };

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  onended: (() => void) | null = null;
  from: FakeTrack | null = null;
  constructor(readonly kind: 'audio' | 'video', readonly deviceId: string) {}
  stop() { this.readyState = 'ended'; }
  clone() { const copy = new FakeTrack(this.kind, this.deviceId); copy.from = this; return copy; }
  getSettings() { return { deviceId: this.deviceId, noiseSuppression: false }; }
  /** The device itself going away: the browser ends the track and fires ended. */
  unplug() { this.readyState = 'ended'; this.onended?.(); }
}
class FakeStream {
  constructor(private tracks: FakeTrack[]) {}
  getTracks() { return [...this.tracks]; }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
}

let devices: { kind: string; deviceId: string; label: string; groupId: string }[];
const listeners = new Set<() => void>();
const getUserMedia = vi.fn(async (c: { audio?: { deviceId: { exact: string } }; video?: { deviceId: { exact: string } } }) =>
  new FakeStream(c.audio ? [new FakeTrack('audio', c.audio.deviceId.exact)] : [new FakeTrack('video', c.video!.deviceId.exact)]));
const plug = (list: typeof devices) => { devices = list; listeners.forEach(fire => fire()); };
const cam = (id: string) => ({ kind: 'videoinput', deviceId: id, label: id, groupId: '' });
const mic = (id: string) => ({ kind: 'audioinput', deviceId: id, label: id, groupId: '' });
const spk = (id: string) => ({ kind: 'audiooutput', deviceId: id, label: id, groupId: '' });

let mic1: FakeTrack;
let cam1: FakeTrack;
let stream: MediaStream;
let replaceLocalTrack: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  listeners.clear();
  getUserMedia.mockClear();
  look.firstFrame.mockReset();
  look.firstFrame.mockResolvedValue(true);
  fx.loadEffects.mockClear();
  fx.attachEffects.mockClear();
  devices = [mic('mic-1'), mic('mic-2'), cam('cam-1'), cam('cam-2'), spk('spk-1')];
  mic1 = new FakeTrack('audio', 'mic-1');
  cam1 = new FakeTrack('video', 'cam-1');
  stream = new FakeStream([mic1, cam1]) as unknown as MediaStream;
  replaceLocalTrack = vi.fn(async () => true);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: async () => devices,
      addEventListener: (_: string, fire: () => void) => listeners.add(fire),
      removeEventListener: (_: string, fire: () => void) => listeners.delete(fire),
    },
  });
});
afterEach(() => vi.clearAllMocks());

function mount(start = {}) {
  const call = { current: { replaceLocalTrack } as unknown as LegacyHandle };
  const hook = renderHook(() => useCallDevices(call, stream, { cameraId: 'cam-1', micId: 'mic-1', ...start }));
  return hook;
}

it('lists every device and starts from what Getting ready handed over', async () => {
  const { result } = mount({ speakerId: 'spk-1' });
  await waitFor(() => expect(result.current.cameras.map(d => d.deviceId)).toEqual(['cam-1', 'cam-2']));
  expect(result.current.mics.map(d => d.deviceId)).toEqual(['mic-1', 'mic-2']);
  expect([result.current.cameraId, result.current.micId, result.current.speakerId]).toEqual(['cam-1', 'mic-1', 'spk-1']);
});

it('a switch opens that device exactly, hands its track to the call and remembers the choice', async () => {
  const { result } = mount();
  await act(() => result.current.switchDevice('audio', 'mic-2'));
  expect(getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'mic-2' }, echoCancellation: true, noiseSuppression: false } });
  const [kind, track] = replaceLocalTrack.mock.calls[0];
  expect([kind, (track as FakeTrack).deviceId]).toEqual(['audio', 'mic-2']);
  expect(result.current.micId).toBe('mic-2');
  expect(readPrefs().mic).toBe('mic-2');
});

it('a switch the call refuses keeps the device in use and is not remembered', async () => {
  replaceLocalTrack.mockResolvedValueOnce(false);
  const { result } = mount();
  let ok: boolean | undefined;
  await act(async () => { ok = await result.current.switchDevice('video', 'cam-2'); });
  expect(ok).toBe(false);
  expect(result.current.cameraId).toBe('cam-1');
  expect(readPrefs().camera).toBe('');
});

it('a device that will not open never reaches the call', async () => {
  getUserMedia.mockRejectedValueOnce(Object.assign(new Error('busy'), { name: 'NotReadableError' }));
  const { result } = mount();
  await act(() => result.current.switchDevice('video', 'cam-2'));
  expect(replaceLocalTrack).not.toHaveBeenCalled();
  expect(result.current.cameraId).toBe('cam-1');
});

it('a camera that opens but shows no picture never reaches the call, so its video does not freeze', async () => {
  look.firstFrame.mockResolvedValue(false);
  const { result } = mount();
  let ok: boolean | undefined;
  await act(async () => { ok = await result.current.switchDevice('video', 'cam-2'); });
  expect(ok).toBe(false);
  expect(replaceLocalTrack).not.toHaveBeenCalled();
  // Asked for as it is, then once more at 1280x720; both closed again.
  expect(getUserMedia.mock.calls.map(([c]) => c)).toEqual([
    { video: { deviceId: { exact: 'cam-2' } } },
    { video: { deviceId: { exact: 'cam-2' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
  ]);
  const opened = await Promise.all(getUserMedia.mock.results.map(r => r.value as Promise<FakeStream>));
  expect(opened.flatMap(s => s.getTracks()).map(t => t.readyState)).toEqual(['ended', 'ended']);
  expect(result.current.cameraId).toBe('cam-1');
  expect(cam1.readyState).toBe('live');
  expect(readPrefs().camera).toBe('');
});

it('a camera that shows nothing as it opens but a picture at 1280x720 goes to the call at that size', async () => {
  look.firstFrame.mockResolvedValueOnce(false);
  const { result } = mount();
  await act(() => result.current.switchDevice('video', 'cam-2'));
  expect(getUserMedia).toHaveBeenLastCalledWith({ video: { deviceId: { exact: 'cam-2' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
  const [kind, track] = replaceLocalTrack.mock.calls[0];
  const second = (await (getUserMedia.mock.results[1].value as Promise<FakeStream>)).getVideoTracks()[0];
  expect([kind, track]).toEqual(['video', second]);
  expect(result.current.cameraId).toBe('cam-2');
  expect(readPrefs().camera).toBe('cam-2');
});

it('with an effect on, the new camera goes to the call through its own processed track', async () => {
  const { result } = mount({ effects: BLUR, cameraTrack: cam1 });
  await waitFor(() => expect(fx.attachEffects).toHaveBeenCalledTimes(1));
  fx.attachEffects.mockClear();
  replaceLocalTrack.mockClear();
  await act(() => result.current.switchDevice('video', 'cam-2'));
  expect(fx.attachEffects).toHaveBeenCalledTimes(1);
  const [, camera, effects] = fx.attachEffects.mock.calls[0];
  expect((camera as FakeTrack).deviceId).toBe('cam-2');
  expect(effects).toEqual(BLUR);
  const sent = replaceLocalTrack.mock.calls[0][1] as { processed?: boolean };
  expect(sent.processed).toBe(true);
  expect(result.current.cameraId).toBe('cam-2');
});

it('with an effect on, a new camera the engine will not start on is closed and never reaches the call', async () => {
  const pipe = await fx.attachEffects(null, cam1, BLUR);
  const { result } = mount({ effects: BLUR, pipeline: pipe, cameraTrack: cam1 });
  await waitFor(() => expect(result.current.cameras).toHaveLength(2));
  fx.attachEffects.mockRejectedValueOnce(new Error('no engine'));
  let ok: boolean | undefined;
  await act(async () => { ok = await result.current.switchDevice('video', 'cam-2'); });
  expect(ok).toBe(false);
  expect(replaceLocalTrack).not.toHaveBeenCalled();
  expect((await getUserMedia.mock.results.at(-1)!.value as FakeStream).getTracks()[0].readyState).toBe('ended');
  expect(result.current.cameraId).toBe('cam-1');
});

it('the first effect on mid-call puts a processed track made from a clone of the camera on the sender', async () => {
  const { result } = mount({ cameraTrack: cam1 });
  await waitFor(() => expect(result.current.cameras).toHaveLength(2));
  await act(async () => result.current.setEffects(BLUR));
  await waitFor(() => expect(replaceLocalTrack).toHaveBeenCalledTimes(1));
  const [, input, effects] = fx.attachEffects.mock.calls[0];
  expect((input as FakeTrack).from).toBe(cam1);
  expect(effects).toEqual(BLUR);
  const [kind, sent] = replaceLocalTrack.mock.calls[0];
  expect(kind).toBe('video');
  expect((sent as { processed?: boolean }).processed).toBe(true);
  expect(result.current.effects).toEqual(BLUR);
});

it('another effect moves the running engine, and the last one off hands the sender a clone of the camera', async () => {
  const pipe = (await fx.attachEffects(null, cam1, BLUR)) as unknown as FakePipe;
  const { result } = mount({ effects: BLUR, pipeline: pipe, cameraTrack: cam1 });
  await waitFor(() => expect(result.current.cameras).toHaveLength(2));
  const mirrored = { ...BLUR, mirror: true };
  await act(async () => result.current.setEffects(mirrored));
  await waitFor(() => expect(pipe.update).toHaveBeenLastCalledWith(mirrored));
  expect(replaceLocalTrack).not.toHaveBeenCalled();
  await act(async () => result.current.setEffects(NONE));
  await waitFor(() => expect(replaceLocalTrack).toHaveBeenCalledTimes(1));
  const [kind, sent] = replaceLocalTrack.mock.calls[0];
  expect(kind).toBe('video');
  expect((sent as FakeTrack).from).toBe(cam1);
  expect((sent as FakeTrack).readyState).toBe('live');
  expect(result.current.effects).toEqual(NONE);
});

it('a refused swap for the first effect turns the effects back off and leaves the camera on the sender', async () => {
  replaceLocalTrack.mockResolvedValueOnce(false);
  const { result } = mount({ cameraTrack: cam1 });
  await waitFor(() => expect(result.current.cameras).toHaveLength(2));
  await act(async () => result.current.setEffects(BLUR));
  await waitFor(() => expect(result.current.effects).toEqual(NONE));
  expect(cam1.readyState).toBe('live');
});

it('effects wanted on Getting ready whose engine had not started go on when the call starts', async () => {
  mount({ effects: BLUR, pipeline: null, cameraTrack: cam1 });
  await waitFor(() => expect(replaceLocalTrack).toHaveBeenCalledTimes(1));
  expect(fx.attachEffects).toHaveBeenCalledTimes(1);
});

it('an unplugged camera moves the call to the next one without changing the saved choice', async () => {
  writePref('camera', 'cam-1');
  const { result } = mount();
  await waitFor(() => expect(result.current.cameras).toHaveLength(2));
  devices = devices.filter(d => d.deviceId !== 'cam-1');
  act(() => cam1.unplug());
  await waitFor(() => expect(result.current.cameraId).toBe('cam-2'));
  expect(getUserMedia).toHaveBeenLastCalledWith({ video: { deviceId: { exact: 'cam-2' } } });
  expect(readPrefs().camera).toBe('cam-1');
});

it('the saved camera plugged back in after a fallback takes over again', async () => {
  writePref('camera', 'cam-1');
  const { result } = mount();
  await waitFor(() => expect(result.current.cameras).toHaveLength(2));
  devices = devices.filter(d => d.deviceId !== 'cam-1');
  act(() => cam1.unplug());
  await waitFor(() => expect(result.current.cameraId).toBe('cam-2'));
  await act(async () => plug([...devices, cam('cam-1')]));
  await waitFor(() => expect(result.current.cameraId).toBe('cam-1'));
});

it('a plugged-in device joins the lists; a speaker that goes away falls back to the default', async () => {
  const { result } = mount({ speakerId: 'spk-1' });
  await waitFor(() => expect(result.current.speakers).toHaveLength(1));
  await act(async () => plug([mic('mic-1'), cam('cam-1'), cam('cam-3')]));
  await waitFor(() => expect(result.current.cameras.map(d => d.deviceId)).toEqual(['cam-1', 'cam-3']));
  expect(result.current.speakerId).toBe('');
  expect(replaceLocalTrack).not.toHaveBeenCalled();
});

it('a speaker choice is remembered', async () => {
  const { result } = mount();
  act(() => result.current.pickSpeaker('spk-1'));
  expect(result.current.speakerId).toBe('spk-1');
  expect(readPrefs().speaker).toBe('spk-1');
});

it('stops listening for devices once the room is gone', async () => {
  const { unmount } = mount();
  await waitFor(() => expect(listeners.size).toBe(1));
  unmount();
  expect(listeners.size).toBe(0);
});
