import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { LayoutControls, LayoutMenu, PinSettings } from './LayoutControls';
import { useLayoutStore } from './layoutStore';
import type { LayoutParticipantTile } from './types';

const tiles: LayoutParticipantTile[] = [
  {
    id: 'pinned',
    name: 'Pinned Person',
    stream: null,
    isLocal: false,
    isScreen: false,
    videoEnabled: false,
    audioEnabled: true,
    speaking: false,
  },
  {
    id: 'spotlit',
    name: 'Spotlit Person',
    stream: null,
    isLocal: false,
    isScreen: false,
    videoEnabled: false,
    audioEnabled: true,
    speaking: false,
  },
];

beforeEach(() => {
  useLayoutStore.getState().reset();
});

it('uses tile names and only offers spotlight clearing to a host', () => {
  const onClearSpotlight = vi.fn();
  useLayoutStore.getState().pinParticipant('pinned');
  useLayoutStore.getState().applySpotlight({ ids: ['spotlit'], seq: 1 });

  render(<LayoutControls isHost tiles={tiles} onClearSpotlight={onClearSpotlight} />);

  // A pin shows on the person's own placemat, never as a chip in the strip.
  expect(screen.queryByText('Pinned Person')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Unpin Pinned Person' })).toBeNull();
  expect(screen.getByText('Spotlit Person')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Clear spotlight' }));
  expect(onClearSpotlight).toHaveBeenCalledOnce();
});

it('does not import or infer host state from presence', () => {
  useLayoutStore.getState().applySpotlight({ ids: ['spotlit'], seq: 1 });
  render(<LayoutControls isHost={false} tiles={tiles} />);

  expect(screen.queryByRole('button', { name: 'Clear spotlight' })).toBeNull();
  expect(screen.getByRole('toolbar', { name: 'Pins and spotlight' })).toBeTruthy();
});

it('never offers spotlight clearing to a non-host, even with a handler', () => {
  const onClearSpotlight = vi.fn();
  useLayoutStore.getState().applySpotlight({ ids: ['spotlit'], seq: 1 });
  render(<LayoutControls isHost={false} tiles={tiles} onClearSpotlight={onClearSpotlight} />);

  expect(screen.getByText('Spotlit Person')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Clear spotlight' })).toBeNull();
  expect(onClearSpotlight).not.toHaveBeenCalled();
});

it('C2 RT4: the host turns the room-wide multi-pin toggle off; the spotlight chip is marked', () => {
  const onMultiPinAll = vi.fn();
  useLayoutStore.getState().applySpotlight({ ids: ['spotlit'], seq: 1 });
  render(<><LayoutControls isHost tiles={tiles} /><PinSettings isHost tiles={tiles} onMultiPinAll={onMultiPinAll} /></>);

  const toggle = screen.getByRole('checkbox', { name: 'Everyone can pin up to 9' }) as HTMLInputElement;
  expect(toggle.checked).toBe(true);
  fireEvent.click(toggle);
  expect(onMultiPinAll).toHaveBeenCalledOnce();
  expect(onMultiPinAll).toHaveBeenCalledWith(false);
  expect(screen.getByTestId('spotlight-chip')).toBeTruthy();
});

it('C2 RT4: a guest never sees the multi-pin toggle, even with a handler', () => {
  const onMultiPinAll = vi.fn();
  render(<PinSettings isHost={false} tiles={tiles} onMultiPinAll={onMultiPinAll} />);

  expect(screen.queryByRole('checkbox', { name: 'Everyone can pin up to 9' })).toBeNull();
  expect(onMultiPinAll).not.toHaveBeenCalled();
});

const person = (id: string, name: string, isLocal = false): LayoutParticipantTile => ({
  id,
  name,
  stream: null,
  isLocal,
  isScreen: false,
  videoEnabled: false,
  audioEnabled: true,
  speaking: false,
});
const room = [person('me', 'Host', true), person('g1', 'Grace'), person('g2', 'Hal')];

it('C2 RT5 (6b): while the toggle is off, the host grants and revokes multi-pin per person', () => {
  const onGrantMultiPin = vi.fn();
  useLayoutStore.getState().setMultiPin({ all: false });
  render(<PinSettings isHost tiles={room} grants={['g1']} onGrantMultiPin={onGrantMultiPin} />);

  fireEvent.click(screen.getByRole('button', { name: 'Who can pin up to 9' }));
  const grace = screen.getByRole('checkbox', { name: 'Grace can pin up to 9' }) as HTMLInputElement;
  const hal = screen.getByRole('checkbox', { name: 'Hal can pin up to 9' }) as HTMLInputElement;
  expect(grace.checked).toBe(true);
  expect(hal.checked).toBe(false);
  expect(screen.queryByRole('checkbox', { name: 'Host can pin up to 9' })).toBeNull();

  fireEvent.click(hal);
  expect(onGrantMultiPin).toHaveBeenLastCalledWith('g2', true);
  fireEvent.click(grace);
  expect(onGrantMultiPin).toHaveBeenLastCalledWith('g1', false);
  expect(onGrantMultiPin).toHaveBeenCalledTimes(2);
});

it('C2 RT5 (6b): no grant list while everyone can already pin 9', () => {
  render(<PinSettings isHost tiles={room} grants={['g1']} onGrantMultiPin={vi.fn()} />);

  expect(useLayoutStore.getState().multiPin.all).toBe(true);
  expect(screen.queryByRole('button', { name: 'Who can pin up to 9' })).toBeNull();
});

it('C2 RT5 (6b): a guest never sees the grant list, even with grants and a handler', () => {
  const onGrantMultiPin = vi.fn();
  useLayoutStore.getState().setMultiPin({ all: false });
  render(<PinSettings isHost={false} tiles={room} grants={['g1']} onGrantMultiPin={onGrantMultiPin} />);

  expect(screen.queryByRole('button', { name: 'Who can pin up to 9' })).toBeNull();
  expect(onGrantMultiPin).not.toHaveBeenCalled();
});

const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
const menu = () => within(screen.getByRole('group', { name: 'Layout' }));

it('the header Layout menu switches the view', () => {
  render(<LayoutMenu />);
  expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull();
  openMenu();
  expect(screen.getByRole('button', { name: 'Layout' }).getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(menu().getByRole('button', { name: 'Speaker view' }));
  expect(useLayoutStore.getState().mode).toBe('speaker');
  expect(menu().getByRole('button', { name: 'Speaker view' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(menu().getByRole('button', { name: 'Multi-speaker view' }));
  expect(useLayoutStore.getState().mode).toBe('multi-speaker');
  fireEvent.click(menu().getByRole('button', { name: 'Dynamic view' }));
  expect(useLayoutStore.getState().mode).toBe('dynamic');
});

it('offers Reset order after a move and shows when visibility filters are enabled', () => {
  render(<LayoutMenu />);
  openMenu();
  expect(menu().queryByRole('button', { name: 'Reset order' })).toBeNull();
  fireEvent.click(menu().getByRole('button', { name: 'Alphabetical' }));
  act(() => useLayoutStore.getState().reorderTiles(['a', 'b'], 'b', 'a'));
  fireEvent.click(menu().getByRole('button', { name: 'Reset order' }));
  expect(menu().queryByRole('button', { name: 'Reset order' })).toBeNull();
  expect(menu().getByRole('button', { name: 'Alphabetical' }).getAttribute('aria-pressed')).toBe('true');
  for (const name of ['Hide self', 'Hide audio-only']) {
    const toggle = menu().getByRole('button', { name });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  }
});

it('room redesign R7: the screen share view waits until somebody shares; share choices only in it', () => {
  const { rerender } = render(<LayoutMenu />);
  openMenu();
  const share = () => menu().getByRole('button', { name: 'Screen share view' }) as HTMLButtonElement;
  expect(menu().queryByRole('button', { name: 'Screen share view' })).toBeNull();
  expect(screen.queryByRole('group', { name: 'Presentation mode' })).toBeNull();
  act(() => useLayoutStore.getState().setScreenShareOwner('g1'));
  rerender(<LayoutMenu />);
  expect(share().disabled).toBe(false);
  expect(useLayoutStore.getState().mode).toBe('content');
  fireEvent.click(menu().getByRole('button', { name: 'Gallery view' }));
  expect(screen.queryByRole('group', { name: 'Presentation mode' })).toBeNull();
  fireEvent.click(share());
  expect(useLayoutStore.getState().mode).toBe('content');
});

it('in the screen share view: presentation mode, Swap stage, and with two shares which to show', () => {
  act(() => useLayoutStore.getState().setScreenShareOwner('a'));
  const shares = [{ id: 'a.share', name: "Ada's screen" }, { id: 'b.share', name: "Bo's screen" }];
  const { rerender } = render(<LayoutMenu shares={shares.slice(0, 1)} />);
  openMenu();
  const mode = within(screen.getByRole('group', { name: 'Presentation mode' }));
  expect(mode.getByRole('button', { name: 'Side by side' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(mode.getByRole('button', { name: 'Over and below' }));
  expect(useLayoutStore.getState().presentationMode).toBe('over-below');
  fireEvent.click(menu().getByRole('button', { name: 'Swap stage' }));
  expect(useLayoutStore.getState().stageFocus).toBe('gallery');
  expect(menu().getByRole('button', { name: 'Swap stage' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('group', { name: 'Shared screens' })).toBeNull();
  rerender(<LayoutMenu shares={shares} />);
  const switcher = within(screen.getByRole('group', { name: 'Shared screens' }));
  fireEvent.click(switcher.getByRole('button', { name: "Bo's screen" }));
  expect(useLayoutStore.getState().shareChoice).toBe('b.share');
  fireEvent.click(switcher.getByRole('button', { name: 'Both' }));
  expect(useLayoutStore.getState().shareChoice).toBe('both');
  // The share ends: the choice and the swap go with it.
  act(() => useLayoutStore.getState().setScreenShareOwner(null));
  expect(useLayoutStore.getState().shareChoice).toBeNull();
  expect(useLayoutStore.getState().stageFocus).toBe('content');
});

it('the Layout menu opens on hover and closes a moment after the pointer leaves; Escape closes it', () => {
  vi.useFakeTimers();
  try {
    render(<LayoutMenu />);
    const wrap = screen.getByRole('button', { name: 'Layout' }).parentElement!;
    fireEvent.pointerEnter(wrap, { pointerType: 'mouse' });
    expect(screen.getByRole('group', { name: 'Layout' })).toBeTruthy();
    fireEvent.pointerLeave(wrap, { pointerType: 'mouse' });
    fireEvent.pointerEnter(wrap, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole('group', { name: 'Layout' })).toBeTruthy();
    fireEvent.pointerLeave(wrap, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull();
    // A touch never opens it by hover; a tap does.
    fireEvent.pointerEnter(wrap, { pointerType: 'touch' });
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull();
    openMenu();
    fireEvent.keyDown(menu().getByRole('button', { name: 'Gallery view' }), { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Layout' }));
  } finally {
    vi.useRealTimers();
  }
});

it('room redesign R7: the stage strip is gone while nothing is spotlit, even with pins', () => {
  useLayoutStore.getState().pinParticipant('pinned');
  const { container } = render(<LayoutControls isHost tiles={tiles} onClearSpotlight={vi.fn()} />);
  expect(container.firstChild).toBeNull();
});

it('the stage strip never carries the presentation mode: it lives in the Layout menu', () => {
  act(() => useLayoutStore.getState().setLayoutMode('content'));
  const { container } = render(<LayoutControls isHost={false} />);
  expect(container.firstChild).toBeNull();
});

it('MW-1: Float the room shows only when given, is pressed while the window is open, and says when it is refused', () => {
  const { rerender } = render(<LayoutMenu />);
  fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  const panel = () => within(screen.getByRole('group', { name: 'Layout' }));
  expect(panel().queryByRole('button', { name: 'Float the room' })).toBeNull();
  const onToggle = vi.fn();
  rerender(<LayoutMenu float={{ open: false, blocked: false, onToggle }} />);
  fireEvent.click(panel().getByRole('button', { name: 'Float the room' }));
  expect(onToggle).toHaveBeenCalledTimes(1);
  rerender(<LayoutMenu float={{ open: true, blocked: false, onToggle }} />);
  expect(panel().getByRole('button', { name: 'Float the room' }).getAttribute('aria-pressed')).toBe('true');
  rerender(<LayoutMenu float={{ open: false, blocked: true, onToggle }} />);
  expect(panel().getByRole('status').textContent).toBe('The floating window couldn’t open.');
});
