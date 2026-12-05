import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLayoutStore } from '../meeting/layout/layoutStore';
import { useRoomPanels } from '../meeting/room';
import type { CallView, LegacyHandle } from './adapter';
import { LegacyRoom } from './LegacyRoom';

// Host Step out guard and Copy host link. The host's Step out always asks first (owner,
// 2026-12-04): End meeting for all, or step out. With people in the room stepping out leaves it
// running; alone it closes the room. The host link is copied only on request, and ending the
// meeting wipes the clipboard it was copied to.

const local = { id: 'local-stream', getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream;
const me = { id: 'me', name: 'Hal', isYou: true, role: 'host' as const };
const guest = { id: 'g1', name: 'Grace', isYou: false, role: 'guest' as const };
const view = (over: Partial<CallView> = {}): CallView => ({
  role: 'host', canInvite: true, security: 'verified', epoch: 3, ended: null, mic: true, camera: true,
  people: [me, guest], waiting: [], share: null, tiles: [], localStream: local, ...over,
});
const LINK = 'https://x.test/demo#secret&host=Zm9vYmFyYmF6cXV4cXV1eA';

function handle() {
  return {
    answerKnock: vi.fn(), sendChat: vi.fn(() => ({ ok: true as const, ref: 1 })), stepOut: vi.fn(),
    endMeeting: vi.fn(), lockRoom: vi.fn(), muteAll: vi.fn(), setGuestShareDisabled: vi.fn(), setGuestChatDisabled: vi.fn(),
  };
}

function Room({ v, h, hostLink = LINK }: { v: CallView; h: ReturnType<typeof handle>; hostLink?: string | null }) {
  const panels = useRoomPanels();
  return <LegacyRoom roomId="demo" view={v} secretText="secret" panels={panels} callRef={createRef<HTMLDivElement>()}
    call={{ current: h as unknown as LegacyHandle }} hostLink={hostLink} />;
}

const stepOut = () => fireEvent.click(screen.getByRole('button', { name: 'Step out' }));
const choice = () => screen.queryByRole('dialog', { name: 'Step out' });
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useLayoutStore.getState().reset();
  writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
});

it('asks the host first when people are in the room, and ends for all from the terracotta button', async () => {
  const h = handle();
  render(<Room v={view()} h={h} />);
  stepOut();
  expect(h.stepOut).not.toHaveBeenCalled();
  const box = within(choice()!);
  expect(screen.getByRole('button', { name: 'Step out' }).getAttribute('aria-expanded')).toBe('true');
  expect(box.getByText(/nobody new can be let in/)).toBeTruthy();
  await act(async () => { fireEvent.click(box.getByRole('button', { name: 'Copy host link' })); });
  expect(writeText).toHaveBeenCalledWith(LINK);
  expect(box.getByRole('status').textContent).toMatch(/keep it to yourself/);
  fireEvent.click(box.getByRole('button', { name: 'End meeting for all' }));
  expect(h.endMeeting).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenLastCalledWith(''); // the copied host link is wiped
});

it('steps out anyway from the text action, leaving the room running', () => {
  const h = handle();
  render(<Room v={view()} h={h} />);
  stepOut();
  fireEvent.click(within(choice()!).getByRole('button', { name: 'Step out anyway' }));
  expect(h.stepOut).toHaveBeenCalledTimes(1);
  expect(h.endMeeting).not.toHaveBeenCalled();
});

it('closes the choice on Escape and keeps the host in the room', () => {
  const h = handle();
  render(<Room v={view()} h={h} />);
  stepOut();
  fireEvent.keyDown(choice()!, { key: 'Escape' });
  expect(choice()).toBeNull();
  expect(h.stepOut).not.toHaveBeenCalled();
});

it('asks a host who is alone too, says the room closes, and offers no host link', () => {
  const h = handle();
  render(<Room v={view({ people: [me] })} h={h} />);
  stepOut();
  expect(h.stepOut).not.toHaveBeenCalled();
  const box = within(choice()!);
  expect(box.getByText('You’re the only one here.')).toBeTruthy();
  expect(box.getByText(/the room closes when you step out/)).toBeTruthy();
  expect(box.getByRole('button', { name: 'End meeting for all' })).toBeTruthy();
  expect(box.queryByRole('button', { name: 'Step out anyway' })).toBeNull();
  expect(box.queryByRole('button', { name: 'Copy host link' })).toBeNull();
  fireEvent.click(box.getByRole('button', { name: 'Step out' }));
  expect(h.stepOut).toHaveBeenCalledTimes(1);
  expect(h.endMeeting).not.toHaveBeenCalled();
});

it('ends the meeting for a host who is alone, from the same choice', () => {
  const h = handle();
  render(<Room v={view({ people: [me] })} h={h} />);
  stepOut();
  fireEvent.click(within(choice()!).getByRole('button', { name: 'End meeting for all' }));
  expect(h.endMeeting).toHaveBeenCalledTimes(1);
  expect(h.stepOut).not.toHaveBeenCalled();
});

it('never asks a guest, and never gives a guest the host link', () => {
  const h = handle();
  render(<Room v={view({ role: 'guest', people: [{ ...me, role: 'guest' }, { ...guest, role: 'host' }] })} h={h} hostLink={null} />);
  stepOut();
  expect(choice()).toBeNull();
  expect(h.stepOut).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Copy host link' })).toBeNull();
});

it('puts Copy host link in the More menu, and says it copied', async () => {
  const h = handle();
  render(<Room v={view()} h={h} />);
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  const menu = within(screen.getByRole('menu', { name: 'More' }));
  await act(async () => { fireEvent.click(menu.getByRole('menuitem', { name: 'Copy host link' })); });
  expect(writeText).toHaveBeenCalledWith(LINK);
  expect(screen.getByText('Host link copied. It opens this room as host, so keep it to yourself.')).toBeTruthy();
});

// One way out for everyone (owner, 2026-12-04): the host's End meeting no longer sits beside Step
// out. With people in the room the host ends the meeting from Step out's choice; More keeps its end.
it('gives nobody a second leave button beside Step out, host, co-host or guest', () => {
  const views = [
    view(),
    view({ people: [me] }),
    view({ role: 'guest', cohost: true, people: [{ ...me, role: 'cohost' as const }, guest] }),
    view({ role: 'guest', people: [{ ...me, role: 'guest' as const }, guest] }),
  ];
  for (const v of views) {
    const { unmount } = render(<Room v={v} h={handle()} />);
    expect(screen.getAllByRole('button', { name: 'Step out' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'End meeting' })).toBeNull();
    unmount();
  }
});

// Inside a room the wordmark is only the name, never a way out (owner, 2026-12-04): Step out is
// the one door, for host and guest alike.
it('shows the wordmark as the name only: no link, nothing to press', () => {
  const views = [view(), view({ people: [me] }), view({ role: 'guest', people: [{ ...me, role: 'guest' as const }, { ...guest, role: 'host' as const }] })];
  for (const v of views) {
    const { container, unmount } = render(<Room v={v} h={handle()} />);
    const home = container.querySelector('.latch-room-home')!;
    expect(home.textContent).toBe('Cloche');
    expect(home.querySelector('a, button, [tabindex]')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Cloche' })).toBeNull();
    unmount();
  }
});
