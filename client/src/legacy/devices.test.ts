import { beforeEach, expect, it, vi } from 'vitest';
import { fallbackDevice, firstConstraints, openCamera, preferredDevice, rememberDevice, switchConstraints } from './devices';

const look = vi.hoisted(() => ({ firstFrame: vi.fn(async (_track: MediaStreamTrack) => true) }));
vi.mock('./firstFrame', () => look);

const device = (deviceId: string) => ({ deviceId, kind: 'videoinput', label: deviceId, groupId: '' }) as MediaDeviceInfo;

beforeEach(() => {
  localStorage.clear();
  look.firstFrame.mockReset();
  look.firstFrame.mockResolvedValue(true);
});

it('the first request asks for last time\'s devices as ideal, so a missing one falls back', () => {
  expect(firstConstraints()).toEqual({ audio: { echoCancellation: true }, video: { width: { ideal: 640 } } });
  rememberDevice('video', 'cam-2');
  rememberDevice('audio', 'mic-2');
  expect(firstConstraints()).toEqual({
    audio: { echoCancellation: true, deviceId: { ideal: 'mic-2' } },
    video: { width: { ideal: 640 }, deviceId: { ideal: 'cam-2' } },
  });
});

it('a switch names its device exactly', () => {
  expect(switchConstraints('video', 'cam-2', true)).toEqual({ deviceId: { exact: 'cam-2' } });
  expect(switchConstraints('audio', 'mic-2', false)).toEqual({ deviceId: { exact: 'mic-2' }, echoCancellation: true, noiseSuppression: false });
});

it('remembers each kind under its own key', () => {
  rememberDevice('speaker', 'spk-1');
  rememberDevice('audio', 'mic-1');
  expect([preferredDevice('speaker'), preferredDevice('audio'), preferredDevice('video')]).toEqual(['spk-1', 'mic-1', '']);
});

it('falls back to the chosen device, then the default, then the first left', () => {
  const list = [device('default'), device('cam-1'), device('cam-2')];
  expect(fallbackDevice(list, 'cam-1', 'cam-2')).toBe('cam-2');
  expect(fallbackDevice(list, 'cam-1', 'cam-9')).toBe('default');
  expect(fallbackDevice([device('cam-1'), device('cam-3')], 'cam-1', '')).toBe('cam-3');
  expect(fallbackDevice([device('cam-1')], 'cam-1', 'cam-1')).toBeNull();
  expect(fallbackDevice([device('')], 'cam-1', '')).toBeNull();
});

// What openCamera asked for and opened, in order, with each track's stop logged where it happened.
function cameras() {
  const log: string[] = [];
  const opened: { readyState: string; stop(): void }[] = [];
  const getUserMedia = vi.fn(async (c: MediaStreamConstraints) => {
    const n = opened.length + 1;
    const track = { kind: 'video', readyState: 'live', stop() { this.readyState = 'ended'; log.push(`stop ${n}`); } };
    opened.push(track);
    log.push(`open ${n}`);
    return { getVideoTracks: () => [track] } as unknown as MediaStream;
  });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  return { getUserMedia, opened, log };
}
const HD = { width: { ideal: 1280 }, height: { ideal: 720 } };

it('a camera that shows a frame is used as it opened', async () => {
  const { getUserMedia, opened } = cameras();
  expect(await openCamera('cam-2')).toBe(opened[0]);
  expect(getUserMedia.mock.calls).toEqual([[{ video: { deviceId: { exact: 'cam-2' } } }]]);
  expect(look.firstFrame).toHaveBeenCalledWith(opened[0]);
  expect(opened[0].readyState).toBe('live');
});

it('a camera that shows nothing is closed, then asked for again at 1280x720', async () => {
  const { getUserMedia, opened, log } = cameras();
  look.firstFrame.mockResolvedValueOnce(false);
  expect(await openCamera('cam-2')).toBe(opened[1]);
  expect(getUserMedia.mock.calls).toEqual([
    [{ video: { deviceId: { exact: 'cam-2' } } }],
    [{ video: { deviceId: { exact: 'cam-2' }, ...HD } }],
  ]);
  // Closed before the second ask: a camera still open is handed out again as it is.
  expect(log).toEqual(['open 1', 'stop 1', 'open 2']);
  expect(opened[1].readyState).toBe('live');
});

it('a camera that shows nothing at either size is not used, and nothing it opened stays open', async () => {
  const { opened } = cameras();
  look.firstFrame.mockResolvedValue(false);
  await expect(openCamera('cam-2')).resolves.toBeNull();
  expect(opened.map(t => t.readyState)).toEqual(['ended', 'ended']);
});

it('retryOnly asks for 1280x720 straight away', async () => {
  const { getUserMedia, opened } = cameras();
  expect(await openCamera('cam-2', true)).toBe(opened[0]);
  expect(getUserMedia.mock.calls).toEqual([[{ video: { deviceId: { exact: 'cam-2' }, ...HD } }]]);
});

it('a camera the browser will not open rejects as getUserMedia does', async () => {
  const { getUserMedia } = cameras();
  getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' }));
  await expect(openCamera('cam-2')).rejects.toMatchObject({ name: 'NotReadableError' });
  expect(look.firstFrame).not.toHaveBeenCalled();
});
