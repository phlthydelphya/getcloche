import { fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useLayoutStore } from '../meeting/layout/layoutStore';
import { useRoomPanels } from '../meeting/room';
import type { CallView, LegacyHandle } from './adapter';
import { LegacyRoom } from './LegacyRoom';

// Slice 4: host and co-host controls in Who's here. Each test asserts which
// controls a role sees and what the handle is asked to do.

const local = { id: 'local-stream', getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream;
const people: CallView['people'] = [
  { id: 'me', name: 'Ada', isYou: true, role: 'guest' },
  { id: 'h1', name: 'Hal', isYou: false, role: 'host' },
  { id: 'c1', name: 'Cy', isYou: false, role: 'cohost' },
  { id: 'g1', name: 'Grace', isYou: false, role: 'guest' },
];
const view = (over: Partial<CallView> = {}): CallView => ({
  role: 'guest', canInvite: false, security: 'verified', epoch: 3, ended: null, mic: true, camera: true,
  people, waiting: [], share: null, tiles: [], localStream: local, ...over,
});

function handle() {
  return {
    answerKnock: vi.fn(), sendChat: vi.fn(() => ({ ok: true as const, ref: 1 })),
    muteParticipant: vi.fn(), muteAll: vi.fn(), removeParticipant: vi.fn(), sendToWaiting: vi.fn(),
    setCohost: vi.fn(), lockRoom: vi.fn(), endMeeting: vi.fn(), admitAll: vi.fn(),
    setGuestShareDisabled: vi.fn(), setGuestChatDisabled: vi.fn(), shareScreen: vi.fn(), stopSharing: vi.fn(),
    setMultiPinAll: vi.fn(), grantMultiPin: vi.fn(), askVerify: vi.fn(),
  };
}

function Room({ v, h }: { v: CallView; h: ReturnType<typeof handle> }) {
  const panels = useRoomPanels();
  return <LegacyRoom roomId="demo" view={v} secretText={null} panels={panels} callRef={createRef<HTMLDivElement>()}
    call={{ current: h as unknown as LegacyHandle }} />;
}

const openPeople = () => fireEvent.click(screen.getByRole('button', { name: 'Who’s here' }));
const menuFor = (name: string) => screen.queryByRole('button', { name: `Options for ${name}` });
const pick = (name: string, item: string) => {
  fireEvent.click(menuFor(name)!);
  fireEvent.click(within(screen.getByRole('menu', { name: `Options for ${name}` })).getByRole('menuitem', { name: item }));
};
// The host and co-host tools live in the dock's More menu, which closes after every pick.
const moreMenu = () => {
  if (!screen.queryByRole('menu', { name: 'More' })) fireEvent.click(screen.getByRole('button', { name: 'More' }));
  return within(screen.getByRole('menu', { name: 'More' }));
};
const moreItems = () => {
  if (!screen.queryByRole('button', { name: 'More' })) return [];
  moreMenu();
  const labels = [...screen.getByRole('menu', { name: 'More' }).querySelectorAll('[role^="menuitem"]')].map(item => item.textContent);
  fireEvent.keyDown(screen.getByRole('menu', { name: 'More' }), { key: 'Escape' });
  return labels;
};
const more = (item: string) => fireEvent.click(moreMenu().getByRole('menuitem', { name: item }));

beforeEach(() => {
  useLayoutStore.getState().reset();
});

it('M1: a guest sees roles but no moderation controls', () => {
  render(<Room v={view()} h={handle()} />);
  openPeople();
  // The tiles' placemats name roles too (room redesign R4); this is about the People panel.
  const panel = within(document.querySelector<HTMLElement>('[data-panel-id="people"]')!);
  expect(panel.getByText('Host')).toBeTruthy();
  expect(panel.getByText('Co-host')).toBeTruthy();
  expect(menuFor('Grace')).toBeNull();
  expect(moreItems()).not.toContain('Mute all');
});

it('M2: the host makes and removes co-hosts, mutes, removes, mutes all, locks and ends after a confirm', () => {
  const h = handle();
  const { rerender } = render(<Room v={view({ role: 'host', people: [{ ...people[1], id: 'me', isYou: true }, people[2], people[3]] })} h={h} />);
  openPeople();
  expect(menuFor('Hal')).toBeNull(); // the host's own row
  pick('Grace', 'Make co-host');
  pick('Cy', 'Remove co-host');
  pick('Grace', 'Rest their mic');
  pick('Grace', 'Back to the door');
  pick('Grace', 'See them out');
  expect(h.setCohost.mock.calls).toEqual([['g1', true], ['c1', false]]);
  expect(h.muteParticipant).toHaveBeenCalledWith('g1');
  expect(h.sendToWaiting).toHaveBeenCalledWith('g1');
  expect(h.removeParticipant).toHaveBeenCalledWith('g1');
  expect(screen.queryByRole('button', { name: 'Host tools' })).toBeNull(); // moved to More
  more('Mute all');
  more('Lock room');
  expect(h.muteAll).toHaveBeenCalledTimes(1);
  expect(h.lockRoom).toHaveBeenCalledWith(true);
  // End asks first: the menu opens again on its own confirm.
  more('End meeting for all');
  expect(h.endMeeting).not.toHaveBeenCalled();
  expect(screen.getByRole('menu', { name: 'More' })).toBeTruthy();
  more('Keep the meeting going');
  more('End meeting for all');
  more('Yes, end for everyone');
  expect(h.endMeeting).toHaveBeenCalledTimes(1);
  rerender(<Room v={view({ role: 'host', locked: true, people: [{ ...people[1], id: 'me', isYou: true }, people[2], people[3]] })} h={h} />);
  more('Unlock room');
  expect(h.lockRoom).toHaveBeenLastCalledWith(false);
});

it('M3: a co-host mutes and removes guests and co-hosts, never the host, and has no role, lock or end controls', () => {
  const h = handle();
  render(<Room v={view({ cohost: true })} h={h} />);
  openPeople();
  expect(menuFor('Hal')).toBeNull();
  fireEvent.click(menuFor('Grace')!);
  const items = within(screen.getByRole('menu', { name: 'Options for Grace' })).getAllByRole('menuitem').map(i => i.textContent);
  expect(items).toEqual(['Rest their mic', 'Back to the door', 'See them out']);
  fireEvent.click(screen.getByRole('menuitem', { name: 'See them out' }));
  expect(h.removeParticipant).toHaveBeenCalledWith('g1');
  pick('Grace', 'Back to the door');
  expect(h.sendToWaiting).toHaveBeenCalledWith('g1');
  pick('Cy', 'Rest their mic');
  expect(h.muteParticipant).toHaveBeenCalledWith('c1');
  expect(moreItems().filter(label => label !== 'Share this room')).toEqual(['Mute all', 'Stop guests sharing screens', 'Stop guests chatting']);
});

it('M4: the moderation notice shows while the view carries it', () => {
  const { rerender } = render(<Room v={view({ notice: 'Muted by host', mic: false })} h={handle()} />);
  expect(screen.getByText('Muted by host')).toBeTruthy();
  rerender(<Room v={view({ notice: null, mic: false })} h={handle()} />);
  expect(screen.queryByText('Muted by host')).toBeNull();
});

it('M5 (Slice 5): a co-host sees the waiting room with Let in, Not today and Admit all, but no Not now; a guest sees none', () => {
  const h = handle();
  const waiting = [{ key: '01', name: 'Wendy', busy: false }];
  const { rerender } = render(<Room v={view({ cohost: true, waiting })} h={h} />);
  openPeople();
  fireEvent.click(screen.getByRole('button', { name: 'Let in Wendy' }));
  fireEvent.click(screen.getByRole('button', { name: 'Not today, Wendy' }));
  fireEvent.click(screen.getByRole('button', { name: 'Admit all' }));
  expect(h.answerKnock.mock.calls).toEqual([['01', 'letIn'], ['01', 'deny']]);
  expect(h.admitAll).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Not now, Wendy' })).toBeNull();
  rerender(<Room v={view({ role: 'host', waiting, people: [{ ...people[1], id: 'me', isYou: true }, people[3]] })} h={h} />);
  expect(screen.getByRole('button', { name: 'Not now, Wendy' })).toBeTruthy();
  rerender(<Room v={view({ waiting })} h={h} />);
  expect(screen.queryByRole('heading', { name: 'Waiting to come in' })).toBeNull();
});

const shareView = (over: Partial<NonNullable<CallView['share']>> = {}): NonNullable<CallView['share']> => ({
  pending: false, notes: [], sharing: false, withoutSound: null, windowLine: null, notice: null, refused: null, ...over,
});

it('M6 (Slice 6): the host and a co-host turn guest share and guest chat off and back on', () => {
  const h = handle();
  const hostPeople = [{ ...people[1], id: 'me', isYou: true }, people[2], people[3]];
  const { rerender } = render(<Room v={view({ role: 'host', people: hostPeople })} h={h} />);
  openPeople();
  more('Stop guests sharing screens');
  more('Stop guests chatting');
  expect(h.setGuestShareDisabled).toHaveBeenCalledWith(true);
  expect(h.setGuestChatDisabled).toHaveBeenCalledWith(true);
  rerender(<Room v={view({ cohost: true, guestShareDisabled: true, guestChatDisabled: true })} h={h} />);
  more('Allow guests to share screens');
  more('Allow guests to chat');
  expect(h.setGuestShareDisabled).toHaveBeenLastCalledWith(false);
  expect(h.setGuestChatDisabled).toHaveBeenLastCalledWith(false);
});

it('M7 (Slice 6): with guest chat off a guest cannot type, while a co-host and the host still can', () => {
  const { rerender } = render(<Room v={view({ guestChatDisabled: true })} h={handle()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
  expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(true);
  expect(screen.getByText('The host turned off chat for guests.')).toBeTruthy();
  rerender(<Room v={view({ guestChatDisabled: true, cohost: true })} h={handle()} />);
  expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false);
  rerender(<Room v={view({ guestChatDisabled: true, role: 'host' })} h={handle()} />);
  expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false);
});

it('M8 (Slice 6): the dock share button starts and stops a share, and is disabled for a blocked guest', () => {
  const h = handle();
  const { rerender } = render(<Room v={view({ share: shareView() })} h={h} />);
  const button = () => screen.getByRole('button', { name: 'Share screen' }) as HTMLButtonElement;
  fireEvent.click(button());
  expect(h.shareScreen).toHaveBeenCalledTimes(1);
  rerender(<Room v={view({ share: shareView({ sharing: true }) })} h={h} />);
  expect(button().getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button());
  expect(h.stopSharing).toHaveBeenCalledTimes(1);
  rerender(<Room v={view({ share: shareView({ blocked: true }) })} h={h} />);
  expect(button().disabled).toBe(true);
  expect(button().dataset.tip).toBe('The host turned off screen sharing for guests.');
  rerender(<Room v={view({ share: null })} h={h} />);
  expect(screen.queryByRole('button', { name: 'Share screen' })).toBeNull();
});

it('M9: the host sets who can pin up to 9 from More and each person\'s menu; a co-host sees neither', () => {
  const h = handle();
  const hostPeople = [{ ...people[1], id: 'me', isYou: true }, people[2], people[3]];
  const { rerender } = render(<Room v={view({ role: 'host', people: hostPeople, multiPin: { all: false, granted: false }, grants: ['c1'] })} h={h} />);
  fireEvent.click(moreMenu().getByRole('menuitemcheckbox', { name: 'Everyone can pin up to 9' }));
  expect(h.setMultiPinAll).toHaveBeenCalledWith(true);
  openPeople();
  fireEvent.click(menuFor('Grace')!);
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Can pin up to 9' }));
  expect(h.grantMultiPin).toHaveBeenCalledWith('g1', true);
  fireEvent.click(menuFor('Cy')!);
  expect(screen.getByRole('menuitemcheckbox', { name: 'Can pin up to 9' }).getAttribute('aria-checked')).toBe('true');
  rerender(<Room v={view({ role: 'host', people: hostPeople, multiPin: { all: true, granted: false } })} h={h} />);
  expect(moreMenu().getByRole('menuitemcheckbox', { name: 'Everyone can pin up to 9' }).getAttribute('aria-checked')).toBe('true');
  rerender(<Room v={view({ cohost: true, multiPin: { all: false, granted: false } })} h={h} />);
  expect(moreItems()).not.toContain('Everyone can pin up to 9');
});

// Visible encryption v1: the room code sits behind the privacy mark for everyone; only the host
// may ask the room to compare it.
it('V1: everyone sees the room code behind the privacy mark; only the host can ask everyone to check', () => {
  const verify = { epoch: 3, code: '09060 60585 12110 63635' };
  const h = handle();
  const { rerender } = render(<Room v={view({ verify })} h={h} />);
  fireEvent.click(screen.getByRole('button', { name: 'Encrypted' }));
  expect(screen.getByTestId('room-code').textContent).toBe('09060605851211063635');
  expect(screen.queryByRole('button', { name: 'Ask everyone to check' })).toBeNull();
  rerender(<Room v={view({ verify, role: 'host', people: [{ ...people[1], id: 'me', isYou: true }, people[3]] })} h={h} />);
  fireEvent.click(screen.getByRole('button', { name: 'Ask everyone to check' }));
  expect(h.askVerify).toHaveBeenCalledTimes(1);
});
