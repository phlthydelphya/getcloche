import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../admission/switch', () => ({ GUEST_FLOW_ENABLED: true }));

const consume = vi.fn<() => string | null>();
vi.mock('./fragment', () => ({ consumeInviteFragment: () => consume() }));

// C1: the tests written before the pre-join walk straight past it (it hands over a stream at once);
// the pre-join tests below set `real` and get the real one.
const prejoin = vi.hoisted(() => ({ real: false }));
vi.mock('./PreJoin', async importOriginal => {
  const actual = await importOriginal<typeof import('./PreJoin')>();
  const { createElement, useEffect } = await import('react');
  type Props = Parameters<typeof actual.PreJoin>[0];
  function Pass({ onReady }: Props) {
    useEffect(() => onReady({ stream: { getTracks: () => [] } as unknown as MediaStream, name: 'Ada' }), [onReady]);
    return null;
  }
  return { PreJoin: (props: Props) => createElement(prejoin.real ? actual.PreJoin : Pass, props) };
});
const takes = vi.hoisted(() => ({ count: 0 }));
vi.mock('../routes/createRoom', async importOriginal => {
  const actual = await importOriginal<typeof import('../routes/createRoom')>();
  return {
    ...actual,
    takeCreatorToken: (roomId: string) => {
      takes.count++;
      return actual.takeCreatorToken(roomId);
    },
  };
});

type MountOpts = {
  roomId: string;
  invite?: Invite;
  onView?: (view: CallView) => void;
  media?: { stream: MediaStream; name: string };
};
const handle = {
  ready: Promise.resolve(),
  unmount: vi.fn(),
  setMic: vi.fn(),
  setCamera: vi.fn(),
  stepOut: vi.fn(),
  answerKnock: vi.fn(),
};
const mount = vi.fn((_container: HTMLElement, _opts: MountOpts) => handle);
vi.mock('./adapter', () => ({
  mountLegacyCall: (container: HTMLElement, opts: MountOpts) => mount(container, opts),
}));

import { formatRoomSecret, generateRoomSecret } from '../admission';
import { rememberCreatorToken } from '../routes/createRoom';
import { createRef } from 'react';
import type { CallView, Invite, LegacyHandle } from './adapter';
import LegacyCallRoute from './LegacyCallRoute';
import { LegacyRoom } from './LegacyRoom';

const BASE: CallView = {
  role: 'guest', security: 'securing', epoch: null, ended: null, mic: true, camera: true,
  people: [{ id: 'me', name: 'Ada', isYou: true }], waiting: [], canInvite: false,
};

beforeEach(() => {
  consume.mockReset();
  mount.mockClear();
  for (const fn of [handle.unmount, handle.setMic, handle.setCamera, handle.stepOut, handle.answerKnock]) fn.mockClear();
  consume.mockReturnValue(formatRoomSecret(generateRoomSecret()));
  takes.count = 0;
});

function publish(view: Partial<CallView>) {
  const opts = mount.mock.calls.at(-1)![1];
  act(() => opts.onView!({ ...BASE, ...view }));
}
const pill = () => document.querySelector('[data-security]')!;

it('mounts the call inside the room frame, with the pill, the notices slot and Step out as #leave', () => {
  render(<LegacyCallRoute roomId="demo" />);
  const [container] = mount.mock.calls[0];
  expect(container.closest('.latch-room')).toBeTruthy();
  expect(pill().getAttribute('data-security')).toBe('securing');
  expect(pill().textContent).toBe('Settling in…');
  expect(document.querySelector('.latch-room #notices')).toBeTruthy();
  expect(screen.getByRole('button', { name: /step out/i }).id).toBe('leave');
});

it('shows Encrypted with the epoch only once the call says verified', () => {
  render(<LegacyCallRoute roomId="demo" />);
  expect(pill().hasAttribute('data-epoch')).toBe(false);
  publish({ security: 'verified', epoch: 5 });
  expect(pill().getAttribute('data-security')).toBe('verified');
  expect(pill().textContent).toBe('Encrypted');
  expect(pill().getAttribute('data-epoch')).toBe('5');
});

it('sends the dock to the call: mic, camera and Step out', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ mic: true, camera: false });
  fireEvent.click(screen.getByRole('button', { name: 'Mic' }));
  fireEvent.click(screen.getByRole('button', { name: 'Camera' }));
  fireEvent.click(screen.getByRole('button', { name: /step out/i }));
  expect(handle.setMic).toHaveBeenCalledWith(false);
  expect(handle.setCamera).toHaveBeenCalledWith(true);
  expect(handle.stepOut).toHaveBeenCalledTimes(1);
});

it('a guest whose knock is out sees the waiting doorway over an inert room, until let in', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ knock: { note: "You've knocked. Someone inside will let you in." } });
  const dialog = screen.getByRole('dialog', { name: /pull up a chair/i });
  expect(within(dialog).getByRole('status').textContent).toBe("You've knocked. Someone inside will let you in.");
  expect(within(dialog).getByText('Ada', { selector: '.door-seen-name' })).toBeTruthy();
  expect(document.activeElement?.id).toBe('door-waiting-title');
  expect(document.querySelector('.latch-room')!.closest('.door-behind')!.hasAttribute('inert')).toBe(true);
  publish({ knock: { note: "You're still waiting to be let in. — Not now" } });
  expect(within(dialog).getByRole('status').textContent).toBe("You're still waiting to be let in. — Not now");
  fireEvent.click(within(dialog).getByRole('button', { name: 'Step away from the door' }));
  expect(handle.stepOut).toHaveBeenCalledTimes(1);
  publish({ knock: null });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.querySelector('.door-behind')!.hasAttribute('inert')).toBe(false);
});

describe('the knock and the lift into the room', () => {
  const animate = vi.fn(() => ({ cancel() {} }));
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: no-preference)',
      addEventListener() {}, removeEventListener() {},
    }));
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: vi.fn() });
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
    animate.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, 'startViewTransition');
    Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    delete document.documentElement.dataset.motion;
  });

  function knock() {
    render(<StrictMode><LegacyCallRoute roomId="demo" /></StrictMode>);
    publish({ knock: { note: 'At the door' } });
    act(() => vi.advanceTimersByTime(20));
    return screen.getByRole('dialog', { name: /pull up a chair/i });
  }

  it('taps the wait box once per knock and hands focus to the mounted room as the sheet lifts', () => {
    const door = knock();
    const room = document.querySelector('.latch-room')!;
    const mounts = mount.mock.calls.length;
    expect(animate.mock.contexts).toEqual([door.querySelector('.door-wait')]);
    expect(animate).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ duration: 90, iterations: 2 }));
    publish({ knock: { note: 'Still waiting' } });
    act(() => vi.advanceTimersByTime(1000));
    expect(animate).toHaveBeenCalledTimes(1);
    publish({ knock: null });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(door.isConnected && door.hasAttribute('inert')).toBe(true);
    expect(door.getAttribute('aria-hidden')).toBe('true');
    expect(room.closest('.door-behind')!.hasAttribute('inert')).toBe(false);
    expect(room.contains(document.activeElement)).toBe(true);
    // jsdom exposes WebkitAnimation without AnimationEvent. React registers its prefixed event there.
    const eventName = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
    const end = () => Object.assign(new Event(eventName, { bubbles: true }), { animationName: 'waiting-sheet-lift' });
    fireEvent(door.querySelector('.door-wait')!, end());
    expect(door.isConnected).toBe(true);
    fireEvent(door, end());
    expect(door.isConnected).toBe(false);
    expect(document.querySelector('.latch-room')).toBe(room);
    expect(mount).toHaveBeenCalledTimes(mounts);
  });

  it('removes the lifted sheet if animationend never arrives', () => {
    const door = knock();
    publish({ knock: null });
    act(() => vi.advanceTimersByTime(320));
    expect(door.isConnected).toBe(true);
    act(() => vi.advanceTimersByTime(680));
    expect(door.isConnected).toBe(false);
  });

  it.each(['reduce', 'still', 'unsupported'])('skips both animations and focuses the room under %s', mode => {
    if (mode === 'reduce') vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    if (mode === 'still') document.documentElement.dataset.motion = 'still';
    if (mode === 'unsupported') Reflect.deleteProperty(document, 'startViewTransition');
    const door = knock();
    publish({ knock: null });
    expect(animate).not.toHaveBeenCalled();
    expect(door.isConnected).toBe(false);
    expect(document.querySelector('.latch-room')!.contains(document.activeElement)).toBe(true);
  });

  it.each(['left', 'meetingEnded', 'removed', 'denied'] as const)('drops the waiting sheet immediately when %s', outcome => {
    const door = knock();
    if (outcome === 'denied') {
      const invite = mount.mock.calls.at(-1)![1].invite;
      if (!invite || !('onState' in invite)) throw new Error('expected a guest knock');
      act(() => invite.onState?.({ phase: 'gate', reason: 'denied' }));
    } else {
      publish({ knock: null, ended: outcome });
    }
    expect(door.isConnected).toBe(false);
    expect(document.querySelector('.latch-room')).toBeNull();
  });
});

it('holds mic and camera until there is a local track', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ mic: null, camera: null });
  expect((screen.getByRole('button', { name: 'Mic' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Camera' }) as HTMLButtonElement).disabled).toBe(true);
});

it('a guest who steps out gets the stepped-out page, and Come back in returns to the gate', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ ended: 'left' });
  expect(handle.unmount).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('heading', { name: 'You’ve stepped out.' })).toBeTruthy();
  expect(document.querySelector('.latch-room')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Come back in' }));
  expect(screen.getByLabelText('Password')).toBeTruthy();
});

it('the host has no Come back in: a host seat does not survive leaving', () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', ended: 'lostLine' });
  expect(screen.getByRole('heading', { name: /private line/i })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Come back in' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Home' })).toBeTruthy();
  expect(screen.getByText('Open a new room when you’re ready.')).toBeTruthy();
});

it('removal and the host ending the meeting get their own pages, with no way back in', () => {
  const titles = { removed: 'You’ve been shown the door.', meetingEnded: 'Everyone has stepped out.' } as const;
  for (const [kind, title] of Object.entries(titles)) {
    const view = render(<LegacyCallRoute roomId="demo" />);
    publish({ ended: kind as CallView['ended'] });
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Come back in' })).toBeNull();
    view.unmount();
  }
});

it('the host who ends the meeting reads "You closed the room"; a guest reads "The host closed the room"', () => {
  const guest = render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'guest', ended: 'meetingEnded' });
  expect(screen.getByText('The host closed the room for everyone. Nothing said in it was kept.')).toBeTruthy();
  guest.unmount();
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', ended: 'meetingEnded' });
  expect(screen.getByRole('heading', { name: 'Everyone has stepped out.' })).toBeTruthy();
  expect(screen.getByText('You closed the room for everyone. Nothing said in it was kept.')).toBeTruthy();
  expect(screen.queryByText(/^The host closed the room/)).toBeNull();
});

it('shows each ending kind on its card', () => {
  const titles = { permission: /camera or mic/i, full: /full right now/i } as const;
  for (const [kind, title] of Object.entries(titles)) {
    const view = render(<LegacyCallRoute roomId="demo" />);
    publish({ ended: kind as CallView['ended'] });
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    view.unmount();
  }
});

it('media-failed has its own card, and a guest gets Come back in', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ ended: 'mediaFailed' });
  expect(screen.getByRole('heading', { name: 'We couldn’t start your camera or mic.' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Come back in' })).toBeTruthy();
});

it('media-failed on the host shows the onward line, not Come back in', () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', ended: 'mediaFailed' });
  expect(screen.getByRole('heading', { name: 'We couldn’t start your camera or mic.' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Come back in' })).toBeNull();
  expect(screen.getByText('Open a new room when you’re ready.')).toBeTruthy();
});

it("Who's here shows the host the waiting room and the room by name, and answers knocks", () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({
    role: 'host',
    people: [
      { id: 'h', name: 'Host', isYou: true },
      { id: 'g1', name: 'Grace', isYou: false },
      { id: 'g2', isYou: false },
    ],
    waiting: [{ key: '01', name: 'Ada', busy: false }],
  });
  expect(screen.getByRole('heading', { name: '3 people here' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /who’s here/i }));
  expect(screen.getByRole('heading', { name: 'Waiting to come in' })).toBeTruthy();
  // UX-03: the tiles also show names, so read the panel's own list.
  const panel = within(document.querySelector('[data-panel-id="people"]') as HTMLElement);
  // The host's own row shows the name typed on Getting ready (the stand-in pre-join hands 'Ada'),
  // not the call's "Host" label.
  for (const text of ['You · Ada', 'Grace', 'Guest']) expect(panel.getByText(text)).toBeTruthy();
  expect(panel.queryByText('You · Host')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Let in Ada' }));
  expect(handle.answerKnock).toHaveBeenCalledWith('01', 'letIn');
});

it("a guest's Who's here has no waiting room", () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ people: [{ id: 'me', name: 'Ada', isYou: true }, { id: 'x', isYou: false }] });
  fireEvent.click(screen.getByRole('button', { name: /who’s here/i }));
  expect(screen.queryByRole('heading', { name: 'Waiting to come in' })).toBeNull();
  const panel = within(document.querySelector('[data-panel-id="people"]') as HTMLElement);
  expect(panel.getByText('You · Ada')).toBeTruthy();
  expect(panel.getByText('Guest')).toBeTruthy();
});

const more = () => screen.queryByRole('button', { name: 'More' });
const invite = () => document.querySelector('[data-panel-id="invite"]');
const openInvite = () => {
  fireEvent.click(more()!);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Share this room' }));
};

it('keeps the share panel out of the stage, and closed until asked for', () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', canInvite: true });
  expect(document.querySelector('.latch-room-tiles .share-panel')).toBeNull();
  expect(invite()).toBeNull();
});

it('opens the share panel from More, and closes the popout', () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', canInvite: true });
  openInvite();
  expect(invite()?.querySelector('.share-panel')).not.toBeNull();
  expect(more()?.getAttribute('aria-expanded')).toBe('false');
});

// The Room board's header button (2026-12-04): the same panel as More's item, for the same people.
const headerShare = () => screen.queryByRole('button', { name: 'Share this room' });

it('opens and closes the share panel from the header, and gives it only to those who may share', () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', canInvite: true });
  expect(headerShare()?.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(headerShare()!);
  expect(invite()?.querySelector('.share-panel')).not.toBeNull();
  expect(headerShare()?.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(headerShare()!);
  expect(invite()).toBeNull();
  publish({ role: 'guest', canInvite: false });
  expect(headerShare()).toBeNull();
});

it('a closed share panel stays closed', () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', canInvite: true });
  openInvite();
  fireEvent.click(within(invite() as HTMLElement).getByRole('button', { name: 'Close Share this room' }));
  publish({ role: 'host', canInvite: true, epoch: 5, security: 'verified' });
  expect(invite()).toBeNull();
});

it('gives a guest who is not in yet no More and no share panel (F-a)', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'guest', canInvite: false });
  expect(more()).toBeNull();
  expect(document.querySelector('.share-panel')).toBeNull();
});

it('takes the share panel away from a member who drops (F-a)', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'guest', canInvite: true });
  openInvite();
  publish({ role: 'guest', canInvite: false });
  expect(invite()).toBeNull();
  expect(more()).toBeNull();
});

it('a member who drops and is let back in finds the panel and the popout closed', () => {
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'guest', canInvite: true });
  openInvite();
  fireEvent.click(more()!); // the popout is open again when the drop comes
  publish({ role: 'guest', canInvite: false });
  publish({ role: 'guest', canInvite: true });
  expect(invite()).toBeNull();
  expect(more()?.getAttribute('aria-expanded')).toBe('false');
});

it('Escape closes the popout and puts focus back on More', () => {
  rememberCreatorToken('demo', 'tok-1');
  render(<LegacyCallRoute roomId="demo" />);
  publish({ role: 'host', canInvite: true });
  fireEvent.click(more()!);
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Share this room' }), { key: 'Escape' });
  expect(more()?.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(more());
});

// The effect above closes the panel after a drop; this pins the guard that holds before it runs.
it('never renders the share panel without the right to share, whatever the panel state says (F-a)', () => {
  const panels = {
    visible: ['invite'], activeId: 'invite', isOpen: (id: string) => id === 'invite', isCollapsed: () => false,
    toggle: vi.fn(), open: vi.fn(), close: vi.fn(), toggleCollapsed: vi.fn(),
  };
  render(
    <LegacyRoom
      roomId="demo"
      view={{ ...BASE, canInvite: false }}
      secretText={formatRoomSecret(generateRoomSecret())}
      panels={panels}
      callRef={createRef<HTMLDivElement>()}
      call={createRef<LegacyHandle>()}
    />,
  );
  expect(document.querySelector('.share-panel')).toBeNull();
});

// C3: the popup's QR, copy-image and Share via follow the same right to share (F-a).
function renderOpenInvitePanel(canInvite: boolean, role: CallView['role'] = BASE.role) {
  vi.stubGlobal('__latchInvite', {
    getActiveInvite: () => ({
      inviteId: 'test-inv-id-1234567890',
      inviteSecret: 'test-inv-sec-123456789012345678901234567890',
    }),
  });
  vi.stubGlobal('ClipboardItem', class {});
  Object.defineProperty(navigator, 'share', { configurable: true, writable: true, value: vi.fn() });
  const panels = {
    visible: ['invite'], activeId: 'invite', isOpen: (id: string) => id === 'invite', isCollapsed: () => false,
    toggle: vi.fn(), open: vi.fn(), close: vi.fn(), toggleCollapsed: vi.fn(),
  };
  render(
    <LegacyRoom
      roomId="demo"
      view={{ ...BASE, canInvite, role }}
      secretText={formatRoomSecret(generateRoomSecret())}
      panels={panels}
      callRef={createRef<HTMLDivElement>()}
      call={createRef<LegacyHandle>()}
    />,
  );
}

// NIT-1: a guest who may invite still gets no Rotate Link or Revoke All Links; those are the host's.
it.each([
  ['host', 1],
  ['guest', 0],
] as const)('a %s with the right to share sees Rotate Link and Revoke All Links %i time(s) (NIT-1)', (role, n) => {
  try {
    renderOpenInvitePanel(true, role);
    expect(screen.queryAllByRole('button', { name: 'Rotate Link' })).toHaveLength(n);
    expect(screen.queryAllByRole('button', { name: 'Revoke All Links' })).toHaveLength(n);
  } finally {
    delete (navigator as { share?: unknown }).share;
    vi.unstubAllGlobals();
  }
});

it.each([
  [true, 1],
  [false, 0],
])('with canInvite %s, the popup shows the QR, its copy button and Share via %i time(s) (F-a, C3)', (canInvite, n) => {
  try {
    renderOpenInvitePanel(canInvite);
    expect(screen.queryAllByRole('img', { name: 'QR code for the invite link' })).toHaveLength(n);
    expect(screen.queryAllByRole('button', { name: 'Copy QR code' })).toHaveLength(n);
    expect(screen.queryAllByRole('button', { name: 'Share via' })).toHaveLength(n);
  } finally {
    delete (navigator as { share?: unknown }).share;
    vi.unstubAllGlobals();
  }
});

// C1: one pre-join for host and guest, between the gate and the mount.
describe('the pre-join (C1)', () => {
  class FakeTrack {
    readyState: 'live' | 'ended' = 'live';
    enabled = true;
    constructor(readonly kind: 'audio' | 'video') {}
    stop() { this.readyState = 'ended'; }
    getSettings() { return { deviceId: `${this.kind}-1` }; }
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
  const getUserMedia = vi.fn(async (_c: MediaStreamConstraints) => new FakeStream([new FakeTrack('audio'), new FakeTrack('video')]));
  const enumerateDevices = vi.fn(async () => [] as MediaDeviceInfo[]);
  const streamAt = (i: number) => getUserMedia.mock.results[i].value as Promise<FakeStream>;

  beforeEach(() => {
    prejoin.real = true;
    getUserMedia.mockClear();
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia, enumerateDevices } });
  });
  afterEach(() => {
    prejoin.real = false;
  });

  async function knockAs(name: string) {
    const knock = await screen.findByRole('button', { name: 'Knock' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Your name' }), { target: { value: name } });
    await waitFor(() => expect(knock.hasAttribute('disabled')).toBe(false));
    fireEvent.click(knock);
  }
  async function start(name = 'Jo') {
    const button = await screen.findByRole('button', { name: 'Pull up a chair' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Your name' }), { target: { value: name } });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.click(button);
  }

  it('with a creator token the host pre-join shows, nothing mounts until Pull up a chair, and Pull up a chair mounts once with the preview stream (M64)', async () => {
    rememberCreatorToken('demo', 'tok-1');
    render(<LegacyCallRoute roomId="demo" />);
    await screen.findByRole('button', { name: 'Pull up a chair' });
    expect(screen.getByRole('button', { name: 'Bring someone in' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Your name' })).toBeTruthy();
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(mount).not.toHaveBeenCalled();
    await start();
    expect(mount).toHaveBeenCalledTimes(1);
    const opts = mount.mock.calls[0][1];
    expect(opts.invite).toMatchObject({ creatorToken: 'tok-1' });
    expect(opts.media!.stream).toBe(await streamAt(0));
  });

  it('without a token the guest pre-join shows with no Invite; Knock waits for a name and mounts once with it trimmed (M72)', async () => {
    render(<LegacyCallRoute roomId="demo" />);
    const knock = await screen.findByRole('button', { name: 'Knock' });
    expect(screen.queryByRole('button', { name: 'Bring someone in' })).toBeNull();
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    const name = screen.getByRole('textbox', { name: 'Your name' });
    for (const blank of ['', '   ']) {
      fireEvent.change(name, { target: { value: blank } });
      expect(knock.hasAttribute('disabled')).toBe(true);
      fireEvent.click(knock);
    }
    expect(mount).not.toHaveBeenCalled();
    await knockAs('  Ada  ');
    expect(mount).toHaveBeenCalledTimes(1);
    const opts = mount.mock.calls[0][1];
    expect(opts.invite).not.toHaveProperty('creatorToken');
    expect(opts.media!.name).toBe('Ada');
  });

  it('under StrictMode the creator token is taken once, and the mount after Pull up a chair is the host (M66)', async () => {
    rememberCreatorToken('demo', 'tok-1');
    render(<StrictMode><LegacyCallRoute roomId="demo" /></StrictMode>);
    await start();
    expect(takes.count).toBe(1);
    const opts = mount.mock.calls.at(-1)![1];
    expect(opts.invite).toMatchObject({ creatorToken: 'tok-1' });
  });

  it('once handed over, the pre-join is gone and every track is still live for the call (M86)', async () => {
    rememberCreatorToken('demo', 'tok-1');
    render(<LegacyCallRoute roomId="demo" />);
    await start();
    expect(screen.queryByRole('button', { name: 'Pull up a chair' })).toBeNull();
    const stream = await streamAt(0);
    expect(stream.getTracks()).toHaveLength(2);
    for (const t of stream.getTracks()) expect(t.readyState).toBe('live');
  });

  it('no stale hand-off: after an ending and Come back in, the pre-join asks again and the next mount gets the new stream (M85)', async () => {
    const secret = formatRoomSecret(generateRoomSecret());
    consume.mockReturnValue(secret);
    render(<LegacyCallRoute roomId="demo" />);
    await knockAs('Ada');
    expect(mount).toHaveBeenCalledTimes(1);
    publish({ ended: 'left' });
    fireEvent.click(screen.getByRole('button', { name: 'Come back in' }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: secret } });
    fireEvent.click(screen.getByRole('button', { name: 'Come in' }));
    expect(mount).toHaveBeenCalledTimes(1);
    await knockAs('Ada');
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(mount).toHaveBeenCalledTimes(2);
    const second = mount.mock.calls[1][1].media!.stream;
    expect(second).toBe(await streamAt(1));
    expect(second).not.toBe(await streamAt(0));
  });

  it('a refused camera or mic shows the fix steps and Try again, and the call never mounts (M77)', async () => {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
    rememberCreatorToken('demo', 'tok-1');
    render(<LegacyCallRoute roomId="demo" />);
    await waitFor(() => expect(document.querySelector('[data-prejoin="blocked"]')).toBeTruthy());
    const blocked = document.querySelector<HTMLElement>('[data-prejoin="blocked"]')!;
    expect(within(blocked).getByRole('button', { name: 'Try again' })).toBeTruthy();
    // Let any effect the refusal scheduled run before judging that nothing mounted.
    await act(async () => {});
    expect(blocked.isConnected).toBe(true);
    expect(mount).not.toHaveBeenCalled();
  });
});

describe('the room name (room redesign R2)', () => {
  it('reads the name from the link, shows it in the header, and hands the call only the password part', () => {
    const secret = formatRoomSecret(generateRoomSecret());
    consume.mockReturnValue(`${secret}&name=Late%20night%20letters`);
    render(<LegacyCallRoute roomId="demo" />);
    expect(document.querySelector('.latch-room-name')?.textContent).toBe('Late night letters');
    const [, opts] = mount.mock.calls[0];
    expect(formatRoomSecret(opts.invite!.secret)).toBe(secret);
    expect(JSON.stringify(opts, (_key, value) => (value instanceof Uint8Array ? [...value] : value))).not.toContain('Late night');
  });

  it('shows no name when the link has none', () => {
    render(<LegacyCallRoute roomId="demo" />);
    expect(document.querySelector('.latch-room-name')).toBeNull();
  });
});
