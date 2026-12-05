import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useLayoutStore } from './layoutStore';
import { VideoTile } from './VideoTile';
import { initialOf, seatToneFor } from './seatInitial';
import type { LayoutParticipantTile } from './types';

const makeTile = (overrides: Partial<LayoutParticipantTile> = {}): LayoutParticipantTile => ({
  id: 'ada',
  name: 'Ada',
  stream: {} as MediaStream,
  isLocal: false,
  isScreen: false,
  videoEnabled: true,
  audioEnabled: false,
  speaking: true,
  ...overrides,
});

beforeEach(() => {
  useLayoutStore.getState().reset();
});

/** Every tile tool sits behind the one round "more" button (owner, 2026-11-21). */
const openMenu = (name = 'Ada') => fireEvent.click(screen.getByRole('button', { name: `Options for ${name} camera` }));

it('binds the stream and exposes name, mute, and speaking chrome', () => {
  const stream = {} as MediaStream;
  const tile = makeTile({ stream, isLocal: true });

  render(<VideoTile {...tile} />);

  const video = screen.getByLabelText('Ada video') as HTMLVideoElement;
  expect(video.srcObject).toBe(stream);
  expect(video.autoplay).toBe(true);
  expect(video.playsInline).toBe(true);
  expect(video.muted).toBe(true);
  expect(screen.getByText('Ada')).toBeTruthy();
  expect(screen.getByRole('img', { name: 'Muted' })).toBeTruthy();
  expect(screen.getByText('Speaking')).toBeTruthy();
});

it('a resting camera shows that person’s initial on a disc, in the same tone every time', () => {
  const { container, unmount } = render(<VideoTile {...makeTile({ name: 'Grace Hopper', videoEnabled: false, stream: null })} />);

  const disc = container.querySelector('.cloche-tile-still .cloche-tile-initial') as HTMLElement;
  expect(disc.textContent).toBe('G');
  expect(disc.getAttribute('aria-hidden')).toBe('true');
  expect(disc.dataset.tone).toBe(seatToneFor('ada', false));
  expect(container.querySelector('.cloche-tile-still img')).toBeNull();
  expect(screen.getByText('Camera resting')).toBeTruthy();
  expect(container.querySelector('video')).toBeNull();
  unmount();
  expect(seatToneFor('ada', false)).toBe(seatToneFor('ada', false));
  expect(['pistachio', 'limoncello', 'mousse']).toContain(seatToneFor('ada', false));
  expect(seatToneFor('ada', true)).toBe('tangerine');
  expect([initialOf('  élodie'), initialOf(''), initialOf('😀 Sam')]).toEqual(['É', '', '😀']);
});

it('revised R4: the name, role and mic sit on the placemat above the picture', () => {
  const { container } = render(<VideoTile {...makeTile({ role: 'cohost' })} />);
  const label = container.querySelector('.cloche-tile-label')!;
  const picture = container.querySelector('.cloche-tile-picture')!;
  expect(label.textContent).toContain('Co-host');
  expect(label.textContent).toContain('Ada');
  expect(label.querySelector('[aria-label="Muted"]')).not.toBeNull();
  expect(picture.contains(screen.getByLabelText('Ada video'))).toBe(true);
  expect(label.compareDocumentPosition(picture) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('revised R4: the active speaker gets the ring', () => {
  const { container } = render(<VideoTile {...makeTile({ speaking: false })} />);
  expect(container.querySelector('[data-speaking]')).toBeNull();
  act(() => useLayoutStore.getState().setActiveSpeaker('ada', 1));
  expect(container.querySelector('[data-speaking]')).not.toBeNull();
});

it('revised R6: no tools at all when you are alone', () => {
  render(<VideoTile {...makeTile()} alone onPin={vi.fn()} onSpotlight={vi.fn()} onChat={vi.fn()} menuActions={[{ id: 'mute', label: 'Mute', onSelect: vi.fn() }]} />);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
});

it('revised R6: Hide hides the video on this device only, and Show brings it back', () => {
  const { container } = render(<VideoTile {...makeTile({ speaking: false })} onPin={vi.fn()} />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Hide Ada' }));
  expect(useLayoutStore.getState().hiddenIds).toEqual(['ada']);
  expect(container.querySelector('video')).toBeNull();
  expect(screen.getByText('Hidden on your screen')).toBeTruthy();
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Show Ada' }));
  expect(useLayoutStore.getState().hiddenIds).toEqual([]);
  expect(container.querySelector('video')).not.toBeNull();
});

it('direct chats: Chat opens a private chat with that person, and is not offered on your own tile', () => {
  const onChat = vi.fn();
  const { unmount } = render(<VideoTile {...makeTile()} onChat={onChat} />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Chat with Ada privately' }));
  expect(onChat).toHaveBeenCalledExactlyOnceWith('ada');
  unmount();
  render(<VideoTile {...makeTile({ isLocal: true })} onChat={onChat} />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: /privately/ })).toBeNull();
});

it('offers caller-supplied camera actions and returns focus on Escape', () => {
  const hide = vi.fn();
  render(<VideoTile {...makeTile()} menuActions={[{ id: 'hide', label: 'Hide', onSelect: hide }]} />);
  const trigger = screen.getByRole('button', { name: 'Options for Ada camera' });
  fireEvent.click(trigger);
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Hide' }));
  expect(hide).toHaveBeenCalledOnce();
  expect(screen.queryByRole('menu')).toBeNull();
});

it('puts a space between the name and the local suffix', () => {
  const { unmount } = render(<VideoTile {...makeTile({ name: 'Ada', isLocal: true })} />);
  expect(screen.getByText('Ada').parentElement?.textContent).toBe('Ada (You)');
  unmount();

  render(<VideoTile {...makeTile({ name: 'Ada', isLocal: false })} />);
  expect(screen.getByText('Ada').parentElement?.textContent).toBe('Ada');
});

// F9 (artifacts/ux03-review-9873728/F9-handoff-ux01-rev2.md): the tile says which op it means.
it('F9: a spotlit tile asks to remove that person, never to clear or add', () => {
  const onSpotlight = vi.fn();
  render(<VideoTile {...makeTile()} spotlighted onSpotlight={onSpotlight} />);

  openMenu();
  const button = screen.getByRole('menuitemcheckbox', { name: 'Spotlight Ada' });
  expect(button.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(button);
  expect(onSpotlight.mock.calls).toEqual([['ada', false]]);
});

it('F9: a tile that is not spotlit asks to add that person, with a fixed name', () => {
  const onSpotlight = vi.fn();
  render(<VideoTile {...makeTile()} onSpotlight={onSpotlight} />);

  openMenu();
  const button = screen.getByRole('menuitemcheckbox', { name: 'Spotlight Ada' });
  expect(button.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(button);
  expect(onSpotlight.mock.calls).toEqual([['ada', true]]);
});

it('F9/D3: a tile without onSpotlight has no spotlight button, even when spotlit', () => {
  render(<VideoTile {...makeTile()} spotlighted onPin={vi.fn()} />);

  openMenu();
  expect(screen.queryByRole('menuitemcheckbox', { name: /Spotlight/ })).toBeNull();
  expect(screen.getByRole('menuitemcheckbox', { name: 'Pin Ada' })).toBeTruthy();
});

it('M36: a tile with no source renders no <video>, only the name card', () => {
  const { container } = render(<VideoTile {...makeTile({ stream: null, videoEnabled: true })} />);

  expect(container.querySelector('video')).toBeNull();
  expect(screen.getByText('Camera unavailable')).toBeTruthy();
});

it('a pinned person carries a pin cutout beside their name that unpins them', () => {
  const onPin = vi.fn();
  const { container, rerender } = render(<VideoTile {...makeTile()} onPin={onPin} />);
  expect(screen.queryByRole('button', { name: 'Unpin Ada' })).toBeNull();

  rerender(<VideoTile {...makeTile()} pinned onPin={onPin} />);
  const unpin = screen.getByRole('button', { name: 'Unpin Ada' });
  expect(container.querySelector('.cloche-tile-label')!.contains(unpin)).toBe(true);
  expect(unpin.className).toBe('cloche-tile-pinned');
  expect(unpin.querySelector('svg')).toBeTruthy();
  fireEvent.click(unpin);
  expect(onPin.mock.calls).toEqual([['ada']]);
});

it('no pin cutout when you are alone or on a screen tile', () => {
  const { rerender } = render(<VideoTile {...makeTile()} pinned alone onPin={vi.fn()} />);
  expect(screen.queryByRole('button', { name: 'Unpin Ada' })).toBeNull();
  rerender(<VideoTile {...makeTile({ isScreen: true })} pinned onPin={vi.fn()} />);
  expect(screen.queryByRole('button', { name: 'Unpin Ada' })).toBeNull();
});

it('owner 2026-11-21: one round "more" button holds every tool, for a guest and for the host', () => {
  const { unmount } = render(<VideoTile {...makeTile({ speaking: false })} onPin={vi.fn()} onChat={vi.fn()} />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  openMenu();
  expect(screen.getAllByRole('menuitemcheckbox').map((item) => item.textContent)).toEqual(['Pin']);
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Chat', 'Hide on my screen']);
  unmount();

  render(<VideoTile {...makeTile({ speaking: false })} pinned onPin={vi.fn()} onChat={vi.fn()} onSpotlight={vi.fn()} menuActions={[{ id: 'mute', label: 'Mute', onSelect: vi.fn() }]} />);
  // The pin cutout beside the name, and the more button.
  expect(screen.getAllByRole('button')).toHaveLength(2);
  openMenu();
  const items = [...screen.getByRole('menu').querySelectorAll('[role^="menuitem"]')];
  expect(items.map((item) => item.textContent)).toEqual(['Unpin', 'Chat', 'Hide on my screen', 'Spotlight', 'Mute']);
});

it('a share tile takes the shared video\'s own shape, clamped, and follows a resize; a camera tile does not', () => {
  const { rerender } = render(<VideoTile {...makeTile({ id: 'ada.share', name: "Ada's screen", isScreen: true })} />);
  const tile = screen.getByTestId('video-tile-ada.share');
  const video = screen.getByLabelText("Ada's screen video") as HTMLVideoElement;
  expect(tile.style.getPropertyValue('--share-aspect')).toBe('');
  const size = (width: number, height: number) => {
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: width });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: height });
    act(() => { video.dispatchEvent(new Event('resize')); });
  };
  size(1024, 768);
  expect(tile.style.getPropertyValue('--share-aspect')).toBe('1.3333');
  size(600, 1000); // a window made narrow and tall
  expect(tile.style.getPropertyValue('--share-aspect')).toBe('0.6000');
  size(400, 1600); // past the narrowest shape a frame follows
  expect(tile.style.getPropertyValue('--share-aspect')).toBe('0.5000');
  size(3840, 1080);
  expect(tile.style.getPropertyValue('--share-aspect')).toBe('2.4000');

  rerender(<VideoTile {...makeTile()} />);
  const camera = screen.getByTestId('video-tile-ada');
  const face = screen.getByLabelText('Ada video') as HTMLVideoElement;
  Object.defineProperty(face, 'videoWidth', { configurable: true, value: 1024 });
  Object.defineProperty(face, 'videoHeight', { configurable: true, value: 768 });
  act(() => { face.dispatchEvent(new Event('resize')); });
  expect(camera.style.getPropertyValue('--share-aspect')).toBe('');
});

it('MW-1: a plain copy (the float window) has no tools at all and is always muted', () => {
  useLayoutStore.getState().pinParticipant('ada');
  const { container } = render(<VideoTile {...makeTile()} plain pinned onPin={vi.fn()} onChat={vi.fn()} onSpotlight={vi.fn()} menuActions={[{ id: 'mute', label: 'Mute', onSelect: vi.fn() }]} />);
  expect(container.querySelector('.cloche-tile-tools')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect((container.querySelector('video') as HTMLVideoElement).muted).toBe(true);
  expect(container.querySelector('[data-speaking]')).not.toBeNull();
});
