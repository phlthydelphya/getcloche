import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePreJoinMedia } from './preJoinMedia';
import { cameraFrame, FakeGenerator, FakeProcessor, FakeRenderer, forgetObscura, installEffectsFakes } from './cameraEffects.fakes';
import { NO_EFFECTS } from './cameraEffects';

// Whether a camera that has opened shows a frame (firstFrame.ts); every one does unless a test says not.
const look = vi.hoisted(() => ({ firstFrame: vi.fn(async (_track: unknown) => true) }));
vi.mock('./firstFrame', () => look);

// Stand-ins for the browser's media objects: stop() ends a track, as the real one does.
// clone() gives a second track on the same device, ended on its own.
class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  from: FakeTrack | null = null;
  constructor(readonly kind: 'audio' | 'video', readonly deviceId: string) {}
  constraints: MediaTrackConstraints = {};
  stop() { this.readyState = 'ended'; }
  clone() {
    const copy = new FakeTrack(this.kind, this.deviceId);
    copy.from = this;
    copy.enabled = this.enabled;
    return copy;
  }
  getSettings() { return { deviceId: this.deviceId }; }
  getConstraints() { return this.constraints; }
  applyConstraints = vi.fn(async (c: MediaTrackConstraints) => { this.constraints = c; });
}
class FakeStream {
  private tracks: FakeTrack[];
  constructor(tracks: FakeTrack[]) { this.tracks = [...tracks]; }
  getTracks() { return [...this.tracks]; }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  addTrack(t: FakeTrack) { this.tracks.push(t); }
  removeTrack(t: FakeTrack) { this.tracks = this.tracks.filter(x => x !== t); }
}
type Constraint = boolean | { deviceId?: { exact: string } } | undefined;
const exact = (c: Constraint, fallback: string) => (typeof c === 'object' && c.deviceId ? c.deviceId.exact : fallback);
const getUserMedia = vi.fn(async (c: { audio?: Constraint; video?: Constraint }) => {
  const tracks: FakeTrack[] = [];
  if (c.audio) tracks.push(new FakeTrack('audio', exact(c.audio, 'mic-1')));
  if (c.video) tracks.push(new FakeTrack('video', exact(c.video, 'cam-1')));
  return new FakeStream(tracks);
});
const enumerateDevices = vi.fn(async () => [
  { kind: 'videoinput', deviceId: 'cam-1', label: 'Front camera', groupId: '' },
  { kind: 'videoinput', deviceId: 'cam-2', label: 'Back camera', groupId: '' },
  { kind: 'audioinput', deviceId: 'mic-1', label: 'Built-in mic', groupId: '' },
  { kind: 'audioinput', deviceId: 'mic-2', label: 'Headset', groupId: '' },
]);
const contexts: FakeAudioContext[] = [];
class FakeAudioContext {
  state = 'running';
  close = vi.fn(async () => { this.state = 'closed'; });
  constructor() { contexts.push(this); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createAnalyser() { return { fftSize: 256, getByteTimeDomainData: (a: Uint8Array) => a.fill(128), disconnect() {} }; }
}

beforeEach(() => {
  getUserMedia.mockClear();
  look.firstFrame.mockReset();
  look.firstFrame.mockResolvedValue(true);
  enumerateDevices.mockClear();
  contexts.length = 0;
  forgetObscura();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia, enumerateDevices } });
  vi.stubGlobal('AudioContext', FakeAudioContext);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function granted() {
  const hook = renderHook(() => usePreJoinMedia());
  await waitFor(() => expect(hook.result.current.status).toBe('ready'));
  return hook;
}
const tracksOf = (stream: MediaStream | null) => (stream as unknown as FakeStream).getTracks();

it('asks for camera and mic once, then lists the devices it may switch to', async () => {
  const { result } = await granted();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(getUserMedia.mock.calls[0][0]).toMatchObject({ audio: expect.anything(), video: expect.anything() });
  await waitFor(() => expect(result.current.cameras.map(d => d.deviceId)).toEqual(['cam-1', 'cam-2']));
  expect(result.current.mics.map(d => d.deviceId)).toEqual(['mic-1', 'mic-2']);
});

it('a device switch asks for that kind only, stops the old track and puts the new one in the same stream (M73)', async () => {
  const { result } = await granted();
  const stream = result.current.stream;
  const [oldCam] = (stream as unknown as FakeStream).getVideoTracks();
  await act(() => result.current.pick('video', 'cam-2'));
  expect(getUserMedia).toHaveBeenLastCalledWith({ video: { deviceId: { exact: 'cam-2' } } });
  expect(result.current.stream).toBe(stream);
  expect(oldCam.readyState).toBe('ended');
  const video = (stream as unknown as FakeStream).getVideoTracks();
  expect(video).toHaveLength(1);
  expect(video[0].deviceId).toBe('cam-2');
  expect(video[0].readyState).toBe('live');
  expect(result.current.cameraId).toBe('cam-2');
});

it('a first camera that shows nothing is closed and asked for again at 1280x720, in the same stream', async () => {
  localStorage.clear(); // no camera remembered from a test before: the first open gives cam-1
  look.firstFrame.mockResolvedValueOnce(false);
  const { result } = await granted();
  const stream = result.current.stream as unknown as FakeStream;
  // The camera the first open gave, as the frame check was handed it (the stream has moved on).
  const first = look.firstFrame.mock.calls[0][0] as FakeTrack;
  await waitFor(() => expect(stream.getVideoTracks()[0]).not.toBe(first));
  expect(getUserMedia).toHaveBeenLastCalledWith({ video: { deviceId: { exact: 'cam-1' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
  expect(first.readyState).toBe('ended');
  const [now] = stream.getVideoTracks();
  expect([now.deviceId, now.readyState, now.enabled]).toEqual(['cam-1', 'live', false]);
  expect(result.current.stream).toBe(stream);
  expect(result.current.cameraId).toBe('cam-1');
});

it('a first camera that shows a frame is kept as it opened', async () => {
  const { result } = await granted();
  await waitFor(() => expect(look.firstFrame).toHaveBeenCalledTimes(1));
  await act(async () => {});
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect((result.current.stream as unknown as FakeStream).getVideoTracks()[0].readyState).toBe('live');
});

it('a camera picked here that shows no picture leaves the one in use as it was', async () => {
  const { result } = await granted();
  const stream = result.current.stream as unknown as FakeStream;
  const [oldCam] = stream.getVideoTracks();
  const before = result.current.cameraId;
  look.firstFrame.mockResolvedValue(false);
  await act(() => result.current.pick('video', 'cam-2'));
  expect(stream.getVideoTracks()).toEqual([oldCam]);
  expect(oldCam.readyState).toBe('live');
  expect(result.current.cameraId).toBe(before);
});

it('unmounting before Start or Knock stops every track (M74)', async () => {
  const { result, unmount } = await granted();
  const tracks = tracksOf(result.current.stream);
  expect(tracks).toHaveLength(2);
  unmount();
  for (const t of tracks) expect(t.readyState).toBe('ended');
});

it('a camera answer that lands after unmounting is stopped, so nobody is left with a live camera (V1)', async () => {
  let answer!: (stream: FakeStream) => void;
  getUserMedia.mockImplementationOnce(() => new Promise<FakeStream>(resolve => { answer = resolve; }));
  const { unmount } = renderHook(() => usePreJoinMedia());
  unmount();
  const late = new FakeStream([new FakeTrack('audio', 'mic-1'), new FakeTrack('video', 'cam-1')]);
  await act(async () => { answer(late); });
  for (const t of late.getTracks()) expect(t.readyState).toBe('ended');
});

it('the camera toggle keeps one video track and only disables it (M75)', async () => {
  const { result } = await granted();
  act(() => result.current.setCamera(false));
  const video = (result.current.stream as unknown as FakeStream).getVideoTracks();
  expect(video).toHaveLength(1);
  expect(video[0].enabled).toBe(false);
  expect(video[0].readyState).toBe('live');
  expect(result.current.camera).toBe(false);
});

it('camera and mic both start resting: the tracks are there but disabled until turned on', async () => {
  const { result } = await granted();
  expect(result.current.camera).toBe(false);
  expect(result.current.mic).toBe(false);
  const media = result.current.stream as unknown as FakeStream;
  expect(media.getVideoTracks().map(t => t.enabled)).toEqual([false]);
  expect(media.getAudioTracks().map(t => t.enabled)).toEqual([false]);
  act(() => result.current.setMic(true));
  expect(media.getAudioTracks()[0].enabled).toBe(true);
});

it('Reduce background noise sets noise suppression on the live mic track, which the call takes over', async () => {
  const { result } = await granted();
  expect(result.current.noise).toBe(true);
  const [mic] = (result.current.stream as unknown as FakeStream).getAudioTracks();
  await act(async () => { await result.current.setNoise(false); });
  expect(mic.applyConstraints).toHaveBeenLastCalledWith({ noiseSuppression: false });
  expect(result.current.noise).toBe(false);
  mic.applyConstraints.mockRejectedValueOnce(new Error('OverconstrainedError'));
  await act(async () => { await result.current.setNoise(true); });
  expect(result.current.noise).toBe(false);
});

it('unmounting closes the level meter\'s AudioContext (M78)', async () => {
  const { result, unmount } = await granted();
  act(() => result.current.setMic(true));
  await waitFor(() => expect(contexts).toHaveLength(1));
  unmount();
  expect(contexts[0].close).toHaveBeenCalled();
});

it('handing off leaves the tracks live for the call and closes the AudioContext', async () => {
  const { result, unmount } = await granted();
  act(() => result.current.setMic(true));
  await waitFor(() => expect(contexts).toHaveLength(1));
  const handed = result.current.handOff();
  expect(handed).toBe(result.current.stream);
  expect(contexts[0].close).toHaveBeenCalled();
  unmount();
  for (const t of tracksOf(handed)) expect(t.readyState).toBe('live');
});

it('a refused camera or mic is reported as blocked, and Try again asks again', async () => {
  getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
  const { result } = renderHook(() => usePreJoinMedia());
  await waitFor(() => expect(result.current.status).toBe('blocked'));
  expect(result.current.stream).toBeNull();
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.status).toBe('ready'));
  expect(getUserMedia).toHaveBeenCalledTimes(2);
});

// The engine listens for devicechange as it starts (engine.js start), and goes on to ignore it.
function withListeners() {
  Object.assign(navigator.mediaDevices, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
}
const BLUR = { ...NO_EFFECTS, blur: true };
const MIRROR = { ...NO_EFFECTS, mirror: true };

it('offers no effects where the browser cannot process video in the page', async () => {
  const { result } = await granted();
  expect(result.current.canEffects).toBe(false);
});

it('an effect on puts the processed track in place of the camera in the same stream, and all off puts the camera back (M83)', async () => {
  installEffectsFakes();
  withListeners();
  const { result } = await granted();
  expect(result.current.canEffects).toBe(true);
  const stream = result.current.stream as unknown as FakeStream;
  const [camera] = stream.getVideoTracks();
  const key = result.current.videoKey;
  await act(() => result.current.setEffects(BLUR));
  expect(result.current.effects).toEqual(BLUR);
  const processed = FakeGenerator.all.at(-1);
  expect((FakeProcessor.all.at(-1)?.track as unknown as FakeTrack).from).toBe(camera);
  expect(stream.getVideoTracks()).toHaveLength(1);
  expect(stream.getVideoTracks()[0]).toBe(processed);
  expect(result.current.videoKey).not.toBe(key);
  expect(result.current.livePipeline()?.track).toBe(processed);
  expect(camera.readyState).toBe('live');
  expect(result.current.stream).toBe(stream);
  await act(() => result.current.setEffects(NO_EFFECTS));
  expect(result.current.effects).toEqual(NO_EFFECTS);
  expect(stream.getVideoTracks()).toEqual([camera]);
  expect(processed?.readyState).toBe('ended');
  expect(result.current.livePipeline()).toBeNull();
  expect(camera.readyState).toBe('live');
});

it('a second effect moves the running engine instead of making a new track', async () => {
  installEffectsFakes();
  withListeners();
  const { result } = await granted();
  await act(() => result.current.setEffects(MIRROR));
  const processed = FakeGenerator.all.at(-1);
  await act(() => result.current.setEffects({ ...MIRROR, grain: true }));
  expect(FakeGenerator.all.at(-1)).toBe(processed);
  const stream = result.current.stream as unknown as FakeStream;
  expect(stream.getVideoTracks()).toEqual([processed]);
  FakeProcessor.all.at(-1)!.push(cameraFrame(1));
  await waitFor(() => expect(FakeRenderer.all.at(-1)?.renders.at(-1)).toMatchObject({ mirror: true, denoise: true }));
});

it('turning an effect on with the camera off keeps the processed track off too', async () => {
  installEffectsFakes();
  withListeners();
  const { result } = await granted();
  act(() => result.current.setCamera(false));
  await act(() => result.current.setEffects(BLUR));
  const [video] = (result.current.stream as unknown as FakeStream).getVideoTracks();
  expect(video).toBe(FakeGenerator.all.at(-1));
  expect(video.enabled).toBe(false);
});

it('an engine that will not start turns every effect back off and leaves the camera in the stream', async () => {
  installEffectsFakes();
  withListeners();
  const { result } = await granted();
  vi.stubGlobal('MediaStreamTrackGenerator', class { constructor() { throw new Error('no generator'); } });
  const stream = result.current.stream as unknown as FakeStream;
  const [camera] = stream.getVideoTracks();
  await act(() => result.current.setEffects(BLUR));
  expect(result.current.effects).toEqual(NO_EFFECTS);
  expect(stream.getVideoTracks()).toEqual([camera]);
  expect(camera.readyState).toBe('live');
});

it('a camera switch with an effect on processes the new camera, stops the old one, and the effect still reads on (M87)', async () => {
  installEffectsFakes();
  withListeners();
  const { result } = await granted();
  const stream = result.current.stream as unknown as FakeStream;
  const [oldCamera] = stream.getVideoTracks();
  await act(() => result.current.setEffects(BLUR));
  const before = FakeGenerator.all.at(-1);
  await act(() => result.current.pick('video', 'cam-2'));
  const after = FakeGenerator.all.at(-1);
  expect(after).not.toBe(before);
  expect(stream.getVideoTracks()).toHaveLength(1);
  expect(stream.getVideoTracks()[0]).toBe(after);
  expect(FakeProcessor.all.at(-1)?.track.deviceId).toBe('cam-2');
  expect(FakeProcessor.all.at(-1)?.track.readyState).toBe('live');
  expect(before?.readyState).toBe('ended');
  expect(oldCamera.readyState).toBe('ended');
  expect(result.current.effects).toEqual(BLUR);
  expect(result.current.cameraId).toBe('cam-2');
  expect(result.current.liveCamera()).toBe(result.current.livePipeline()?.input);
});

it('a camera switch with the camera off and an effect on keeps the new processed track off, so the call reads the camera as off (P8)', async () => {
  installEffectsFakes();
  withListeners();
  const { result } = await granted();
  const stream = result.current.stream as unknown as FakeStream;
  act(() => result.current.setCamera(false));
  await act(() => result.current.setEffects(BLUR));
  await act(() => result.current.pick('video', 'cam-2'));
  const after = FakeGenerator.all.at(-1);
  expect(FakeProcessor.all.at(-1)?.track.deviceId).toBe('cam-2');
  expect(stream.getVideoTracks()).toHaveLength(1);
  expect(stream.getVideoTracks()[0]).toBe(after);
  expect(after?.enabled).toBe(false);
  expect(result.current.camera).toBe(false);
  // What the call shows for its camera button (app.js localEnabled): the first video track's enabled.
  const handed = result.current.handOff() as unknown as FakeStream;
  expect(handed.getTracks().find(t => t.kind === 'video')?.enabled).toBe(false);
});

it('with an effect on, the hand-off gives the call one video track, the processed one, and its leave turns the camera off (R2, R3)', async () => {
  installEffectsFakes();
  withListeners();
  const { result, unmount } = await granted();
  const stream = result.current.stream as unknown as FakeStream;
  const [mic] = stream.getAudioTracks();
  const [camera] = stream.getVideoTracks();
  await act(() => result.current.setEffects(BLUR));
  const processed = FakeGenerator.all.at(-1);
  const handed = result.current.handOff() as unknown as FakeStream;
  expect(handed).toBe(stream);
  expect(handed.getAudioTracks()).toEqual([mic]);
  expect(handed.getVideoTracks()).toHaveLength(1);
  expect(handed.getVideoTracks()[0]).toBe(processed);
  unmount();
  expect(camera.readyState).toBe('live');
  expect(processed?.readyState).toBe('live');
  // What the call's leave does (app.js leave): stop every track it was handed.
  handed.getTracks().forEach(t => t.stop());
  expect(mic.readyState).toBe('ended');
  expect(camera.readyState).toBe('ended');
  expect(FakeProcessor.all.at(-1)?.track.readyState).toBe('ended');
  expect(FakeProcessor.all.at(-1)?.cancelled).toBe(true);
});

it("after the hand-off, effects off and on leave the call's video track as it was (P5)", async () => {
  installEffectsFakes();
  withListeners();
  const { result } = await granted();
  const stream = result.current.stream as unknown as FakeStream;
  const [camera] = stream.getVideoTracks();
  await act(() => result.current.setEffects(BLUR));
  const processed = FakeGenerator.all.at(-1);
  const handed = result.current.handOff() as unknown as FakeStream;
  await act(() => result.current.setEffects(NO_EFFECTS));
  expect(handed.getVideoTracks()).toEqual([processed]);
  expect(processed?.readyState).toBe('live');
  await act(() => result.current.setEffects(BLUR));
  expect(FakeGenerator.all.at(-1)).toBe(processed);
  expect(handed.getVideoTracks()).toEqual([processed]);
  expect(processed?.readyState).toBe('live');
  expect(camera.readyState).toBe('live');
});

it('unmounting with an effect on stops the mic, the camera and the processed track (R2)', async () => {
  installEffectsFakes();
  withListeners();
  const { result, unmount } = await granted();
  const stream = result.current.stream as unknown as FakeStream;
  const [mic] = stream.getAudioTracks();
  const [camera] = stream.getVideoTracks();
  await act(() => result.current.setEffects(MIRROR));
  const processed = FakeGenerator.all.at(-1);
  unmount();
  expect(mic.readyState).toBe('ended');
  expect(camera.readyState).toBe('ended');
  expect(processed?.readyState).toBe('ended');
});

// Slice 1 (AGENTS.md §3 A): the devices chosen here are kept for next time, and an unplugged or
// newly plugged device is followed.
it('asks first for the devices chosen last time, as ideal, and remembers a new choice', async () => {
  localStorage.clear();
  localStorage.setItem('latch.pref.camera', 'cam-2');
  localStorage.setItem('latch.pref.mic', 'mic-2');
  const { result } = await granted();
  expect(getUserMedia.mock.calls[0][0]).toEqual({
    audio: { echoCancellation: true, deviceId: { ideal: 'mic-2' } },
    video: { width: { ideal: 640 }, deviceId: { ideal: 'cam-2' } },
  });
  await act(() => result.current.pick('video', 'cam-1'));
  expect(localStorage.getItem('latch.pref.camera')).toBe('cam-1');
  localStorage.clear();
});

it('brings back the speaker chosen last time if it is still here, and remembers a new one', async () => {
  localStorage.clear();
  localStorage.setItem('latch.pref.speaker', 'spk-2');
  enumerateDevices.mockResolvedValueOnce([
    { kind: 'audiooutput', deviceId: 'spk-1', label: 'Speakers', groupId: '' },
    { kind: 'audiooutput', deviceId: 'spk-2', label: 'Headphones', groupId: '' },
  ]);
  const { result } = await granted();
  await waitFor(() => expect(result.current.speakerId).toBe('spk-2'));
  act(() => result.current.pickSpeaker('spk-1'));
  expect(localStorage.getItem('latch.pref.speaker')).toBe('spk-1');
  localStorage.clear();
});

it('an unplugged camera moves the preview to the next one', async () => {
  const { result } = await granted();
  const [oldCam] = (result.current.stream as unknown as FakeStream).getVideoTracks();
  enumerateDevices.mockResolvedValueOnce([
    { kind: 'videoinput', deviceId: 'cam-2', label: 'Back camera', groupId: '' },
    { kind: 'audioinput', deviceId: 'mic-1', label: 'Built-in mic', groupId: '' },
  ]);
  act(() => { oldCam.readyState = 'ended'; (oldCam as unknown as { onended: () => void }).onended(); });
  await waitFor(() => expect(result.current.cameraId).toBe('cam-2'));
  expect(result.current.cameras.map(d => d.deviceId)).toEqual(['cam-2']);
  expect(getUserMedia).toHaveBeenLastCalledWith({ video: { deviceId: { exact: 'cam-2' } } });
});

it('follows devices plugged in and out until the call takes over', async () => {
  const fire = new Set<() => void>();
  Object.assign(navigator.mediaDevices, {
    addEventListener: (_: string, f: () => void) => fire.add(f),
    removeEventListener: (_: string, f: () => void) => fire.delete(f),
  });
  const { result, unmount } = await granted();
  await waitFor(() => expect(fire.size).toBe(1));
  enumerateDevices.mockResolvedValueOnce([
    { kind: 'videoinput', deviceId: 'cam-1', label: 'Front camera', groupId: '' },
    { kind: 'videoinput', deviceId: 'cam-3', label: 'USB camera', groupId: '' },
    { kind: 'audioinput', deviceId: 'mic-1', label: 'Built-in mic', groupId: '' },
  ]);
  await act(async () => fire.forEach(f => f()));
  await waitFor(() => expect(result.current.cameras.map(d => d.deviceId)).toEqual(['cam-1', 'cam-3']));
  unmount();
  expect(fire.size).toBe(0);
});
