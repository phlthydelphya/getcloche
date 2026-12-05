import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useLayoutStore } from '../meeting/layout/layoutStore';
import { useRoomPanels } from '../meeting/room';
import type { CallView, LegacyHandle } from './adapter';
import { useChatStore } from '../meeting/chat/chatStore';
import { LegacyRoom } from './LegacyRoom';

const local = { id: 'local-stream', getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream;
const grace = { id: 'grace-stream' } as unknown as MediaStream;

/** Every tile tool sits behind the tile's one round "more" button (owner, 2026-11-21). */
const openMenu = (who: string) => {
  fireEvent.click(screen.getByRole('button', { name: `Options for ${who} camera` }));
  return screen.getByRole('menu');
};
const menuItem = (menu: HTMLElement, name: string) =>
  [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((item) => (item.getAttribute('aria-label') ?? item.textContent) === name);
const pick = (who: string, name: string) => fireEvent.click(menuItem(openMenu(who), name)!);

const callView = (overrides: Partial<CallView> = {}): CallView => ({
  role: 'host',
  canInvite: false,
  security: 'verified',
  epoch: 3,
  ended: null,
  mic: true,
  camera: true,
  people: [
    { id: 'me', name: 'Host', isYou: true },
    { id: 'g1', name: 'Grace', isYou: false },
  ],
  waiting: [],
  share: null,
  tiles: [{ id: 'g1', stream: grace }],
  localStream: local,
  ...overrides,
});

function Room({ view, handle }: { view: CallView; handle?: Partial<LegacyHandle> }) {
  const panels = useRoomPanels();
  return (
    <LegacyRoom
      roomId="demo"
      view={view}
      secretText={null}
      panels={panels}
      callRef={createRef<HTMLDivElement>()}
      call={{ current: (handle ?? { answerKnock: vi.fn() }) as unknown as LegacyHandle }}
    />
  );
}

beforeEach(() => {
  useLayoutStore.getState().reset();
  useChatStore.getState().reset();
});

// Every layout choice is in the header's Layout menu; it stays open while you pick.
const layout = (name: string) => {
  if (!screen.queryByRole('group', { name: 'Layout' })) fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Layout' })).getByRole('button', { name }));
};

it('renders each video once: the self view as video.local, Grace as the one other video', () => {
  const { container } = render(<Room view={callView()} />);

  expect(container.querySelectorAll('video.local')).toHaveLength(1);
  expect((container.querySelector('video.local') as HTMLVideoElement).srcObject).toBe(local);
  const remote = container.querySelectorAll('video:not(.local)');
  expect(remote).toHaveLength(1);
  expect((remote[0] as HTMLVideoElement).srcObject).toBe(grace);
});

it('C2 RT1 (D3): the host spotlights a tile on and off, one person at a time; only Clear clears', () => {
  const handle = { answerKnock: vi.fn(), spotlight: vi.fn(), clearSpotlight: vi.fn() };
  const { rerender } = render(<Room view={callView()} handle={handle} />);

  const menu = openMenu('Grace');
  expect(menuItem(menu, 'Pin Grace')).toBeTruthy();
  fireEvent.click(menuItem(menu, 'Spotlight Grace')!);
  expect(handle.spotlight).toHaveBeenCalledOnce();
  expect(handle.spotlight).toHaveBeenLastCalledWith('g1', true);

  rerender(<Room view={callView({ spotlight: { ids: ['g1'], seq: 1 } })} handle={handle} />);
  const button = menuItem(openMenu('Grace'), 'Spotlight Grace')!;
  expect(button.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(button);
  expect(handle.spotlight).toHaveBeenCalledTimes(2);
  expect(handle.spotlight).toHaveBeenLastCalledWith('g1', false);
  expect(handle.clearSpotlight).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Clear spotlight' }));
  expect(handle.clearSpotlight).toHaveBeenCalledOnce();
});

it('D3: a guest gets no Spotlight button either', () => {
  render(<Room view={callView({ role: 'guest' })} />);

  const menu = openMenu('Grace');
  expect(menuItem(menu, 'Pin Grace')).toBeTruthy();
  expect(menuItem(menu, 'Spotlight Grace')).toBeUndefined();
  expect(screen.queryAllByRole('button', { name: /spotlight/i })).toHaveLength(0);
});

function pagedRoom() {
  const audio = { enabled: true };
  const guests = Array.from({ length: 12 }, (_, index) => {
    const id = `g${index}`;
    const track = { enabled: true };
    const stream = { getVideoTracks: () => [track], getAudioTracks: () => [audio] } as unknown as MediaStream;
    return { id, name: id, isYou: false, stream, track };
  });
  const selfTrack = { enabled: true };
  const view = callView({
    role: 'guest',
    localStream: { getVideoTracks: () => [selfTrack], getAudioTracks: () => [] } as unknown as MediaStream,
    people: [{ id: 'me', isYou: true }, ...guests],
    tiles: guests,
  });
  return { view, guests, audio, selfTrack };
}

it('pages nine gallery tiles and pauses only off-page remote video it owns', () => {
  const { view, guests, audio, selfTrack } = pagedRoom();
  guests[11].track.enabled = false;
  const { unmount, rerender } = render(<Room view={view} />);
  expect(screen.getByTestId('gallery-grid').dataset.tileCount).toBe('9');
  expect(guests[7].track.enabled).toBe(true);
  expect(guests[8].track.enabled).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  expect(screen.getByTestId('gallery-grid').dataset.tileCount).toBe('4');
  expect(guests[7].track.enabled).toBe(false);
  expect(guests[8].track.enabled).toBe(true);
  expect(guests[11].track.enabled).toBe(false);
  expect(selfTrack.enabled).toBe(true);
  expect(audio.enabled).toBe(true);

  const replacement = { enabled: true };
  const tiles = view.tiles!.map(tile => tile.id === 'g7'
    ? { ...tile, stream: { getVideoTracks: () => [replacement] } as unknown as MediaStream }
    : tile);
  rerender(<Room view={{ ...view, tiles }} />);
  expect(guests[7].track.enabled).toBe(true);
  expect(replacement.enabled).toBe(false);
  unmount();
  expect(replacement.enabled).toBe(true);
  expect(guests[11].track.enabled).toBe(false);
});

it('keeps two guest pins live on stage across pages without calling the signaling handle', () => {
  const { view, guests } = pagedRoom();
  const sent = vi.fn();
  const handle = { spotlight: sent, clearSpotlight: sent, grantMultiPin: sent, setMultiPinAll: sent };
  render(<Room view={view} handle={handle} />);
  pick('g0', 'Pin g0');
  pick('g1', 'Pin g1');
  layout('Speaker view');
  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  for (const guest of guests.slice(0, 2)) {
    expect(screen.getByTestId(`stage-tile-${guest.id}`).querySelector('video')?.srcObject).toBe(guest.stream);
    expect(guest.track.enabled).toBe(true);
  }
  expect(guests[2].track.enabled).toBe(false);
  expect(sent).not.toHaveBeenCalled();
});

it('protects the share and PiP presenter and can stage the share beside a pinned camera', () => {
  const { view, guests } = pagedRoom();
  const shareTrack = { enabled: true };
  const share = { id: 'g11.share', stream: { getVideoTracks: () => [shareTrack] } as unknown as MediaStream };
  render(<Room view={{ ...view, tiles: [...guests, share] }} />);
  layout('Picture in picture');
  expect(screen.getByRole('region', { name: 'Picture-in-picture presenter' })).toBeTruthy();
  expect(guests[11].track.enabled).toBe(true);
  expect(shareTrack.enabled).toBe(true);
  expect(guests[0].track.enabled).toBe(false);

  layout('Gallery view');
  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  pick("g11's screen", "Pin g11's screen");
  fireEvent.click(screen.getByRole('button', { name: 'Previous page of people' }));
  pick('g0', 'Pin g0');
  layout('Speaker view');
  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  expect(screen.getByTestId('stage-tile-g11.share')).toBeTruthy();
  expect(screen.getByTestId('stage-tile-g0')).toBeTruthy();
  expect(shareTrack.enabled).toBe(true);
  expect(guests[0].track.enabled).toBe(true);
});

it('filters self and audio-only tiles before pagination and before bridge constraints', () => {
  const setVisibleTiles = vi.fn();
  const { view, guests, audio, selfTrack } = pagedRoom();
  view.people = view.people.map(person => ({ ...person, camera: person.id === 'g0' ? false : undefined }));
  render(<Room view={view} handle={{ setVisibleTiles }} />);
  expect(screen.getByTestId('gallery-tile-me')).toBeTruthy();
  layout('Hide self');
  expect(screen.queryByTestId('gallery-tile-me')).toBeNull();
  expect(screen.getByTestId('gallery-tile-g9')).toBeTruthy();
  layout('Hide audio-only');
  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  expect(screen.queryByTestId('gallery-tile-g0')).toBeNull();
  expect(setVisibleTiles.mock.lastCall?.[0]).toEqual(['g10', 'g11']);
  expect(guests[0].track.enabled).toBe(false);
  expect(selfTrack.enabled).toBe(true);
  expect(audio.enabled).toBe(true);
  layout('Hide self');
  expect(screen.getByTestId('gallery-tile-me')).toBeTruthy();
});

it('promotes an off-page active speaker before slicing the gallery and clamps a shrinking roster', () => {
  const { view, guests } = pagedRoom();
  const { rerender } = render(<Room view={view} />);
  layout('Gallery view');
  act(() => useLayoutStore.getState().setActiveSpeaker('g11', 1));
  expect(screen.getByTestId('gallery-grid').firstElementChild?.getAttribute('data-testid')).toBe('gallery-tile-g11');
  expect(guests[11].track.enabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  rerender(<Room view={callView()} />);
  expect(screen.getByTestId('gallery-grid').dataset.page).toBe('0');
  expect(screen.queryByRole('button', { name: 'Next page of people' })).toBeNull();
});

it('room redesign R6: the host gets host tools on a tile; Hide is undone from the People panel', () => {
  const handle = { answerKnock: vi.fn(), muteParticipant: vi.fn(), setCohost: vi.fn() };
  const view = callView({ people: [{ id: 'me', name: 'Host', isYou: true, role: 'host' }, { id: 'g1', name: 'Grace', isYou: false, role: 'guest' }] });
  render(<Room view={view} handle={handle} />);

  pick('Grace', 'Rest their mic');
  expect(handle.muteParticipant).toHaveBeenCalledWith('g1');
  // Your own tile has your tools but no host actions on yourself.
  expect(menuItem(openMenu('Host'), 'Rest their mic')).toBeUndefined();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

  pick('Grace', 'Hide Grace');
  expect(screen.getByTestId('video-tile-g1').querySelector('video')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Who’s here' }));
  const panel = within(document.querySelector<HTMLElement>('[data-panel-id="people"]')!);
  fireEvent.click(panel.getByRole('button', { name: 'Show Grace' }));
  expect(useLayoutStore.getState().hiddenIds).toEqual([]);
  expect((screen.getByTestId('video-tile-g1').querySelector('video') as HTMLVideoElement).srcObject).toBe(grace);
});

// Owner bug 2026-12-03: another member's mic and camera state showed on neither its tile nor Who's here.
it('shows what another member said of its mic and camera on its tile and in Who’s here; says nothing it was not told', () => {
  const view = callView({ people: [
    { id: 'me', name: 'Host', isYou: true },
    { id: 'g1', name: 'Grace', isYou: false, camera: false, mic: false },
    { id: 'g2', name: 'Gus', isYou: false },
  ] });
  render(<Room view={view} />);
  expect(within(screen.getByTestId('video-tile-g1')).getByRole('img', { name: 'Muted' })).toBeTruthy();
  expect(within(screen.getByTestId('video-tile-g2')).queryByRole('img', { name: /^(Muted|Unmuted)$/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Who’s here' }));
  const panel = within(document.querySelector<HTMLElement>('[data-panel-id="people"]')!);
  expect(panel.getByRole('img', { name: 'Mic resting' })).toBeTruthy();
  expect(panel.getByRole('img', { name: 'Camera resting' })).toBeTruthy();
  expect(panel.getAllByRole('img', { name: /^(Mic|Camera) (on|resting)$/ })).toHaveLength(4);
});

it('room redesign R6: a guest gets Pin, Chat and Hide but no host tools; Chat opens a private chat with them', () => {
  render(<Room view={callView({ role: 'guest' })} />);
  const menu = openMenu('Grace');
  expect(menuItem(menu, 'Rest their mic')).toBeUndefined();
  fireEvent.click(menuItem(menu, 'Chat with Grace privately')!);
  expect(document.getElementById('latch-flyout-chat')).not.toBeNull();
  expect(useChatStore.getState().active).toBe('dm:g1');
});

it('room redesign R6: nobody else here, so no tile buttons', () => {
  render(<Room view={callView({ people: [{ id: 'me', name: 'Host', isYou: true }], tiles: [] })} />);
  expect(screen.queryByRole('button', { name: /^(Pin|Hide|Spotlight|Options for) / })).toBeNull();
});

it('switches People and Chat in the same panel and closes from either view', () => {
  render(<Room view={callView()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Who’s here' }));
  const panel = document.getElementById('latch-flyout-people')!;
  expect(within(panel).getByText('When everyone steps out, the room is gone.')).toBeTruthy();
  fireEvent.click(within(panel).getByRole('button', { name: 'Show Chat' }));
  expect(document.getElementById('latch-flyout-chat')).toBe(panel);
  expect(document.getElementById('latch-flyout-people')).toBeNull();
  expect(within(panel).getByRole('textbox', { name: 'Message' })).toBeTruthy();
  fireEvent.click(within(panel).getByRole('button', { name: 'People' }));
  expect(document.getElementById('latch-flyout-people')).toBe(panel);
  fireEvent.click(within(panel).getByRole('button', { name: 'Close Who’s here' }));
  expect(document.getElementById('latch-flyout-people')).toBeNull();
});

/** MW-1: a Document Picture-in-Picture window that opens at once. */
function stubFloat() {
  const target = document.implementation.createHTMLDocument('float');
  const pip = Object.assign(new EventTarget(), {
    document: target,
    closed: false,
    focus: vi.fn(),
    close: vi.fn(() => { pip.closed = true; }),
  });
  vi.stubGlobal('documentPictureInPicture', { requestWindow: vi.fn(async () => pip as unknown as Window) });
  return { target, pip };
}
const floatOption = () => {
  if (!screen.queryByRole('group', { name: 'Layout' })) fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  return within(screen.getByRole('group', { name: 'Layout' })).queryByRole('button', { name: 'Float the room' });
};

it('MW-1: offers Float the room only where the browser can float a window', () => {
  const { unmount } = render(<Room view={callView()} />);
  expect(floatOption()).toBeNull();
  unmount();
  stubFloat();
  try {
    render(<Room view={callView()} />);
    expect(floatOption()).not.toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

it('MW-1: the float window takes Grace from the room, asks the bridge for her first, works the mic, and closes once the room is behind a door', async () => {
  const { target, pip } = stubFloat();
  const handle = { answerKnock: vi.fn(), setMic: vi.fn(), setCamera: vi.fn(), setVisibleTiles: vi.fn() };
  try {
    const { container, rerender } = render(<Room view={callView()} handle={handle} />);
    expect(container.querySelector('[data-testid="video-tile-g1"]')).not.toBeNull();
    const option = floatOption()!;
    await act(async () => { fireEvent.click(option); });
    expect(floatOption()?.getAttribute('aria-pressed')).toBe('true');
    const floated = [...target.querySelectorAll('[data-testid^="video-tile-"]')].map(node => node.getAttribute('data-testid')!.slice('video-tile-'.length));
    expect(floated).toEqual(['g1']);
    expect((target.querySelector('video') as HTMLVideoElement).srcObject).toBe(grace);
    // What floats is not on the room's stage as well (owner, 2026-12-03)...
    expect(container.querySelector('[data-testid="video-tile-g1"]')).toBeNull();
    // ...and the bridge is asked for it first, so it keeps its video.
    expect(handle.setVisibleTiles.mock.calls.at(-1)?.[0]?.[0]).toBe('g1');
    act(() => target.querySelector<HTMLButtonElement>('[aria-label="Mic"]')!.click());
    expect(handle.setMic).toHaveBeenCalledWith(false);
    // Closed, Grace is back on the stage.
    await act(async () => { fireEvent.click(floatOption()!); });
    expect(container.querySelector('[data-testid="video-tile-g1"]')).not.toBeNull();
    pip.closed = false;
    pip.close.mockClear();
    const reopen = floatOption()!;
    await act(async () => { fireEvent.click(reopen); });
    expect(target.querySelector('[data-testid="video-tile-g1"]')).not.toBeNull();
    expect(pip.close).not.toHaveBeenCalled();
    rerender(<Room view={callView({ knock: { note: '' } })} handle={handle} />);
    expect(pip.close).toHaveBeenCalled();
    expect(floatOption()).toBeNull();
    expect(container.querySelector('[data-testid="video-tile-g1"]')).not.toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
