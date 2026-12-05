import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLayoutStore } from '../layout/layoutStore';
import type { LayoutParticipantTile } from '../layout/types';
import type { LayoutFeed } from '../layout/MeetingLayoutBridge';
import { FLOAT_MAX_TILES, FloatWindow, canFloat, floatTiles, useFloatWindow, withFloatedFirst, withoutFloated } from './FloatWindow';

const tile = (id: string, overrides: Partial<LayoutParticipantTile> = {}): LayoutParticipantTile => ({
  id,
  name: id.toUpperCase(),
  stream: {} as MediaStream,
  isLocal: false,
  isScreen: false,
  videoEnabled: true,
  audioEnabled: null,
  speaking: false,
  ...overrides,
});

const PEOPLE = [
  tile('me', { isLocal: true, name: 'Me' }),
  tile('ada'),
  tile('bo'),
  tile('cy'),
  tile('di'),
  tile('ed'),
];
const feedOf = (tiles: LayoutParticipantTile[]): LayoutFeed => {
  const screens = tiles.filter(t => t.isScreen).slice(0, 1);
  return { tiles, screens, screen: screens[0] ?? null };
};

/** A Document Picture-in-Picture window: a real document and real window events. */
function fakePictureInPicture(refuse = false) {
  const target = document.implementation.createHTMLDocument('float');
  const pip = Object.assign(new EventTarget(), {
    document: target,
    closed: false,
    focus: vi.fn(),
    close: vi.fn(() => { pip.closed = true; }),
  });
  const requestWindow = vi.fn(async () => {
    if (refuse) throw new DOMException('No user activation', 'NotAllowedError');
    return pip as unknown as Window;
  });
  vi.stubGlobal('documentPictureInPicture', { requestWindow });
  return { target, pip, requestWindow };
}

function Room({ tiles = PEOPLE, onMic = vi.fn(), onCamera = vi.fn() }: { tiles?: LayoutParticipantTile[]; onMic?: () => void; onCamera?: () => void }) {
  const host = useFloatWindow();
  const activeSpeakerId = useLayoutStore(state => state.activeSpeakerId);
  const floated = host.open ? floatTiles(feedOf(tiles), activeSpeakerId) : [];
  return (
    <>
      <div className="latch-room" data-latch-theme="consumer" data-theme="dark" data-motion="reduce">
        <button type="button" onClick={host.toggle}>Float the room</button>
        {host.blocked ? <p role="status">Refused</p> : null}
        <FloatWindow host={host} tiles={floated} mic camera={false} onToggleMic={onMic} onToggleCamera={onCamera} />
      </div>
    </>
  );
}

const press = async (element: Element) => {
  await act(async () => { fireEvent.click(element); });
};
const floatButton = () => screen.getByRole('button', { name: 'Float the room' });
const tileIds = (doc: Document) =>
  [...doc.querySelectorAll('[data-testid^="video-tile-"]')].map(node => node.getAttribute('data-testid')!.slice('video-tile-'.length));

beforeEach(() => {
  useLayoutStore.getState().reset();
  useLayoutStore.getState().setActiveSpeaker('cy', 1);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('floats only where the browser has Document Picture-in-Picture', () => {
  expect(canFloat()).toBe(false);
  fakePictureInPicture();
  expect(canFloat()).toBe(true);
});

it('takes people from the whole room, the active speaker first, at most three', () => {
  const people = floatTiles(feedOf(PEOPLE), 'di');
  expect(people.map(person => person.id)).toEqual(['di', 'ada', 'bo']);
  expect(people).toHaveLength(FLOAT_MAX_TILES);
  expect(floatTiles(feedOf(PEOPLE), null).map(person => person.id)).toEqual(['ada', 'bo', 'cy']);
  // With nobody else here, your own picture.
  expect(floatTiles(feedOf([PEOPLE[0]]), null).map(person => person.id)).toEqual(['me']);
});

it('takes a share first, with the person speaking beside it; never your own share', () => {
  const room = [...PEOPLE, tile('ada.share', { isScreen: true }), tile('bo.share', { isScreen: true }), tile('me.share', { isLocal: true, isScreen: true })];
  expect(floatTiles(feedOf(room), 'cy').map(t => t.id)).toEqual(['ada.share', 'cy']);
  // The share the room was asked to show, of two.
  expect(floatTiles(feedOf(room), 'cy', 'bo.share').map(t => t.id)).toEqual(['bo.share', 'cy']);
  expect(floatTiles(feedOf([PEOPLE[0], tile('me.share', { isLocal: true, isScreen: true })]), null).map(t => t.id)).toEqual(['me']);
});

it('leaves floated tiles out of the room, and asks the bridge for them first', () => {
  const room = [...PEOPLE, tile('ada.share', { isScreen: true }), tile('bo.share', { isScreen: true })];
  const floated = floatTiles(feedOf(room), 'cy');
  const left = withoutFloated(feedOf(room), floated);
  expect(left.tiles.map(t => t.id)).toEqual(['me', 'ada', 'bo', 'di', 'ed', 'bo.share']);
  // The floated share's stage goes to the other share.
  expect(left.screen?.id).toBe('bo.share');
  expect(withoutFloated(feedOf(room), [])).toEqual(feedOf(room));
  expect(withFloatedFirst(['bo', 'cy', 'ada.share', 'di'], floated)).toEqual(['ada.share', 'cy', 'bo', 'di']);
  const shown = ['bo'];
  expect(withFloatedFirst(shown, [])).toBe(shown);
});

it('opens a float window in the room\'s theme, with the people it took', async () => {
  const { target, requestWindow } = fakePictureInPicture();
  render(<Room />);
  await press(floatButton());

  expect(requestWindow).toHaveBeenCalledWith({ width: 360, height: 240 });
  expect(target.documentElement.dataset).toMatchObject({ theme: 'dark', motion: 'reduce', latchTheme: 'consumer' });
  expect(target.querySelector('base')).toBeNull();
  expect(target.querySelector('.latch-room.cloche-float-window .cloche-float-mount')).not.toBeNull();
  expect(tileIds(target)).toEqual(['cy', 'ada', 'bo']);
  // The speaker's placemat carries the gold foil, from the same store as the room.
  expect(target.querySelector('[data-testid="video-tile-cy"]')?.hasAttribute('data-speaking')).toBe(true);
  // No tile menu, and every picture muted: the call's audio stays in the room tab.
  expect(target.querySelector('.cloche-tile-tools')).toBeNull();
  expect([...target.querySelectorAll('video')].every(video => video.muted)).toBe(true);
});

it('lays a share out large, its speaker beside it, and goes back to the people when it ends', async () => {
  const { target } = fakePictureInPicture();
  const { rerender } = render(<Room tiles={[...PEOPLE, tile('ada.share', { isScreen: true })]} />);
  await press(floatButton());
  expect(tileIds(target)).toEqual(['ada.share', 'cy']);
  expect(target.querySelector('.cloche-float-mat')?.hasAttribute('data-share')).toBe(true);
  expect(target.querySelector('[data-testid="video-tile-ada.share"]')?.parentElement?.hasAttribute('data-screen')).toBe(true);
  rerender(<Room tiles={PEOPLE} />);
  expect(tileIds(target)).toEqual(['cy', 'ada', 'bo']);
  expect(target.querySelector('.cloche-float-mat')?.hasAttribute('data-share')).toBe(false);
});

it('follows a new speaker while it is open', async () => {
  const { target } = fakePictureInPicture();
  render(<Room />);
  await press(floatButton());
  act(() => {
    useLayoutStore.getState().setActiveSpeaker('di', 1);
  });
  expect(tileIds(target)[0]).toBe('di');
  expect(target.querySelector('[data-testid="video-tile-di"]')?.hasAttribute('data-speaking')).toBe(true);
});

it('works the mic and camera with the dock\'s handlers', async () => {
  const { target } = fakePictureInPicture();
  const onMic = vi.fn();
  const onCamera = vi.fn();
  render(<Room onMic={onMic} onCamera={onCamera} />);
  await press(floatButton());
  const mic = target.querySelector<HTMLButtonElement>('[aria-label="Mic"]')!;
  const camera = target.querySelector<HTMLButtonElement>('[aria-label="Camera"]')!;
  expect(mic.getAttribute('aria-pressed')).toBe('true');
  expect(camera.className).toContain('latch-dock-button--resting');
  act(() => mic.click());
  act(() => camera.click());
  expect(onMic).toHaveBeenCalledTimes(1);
  expect(onCamera).toHaveBeenCalledTimes(1);
});

it('a second press closes it, bringing the mount and focus home', async () => {
  const { target, pip, requestWindow } = fakePictureInPicture();
  const { container } = render(<Room />);
  floatButton().focus();
  await press(floatButton());
  await press(floatButton());
  expect(requestWindow).toHaveBeenCalledTimes(1);
  expect(pip.close).toHaveBeenCalledTimes(1);
  expect(target.querySelector('.cloche-float')).toBeNull();
  expect(container.querySelector('.cloche-float-anchor > .cloche-float-mount')).not.toBeNull();
  expect(document.activeElement).toBe(floatButton());
});

it('Back to the room focuses the room tab and closes the window', async () => {
  const { target, pip } = fakePictureInPicture();
  const focus = vi.spyOn(window, 'focus').mockImplementation(() => {});
  render(<Room />);
  await press(floatButton());
  act(() => target.querySelector<HTMLButtonElement>('[aria-label="Back to the room"]')!.click());
  expect(focus).toHaveBeenCalled();
  expect(pip.close).toHaveBeenCalledTimes(1);
  expect(target.querySelector('.cloche-float')).toBeNull();
});

it('Escape in the window closes it', async () => {
  const { target, pip } = fakePictureInPicture();
  render(<Room />);
  await press(floatButton());
  act(() => { pip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })); });
  expect(pip.close).toHaveBeenCalledTimes(1);
  expect(target.querySelector('.cloche-float')).toBeNull();
});

it('comes home when the person closes the window (pagehide)', async () => {
  const { target, pip } = fakePictureInPicture();
  const { container } = render(<Room />);
  await press(floatButton());
  act(() => { pip.dispatchEvent(new Event('pagehide')); });
  expect(target.querySelector('.cloche-float')).toBeNull();
  expect(container.querySelector('.cloche-float-anchor > .cloche-float-mount')).not.toBeNull();
});

it('closes with the room tab (pagehide)', async () => {
  const { pip } = fakePictureInPicture();
  render(<Room />);
  await press(floatButton());
  act(() => { window.dispatchEvent(new Event('pagehide')); });
  expect(pip.close).toHaveBeenCalled();
});

it('closes with the room: leaving, removal and the end all unmount it', async () => {
  const { target, pip } = fakePictureInPicture();
  const { unmount } = render(<Room />);
  await press(floatButton());
  expect(target.querySelector('.cloche-float')).not.toBeNull();
  unmount();
  expect(pip.close).toHaveBeenCalled();
});

it('a refused window leaves the room as it was and says so', async () => {
  fakePictureInPicture(true);
  const { container } = render(<Room />);
  await press(floatButton());
  expect(screen.getByRole('status').textContent).toBe('Refused');
  expect(container.querySelector('.cloche-float-anchor > .cloche-float-mount')).not.toBeNull();
});

it('stores nothing on the device', async () => {
  fakePictureInPicture();
  const keys = () => [Object.keys(localStorage), Object.keys(sessionStorage)];
  const before = keys();
  render(<Room />);
  await press(floatButton());
  await press(floatButton());
  expect(keys()).toEqual(before);
});
