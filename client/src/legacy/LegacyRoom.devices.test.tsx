import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useRoomPanels } from '../meeting/room';
import type { CallView, LegacyHandle } from './adapter';
import { LegacyRoom } from './LegacyRoom';
import { installEffectsFakes } from './cameraEffects.fakes';

// Slice 1: the dock's Camera arrow lists the cameras and a pick reaches the call's sender.
const track = (kind: string, deviceId: string) => ({
  kind, enabled: true, readyState: 'live', onended: null, stop() {}, getSettings: () => ({ deviceId }),
});
const local = {
  getAudioTracks: () => [track('audio', 'mic-1')],
  getVideoTracks: () => [track('video', 'cam-1')],
} as unknown as MediaStream;

const view: CallView = {
  role: 'host', canInvite: false, security: 'verified', epoch: 3, ended: null, mic: true, camera: true,
  people: [{ id: 'me', name: 'Host', isYou: true }], waiting: [], share: null, tiles: [], localStream: local,
};

const getUserMedia = vi.fn(async (c: { video?: { deviceId: { exact: string } } }) => ({
  getAudioTracks: () => [],
  getVideoTracks: () => [track('video', c.video!.deviceId.exact)],
  getTracks: () => [],
}));

beforeEach(() => {
  localStorage.clear();
  getUserMedia.mockClear();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: async () => [
        { kind: 'videoinput', deviceId: 'cam-1', label: 'Front camera', groupId: '' },
        { kind: 'videoinput', deviceId: 'cam-2', label: 'USB camera', groupId: '' },
        { kind: 'audioinput', deviceId: 'default', label: 'Default', groupId: 'g-mic' },
        { kind: 'audioinput', deviceId: 'mic-1', label: 'Built-in mic', groupId: 'g-mic' },
        { kind: 'audioinput', deviceId: 'obs', label: 'OBS-to-Cloche', groupId: 'g-obs' },
      ],
      addEventListener() {},
      removeEventListener() {},
    },
  });
});

function Room({ handle, share = null }: { handle: Partial<LegacyHandle>; share?: CallView['share'] }) {
  const panels = useRoomPanels();
  return (
    <LegacyRoom roomId="demo" view={{ ...view, share }} secretText={null} panels={panels} callRef={createRef<HTMLDivElement>()}
      call={{ current: handle as LegacyHandle }} media={{ cameraId: 'cam-1', micId: 'mic-1' }} />
  );
}

it('the Camera arrow drops down the cameras with the one in use selected, and a pick goes to the call', async () => {
  const replaceLocalTrack = vi.fn(async () => true);
  render(<Room handle={{ replaceLocalTrack }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose a camera' }));
  const field = await screen.findByRole('combobox', { name: 'Camera' });
  await waitFor(() => expect(field.textContent).toMatch(/front camera/i));
  fireEvent.click(field);
  expect(screen.getByRole('option', { name: /front camera/i }).getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('option', { name: /usb camera/i }));
  await waitFor(() => expect(replaceLocalTrack).toHaveBeenCalledTimes(1));
  expect(getUserMedia).toHaveBeenCalledWith({ video: { deviceId: { exact: 'cam-2' } } });
  await waitFor(() => expect(field.textContent).toMatch(/usb camera/i));
  expect(localStorage.getItem('latch.pref.camera')).toBe('cam-2');
});

it('the Camera arrow offers the camera effects under the cameras where the page can process video, and not elsewhere', async () => {
  const { unmount } = render(<Room handle={{ replaceLocalTrack: vi.fn(async () => true) }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose a camera' }));
  await screen.findByRole('combobox', { name: 'Camera' });
  expect(screen.queryByRole('group', { name: 'Camera effects' })).toBeNull();
  unmount();
  installEffectsFakes();
  render(<Room handle={{ replaceLocalTrack: vi.fn(async () => true) }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose a camera' }));
  const effects = await screen.findByRole('group', { name: 'Camera effects' });
  expect(screen.getByRole('switch', { name: 'Blur background' }).getAttribute('aria-checked')).toBe('false');
  expect(effects.querySelectorAll('[role="switch"]')).toHaveLength(5);
  expect(screen.getByRole('radiogroup', { name: 'Follow' })).toBeTruthy();
  vi.unstubAllGlobals();
});

const SHARE: NonNullable<CallView['share']> = {
  pending: false, notes: [], sharing: false, withoutSound: null, windowLine: null, notice: null, refused: null,
};

it('the Share screen arrow offers the tab\'s own sound and the inputs other than the mic in use, and a pick goes to the call', async () => {
  const setShareSound = vi.fn();
  const { rerender } = render(<Room handle={{ setShareSound }} share={SHARE} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose share sound' }));
  const field = await screen.findByRole('combobox', { name: 'Share sound from' });
  expect(field.textContent).toMatch(/the shared tab's own sound/i);
  fireEvent.click(field);
  await waitFor(() => expect(screen.getByRole('option', { name: 'OBS-to-Cloche' })).toBeTruthy());
  // The mic in use, and Default standing for it, would send the voice twice.
  expect(screen.getAllByRole('option').map(option => option.textContent?.replace('✓', '').trim())).toEqual(["The shared tab's own sound", 'OBS-to-Cloche']);
  expect(screen.getByText(/never one that plays this call/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('option', { name: 'OBS-to-Cloche' }));
  expect(setShareSound).toHaveBeenCalledWith('obs');
  rerender(<Room handle={{ setShareSound }} share={{ ...SHARE, soundId: 'obs' }} />);
  expect(screen.getByRole('combobox', { name: 'Share sound from' }).textContent).toMatch(/obs-to-cloche/i);
});

it('the Share screen arrow is absent while guest share is off for this member, and with no share button', () => {
  const { unmount } = render(<Room handle={{}} share={{ ...SHARE, blocked: true }} />);
  expect(screen.queryByRole('button', { name: 'Choose share sound' })).toBeNull();
  unmount();
  render(<Room handle={{}} />);
  expect(screen.queryByRole('button', { name: 'Share screen' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Choose share sound' })).toBeNull();
});
