import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formatRoomSecret, generateRoomSecret } from '../admission';
import { PreJoin } from './PreJoin';
import { FakeGenerator, FakeRenderer, FakeProcessor, cameraFrame, forgetObscura, installEffectsFakes } from './cameraEffects.fakes';

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  constructor(readonly kind: 'audio' | 'video') {}
  stop() { this.readyState = 'ended'; }
  clone() { return new FakeTrack(this.kind); }
  getSettings() { return { deviceId: this.kind === 'audio' ? 'mic-1' : 'cam-1' }; }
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
const getUserMedia = vi.fn(async () => new FakeStream([new FakeTrack('audio'), new FakeTrack('video')]));
const enumerateDevices = vi.fn(async () => [
  { kind: 'videoinput', deviceId: 'cam-1', label: 'Front camera', groupId: '' },
  { kind: 'audioinput', deviceId: 'mic-1', label: 'Built-in mic', groupId: '' },
]);
const SECRET = formatRoomSecret(generateRoomSecret());
const giveName = (name = 'Jo') => fireEvent.change(screen.getByRole('textbox', { name: 'Your name' }), { target: { value: name } });

beforeEach(() => {
  getUserMedia.mockClear();
  forgetObscura();
  // The engine listens for devicechange as it starts (engine.js start).
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia, enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it('the host gets a name field, Pull up a chair and Bring someone in; Pull up a chair waits for a name and hands over the preview stream and the name', async () => {
  const onReady = vi.fn();
  render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={onReady} />);
  const start = await screen.findByRole('button', { name: 'Pull up a chair' });
  await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
  expect(screen.getByRole('button', { name: 'Bring someone in' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Knock' })).toBeNull();
  const name = screen.getByRole('textbox', { name: 'Your name' });
  fireEvent.change(name, { target: { value: '   ' } });
  expect(start.hasAttribute('disabled')).toBe(true);
  fireEvent.change(name, { target: { value: '  Jo ' } });
  await waitFor(() => expect(start.hasAttribute('disabled')).toBe(false));
  expect(screen.queryByRole('textbox', { name: 'Your name' })).toBe(name);
  fireEvent.click(start);
  expect(onReady).toHaveBeenCalledTimes(1);
  const { stream, name: handedName } = onReady.mock.calls[0][0];
  expect(stream).toBe(await getUserMedia.mock.results[0].value);
  expect(handedName).toBe('Jo');
});

it("speaks in the Getting ready board's words, and shows the way in: three steps for a host, four for a guest", async () => {
  const { unmount } = render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={() => {}} />);
  await screen.findByRole('button', { name: 'Pull up a chair' });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('A quick hello to your camera and mic.');
  expect(screen.getByText('The name you actually like. It’s how the room sees you.')).toBeTruthy();
  expect(document.querySelector('blockquote')).toBeNull();
  const hostSteps = within(screen.getByRole('list', { name: 'Your way in' })).getAllByRole('listitem');
  expect(hostSteps.map(s => s.textContent)).toEqual(['Getting ready · step 1 of 3', 'The room', 'Stepped out']);
  expect(hostSteps[0].getAttribute('aria-current')).toBe('step');
  unmount();
  render(<PreJoin role="guest" roomId="demo" secretText={SECRET} onReady={() => {}} />);
  await screen.findByRole('button', { name: 'Knock' });
  expect(within(screen.getByRole('list', { name: 'Your way in' })).getAllByRole('listitem').map(s => s.textContent))
    .toEqual(['Getting ready · step 1 of 4', 'Knocking', 'The room', 'Stepped out']);
});

it('a guest gets a name field and Knock, no Invite, and Knock waits for a non-blank name (M72)', async () => {
  const onReady = vi.fn();
  render(<PreJoin role="guest" roomId="demo" secretText={SECRET} onReady={onReady} />);
  const knock = await screen.findByRole('button', { name: 'Knock' });
  const name = screen.getByRole('textbox', { name: 'Your name' });
  expect(screen.queryByRole('button', { name: 'Bring someone in' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Pull up a chair' })).toBeNull();
  await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
  expect(knock.hasAttribute('disabled')).toBe(true);
  fireEvent.change(name, { target: { value: '   ' } });
  expect(knock.hasAttribute('disabled')).toBe(true);
  fireEvent.click(knock);
  expect(onReady).not.toHaveBeenCalled();
  fireEvent.change(name, { target: { value: '  Ada  ' } });
  await waitFor(() => expect(knock.hasAttribute('disabled')).toBe(false));
  fireEvent.click(knock);
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(onReady.mock.calls[0][0].name).toBe('Ada');
});

it("the host's Invite opens the share popup in its pre-join form: room link and password, no invite link", async () => {
  render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Bring someone in' }));
  const popup = screen.getByRole('dialog', { name: 'Share this room' });
  expect((within(popup).getByRole('textbox', { name: 'Room link' }) as HTMLInputElement).value).toMatch(/\/demo$/);
  expect(within(popup).queryByRole('textbox', { name: 'Invite link' })).toBeNull();
  expect(within(popup).queryByRole('button', { name: 'Rotate Link' })).toBeNull();
});

it('camera and mic start resting; the toggles only enable or disable the track; Settings opens a device dropdown for each and a mic level meter', async () => {
  render(<PreJoin role="guest" roomId="demo" secretText={SECRET} onReady={() => {}} />);
  await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
  const stream: FakeStream = await getUserMedia.mock.results[0].value;
  const camera = await screen.findByRole('button', { name: 'Camera' });
  await waitFor(() => expect(camera.hasAttribute('disabled')).toBe(false));
  expect(camera.getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByLabelText('Camera resting')).toBeTruthy();
  fireEvent.click(camera);
  expect(camera.getAttribute('aria-pressed')).toBe('true');
  expect(stream.getVideoTracks()).toHaveLength(1);
  expect(stream.getVideoTracks()[0].enabled).toBe(true);
  expect(screen.queryByLabelText('Camera resting')).toBeNull();
  fireEvent.click(camera);
  expect(stream.getVideoTracks()[0].enabled).toBe(false);
  expect(screen.getByRole('button', { name: 'Mic' }).getAttribute('aria-pressed')).toBe('false');
  const settings = screen.getByRole('button', { name: 'Camera and mic settings' });
  expect(screen.queryByRole('group', { name: 'Camera' })).toBeNull();
  fireEvent.click(settings);
  expect(settings.getAttribute('aria-expanded')).toBe('true');
  const cameras = await screen.findByRole('group', { name: 'Camera' });
  const cameraField = within(cameras).getByRole('combobox', { name: 'Camera' });
  await waitFor(() => expect(cameraField.textContent).toMatch(/front camera/i));
  fireEvent.click(cameraField);
  expect(cameraField.getAttribute('aria-expanded')).toBe('true');
  expect(within(cameras).getByRole('option', { name: /front camera/i }).getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(cameraField, { key: 'Escape' });
  expect(cameraField.getAttribute('aria-expanded')).toBe('false');
  expect(within(screen.getByRole('group', { name: 'Microphone' })).getByRole('combobox', { name: 'Microphone' }).textContent).toMatch(/built-in mic/i);
  expect(screen.getByRole('switch', { name: 'Reduce background noise' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Test sound' })).toBeTruthy();
  expect(screen.getByRole('meter', { name: /mic level/i })).toBeTruthy();
  // Close folds the panel away and hands focus back to Settings.
  fireEvent.click(within(screen.getByRole('region', { name: 'Camera and mic' })).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('group', { name: 'Camera' })).toBeNull();
  expect(settings.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(settings);
});

it('the effects panel holds the seven effects, all off, and Mirror flips the video that is sent, not only the preview', async () => {
  installEffectsFakes();
  const onReady = vi.fn();
  const { container } = render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={onReady} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Camera effects' }));
  const effects = await screen.findByRole('group', { name: 'Camera effects' });
  const switches = within(effects).getAllByRole('switch');
  expect(switches.map(s => s.getAttribute('aria-label') ?? s.textContent)).toEqual(
    ['Mirror my video', 'Blur background', 'Auto low light', 'Reduce grain', 'Portrait light'],
  );
  expect(switches.every(s => s.getAttribute('aria-checked') === 'false')).toBe(true);
  const follow = within(effects).getByRole('radiogroup', { name: 'Follow' });
  expect(within(follow).getAllByRole('radio').map(r => [r.textContent, r.getAttribute('aria-checked')])).toEqual(
    [['Off', 'true'], ['Me', 'false'], ['Group', 'false']],
  );
  const mirror = within(effects).getByRole('switch', { name: 'Mirror my video' });
  await waitFor(() => expect(mirror.hasAttribute('disabled')).toBe(false));
  // The preview itself is never flipped by the page: what it shows is what is sent.
  expect(container.querySelector('video')!.dataset.mirror).toBeUndefined();
  const stream: FakeStream = await getUserMedia.mock.results[0].value;
  fireEvent.click(mirror);
  await waitFor(() => expect(stream.getVideoTracks()[0]).toBe(FakeGenerator.all.at(-1)));
  expect(mirror.getAttribute('aria-checked')).toBe('true');
  FakeProcessor.all.at(-1)!.push(cameraFrame(1));
  await waitFor(() => expect(FakeRenderer.all.at(-1)?.renders.at(-1)).toMatchObject({ mirror: true }));
  fireEvent.click(within(follow).getByRole('radio', { name: 'Group' }));
  expect(within(follow).getByRole('radio', { name: 'Group' }).getAttribute('aria-checked')).toBe('true');
  giveName();
  fireEvent.click(screen.getByRole('button', { name: 'Pull up a chair' }));
  const handed = onReady.mock.calls[0][0];
  expect(handed.effects).toMatchObject({ mirror: true, follow: 'group', blur: false });
  expect(handed.pipeline?.track).toBe(FakeGenerator.all.at(-1));
});

it('a refused camera or mic shows the fix steps and Try again in place, and never hands off (M77)', async () => {
  getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
  const onReady = vi.fn();
  const { container } = render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={onReady} />);
  await waitFor(() => expect(container.querySelector('[data-prejoin="blocked"]')).toBeTruthy());
  const blocked = container.querySelector<HTMLElement>('[data-prejoin="blocked"]')!;
  expect(within(blocked).getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Pull up a chair' })?.hasAttribute('disabled') ?? true).toBe(true);
  fireEvent.click(within(blocked).getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(container.querySelector('[data-prejoin="blocked"]')).toBeNull());
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  expect(onReady).not.toHaveBeenCalled();
});

it('Blur can be chosen only where the browser can process video in the page (M82)', async () => {
  const { unmount } = render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={() => {}} />);
  const start = await screen.findByRole('button', { name: 'Pull up a chair' });
  giveName();
  await waitFor(() => expect(start.hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Camera effects' }));
  expect(screen.getByRole('switch', { name: 'Blur background' }).hasAttribute('disabled')).toBe(true);
  unmount();
  installEffectsFakes();
  render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Camera effects' }));
  const blur = screen.getByRole('switch', { name: 'Blur background' });
  await waitFor(() => expect(blur.hasAttribute('disabled')).toBe(false));
  expect(screen.getByText('A little scene, soon.')).toBeTruthy();
});

it('Blur background turns blur on and off, and Pull up a chair hands the call the processed track, once (M83, R3)', async () => {
  installEffectsFakes();
  const onReady = vi.fn();
  render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={onReady} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Camera effects' }));
  const blur = screen.getByRole('switch', { name: 'Blur background' });
  await waitFor(() => expect(blur.hasAttribute('disabled')).toBe(false));
  const stream: FakeStream = await getUserMedia.mock.results[0].value;
  const [camera] = stream.getVideoTracks();
  expect(blur.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(blur);
  await waitFor(() => expect(blur.getAttribute('aria-checked')).toBe('true'));
  expect(stream.getVideoTracks()[0]).toBe(FakeGenerator.all.at(-1));
  fireEvent.click(blur);
  await waitFor(() => expect(blur.getAttribute('aria-checked')).toBe('false'));
  expect(stream.getVideoTracks()).toEqual([camera]);
  fireEvent.click(blur);
  await waitFor(() => expect(blur.getAttribute('aria-checked')).toBe('true'));
  giveName();
  fireEvent.click(screen.getByRole('button', { name: 'Pull up a chair' }));
  expect(onReady).toHaveBeenCalledTimes(1);
  const handed: FakeStream = onReady.mock.calls[0][0].stream;
  expect(handed).toBe(stream);
  expect(handed.getVideoTracks()).toHaveLength(1);
  expect(handed.getVideoTracks()[0]).toBe(FakeGenerator.all.at(-1));
  expect(FakeGenerator.all).toHaveLength(2);
});

it('says nothing about privacy before the room: no shield and no promise line in the header, and no Start (design/BRAND.md §5, §14)', async () => {
  const { container } = render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={vi.fn()} />);
  await screen.findByRole('button', { name: 'Pull up a chair' });
  const header = container.querySelector('.pj-head')!;
  expect(header.querySelectorAll('svg path[d^="M12 3l7 3v5"]')).toHaveLength(0);
  expect(container.textContent).not.toMatch(/Private media|Plain boundaries/);
  expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Motion' })).toBeTruthy();
});

it('only the host may name the room; the name comes apart from the media, cleaned, so it never reaches the call (room redesign R2)', async () => {
  const onReady = vi.fn();
  const { unmount } = render(<PreJoin role="guest" roomId="demo" secretText={SECRET} onReady={onReady} />);
  await screen.findByRole('button', { name: 'Knock' });
  expect(screen.queryByRole('textbox', { name: /name the room/i })).toBeNull();
  unmount();
  render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={onReady} />);
  const start = await screen.findByRole('button', { name: 'Pull up a chair' });
  await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
  const field = screen.getByRole('textbox', { name: /name the room/i });
  expect(field.getAttribute('maxLength')).toBe('60');
  fireEvent.change(field, { target: { value: 'Late night letters' } });
  giveName();
  await waitFor(() => expect(start.hasAttribute('disabled')).toBe(false));
  fireEvent.click(start);
  const [media, extras] = onReady.mock.calls[0];
  expect(extras).toEqual({ roomName: 'Late night letters' });
  expect(JSON.stringify(Object.values(media).filter(v => typeof v === 'string'))).not.toContain('Late night');
});

it('the preview is labelled with the name typed below it, and "You" while the box is blank', async () => {
  render(<PreJoin role="host" roomId="demo" secretText={SECRET} onReady={vi.fn()} />);
  await screen.findByRole('button', { name: 'Pull up a chair' });
  const label = () => document.querySelector('.pj-you')!.textContent;
  expect(label()).toBe('You');
  giveName('  Theo ');
  expect(label()).toBe('Theo');
  giveName('   ');
  expect(label()).toBe('You');
});
