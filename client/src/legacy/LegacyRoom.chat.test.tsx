import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleLegacyChatEvent } from '../meeting/chat/chatBridge';
import { buildGroupEnvelope, buildSignalEnvelope, parseSignalEnvelope } from '../meeting/chat/chatEnvelope';
import { useChatStore } from '../meeting/chat/chatStore';
import { useLayoutStore } from '../meeting/layout/layoutStore';
import { useRoomPanels } from '../meeting/room';
import { REACTION_MS, useSignalsStore } from '../meeting/signals/signalsStore';
import type { CallView, LegacyHandle } from './adapter';
import { LegacyRoom } from './LegacyRoom';

const CLAIM = 'Only the people in this room can read these.';
const local = { id: 'local-stream', getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream;
const view = (over: Partial<CallView> = {}): CallView => ({
  role: 'guest', canInvite: false, security: 'verified', epoch: 3, ended: null, mic: true, camera: true,
  people: [{ id: 'me', name: 'Ada', isYou: true }, { id: 'g1', name: 'Grace', isYou: false }],
  waiting: [], share: null, tiles: [], localStream: local, ...over,
});
const okSend = () => {
  let ref = 0;
  return vi.fn((_bytes: Uint8Array) => ({ ok: true as const, ref: ++ref }));
};
function Room({ v, sendChat = okSend(), sendDirect, selfName }: { v: CallView; sendChat?: LegacyHandle['sendChat']; sendDirect?: LegacyHandle['sendDirect']; selfName?: string }) {
  const panels = useRoomPanels();
  return <LegacyRoom roomId="demo" view={v} secretText={null} panels={panels} callRef={createRef<HTMLDivElement>()}
    selfName={selfName} call={{ current: { answerKnock: vi.fn(), sendChat, sendDirect } as unknown as LegacyHandle }} />;
}
const receive = (clientId: string, data: Uint8Array) =>
  act(() => handleLegacyChatEvent({ type: 'received', data, from: { clientId, signatureKey: new Uint8Array([1]), isHost: false } }));
const openChat = () => fireEvent.click(screen.getByRole('button', { name: /^Chat/ }));
const sentKinds = (send: ReturnType<typeof okSend>) => send.mock.calls.map(([bytes]) => parseSignalEnvelope(bytes));

beforeEach(() => {
  useLayoutStore.getState().reset();
  handleLegacyChatEvent({ type: 'reset' });
});
afterEach(() => {
  handleLegacyChatEvent({ type: 'reset' });
  vi.useRealTimers();
});

it('W6.1: the dock opens the chat panel; a send goes through the handle as bytes', () => {
  const sendChat = okSend();
  render(<Room v={view()} sendChat={sendChat} />);
  openChat();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'hello' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(sendChat).toHaveBeenCalledTimes(1);
  expect(sendChat.mock.calls[0][0]).toBeInstanceOf(Uint8Array);
  expect(screen.getByText('hello')).toBeTruthy();
});

it('W6.2: before the call is verified, the composer is off with its note, the claim is hidden, and there is no hand or React', () => {
  render(<Room v={view({ security: 'securing' })} />);
  openChat();
  expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(true);
  expect(screen.getByText('Chat opens once your connection is secured.')).toBeTruthy();
  expect(screen.queryByText(CLAIM)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Raise a hand' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'React' })).toBeNull();
});

it('W6.4: the claim shows only while verified', () => {
  render(<Room v={view()} />);
  openChat();
  expect(screen.getByText(CLAIM)).toBeTruthy();
});

it('W6.5: alone, there is no one to message and no thread switcher', () => {
  render(<Room v={view({ people: [{ id: 'me', name: 'Ada', isYou: true }] })} />);
  openChat();
  expect(screen.queryByRole('combobox', { name: 'Message one person' })).toBeNull();
  expect(screen.queryByRole('group', { name: 'Conversations' })).toBeNull();
});

it('DM1: picking someone opens a private thread; a send goes to them alone through sendDirect, never sendChat', () => {
  const sendChat = okSend();
  const sendDirect = vi.fn((_peer: string, _bytes: Uint8Array) => ({ ok: true as const, ref: 1 }));
  render(<Room v={view()} sendChat={sendChat} sendDirect={sendDirect} />);
  openChat();
  fireEvent.change(screen.getByRole('combobox', { name: 'Message one person' }), { target: { value: 'g1' } });
  expect(screen.getByRole('button', { name: 'Grace' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Only you and Grace can read these.')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'psst' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(sendChat).not.toHaveBeenCalled();
  expect(sendDirect).toHaveBeenCalledTimes(1);
  expect(sendDirect.mock.calls[0][0]).toBe('g1');
  expect(screen.getByText('psst').closest('li')?.getAttribute('data-private')).toBe('true');
  // Back on Everyone, the private message is not in the room's thread.
  fireEvent.click(screen.getByRole('button', { name: 'Everyone' }));
  expect(screen.queryByText('psst')).toBeNull();
  expect(screen.getByText(CLAIM)).toBeTruthy();
});

it('DM2: a direct message lands in its own thread with an unread count, and a refusal marks ours not sent', () => {
  const sendDirect = vi.fn((_peer: string, _bytes: Uint8Array) => ({ ok: true as const, ref: 7 }));
  render(<Room v={view()} sendDirect={sendDirect} />);
  openChat();
  act(() => handleLegacyChatEvent({ type: 'direct-received', data: buildGroupEnvelope({ id: 'x1', ts: 0, body: 'just us' })!,
    from: { clientId: 'g1', signatureKey: new Uint8Array([2]), rosterName: 'Grace', isHost: false } }));
  expect(screen.queryByText('just us')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Grace, 1 unread' }));
  expect(screen.getByText('just us')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'reply' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  act(() => handleLegacyChatEvent({ type: 'direct-refused', ref: 7, reason: 'off' }));
  expect(screen.getByText('Not sent. The host turned off chat for guests.')).toBeTruthy();
});

it('DM3: after they leave, their thread stays readable and stops taking messages', () => {
  const { rerender } = render(<Room v={view()} />);
  openChat();
  fireEvent.change(screen.getByRole('combobox', { name: 'Message one person' }), { target: { value: 'g1' } });
  rerender(<Room v={view({ people: [{ id: 'me', name: 'Ada', isYou: true }] })} />);
  expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(true);
  expect(screen.getByText('They’ve left the room.')).toBeTruthy();
});

it('DM4: a guest with guest chat off can read a direct message but not send one', () => {
  render(<Room v={view({ guestChatDisabled: true })} />);
  openChat();
  fireEvent.change(screen.getByRole('combobox', { name: 'Message one person' }), { target: { value: 'g1' } });
  act(() => handleLegacyChatEvent({ type: 'direct-received', data: buildGroupEnvelope({ id: 'x2', ts: 0, body: 'from the host' })!,
    from: { clientId: 'g1', signatureKey: new Uint8Array([3]), rosterName: 'Grace', isHost: true } }));
  expect(screen.getByText('from the host')).toBeTruthy();
  expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(true);
});

it('W6.6: unread shows on the dock while the panel is closed, and clears when it opens', () => {
  render(<Room v={view()} />);
  act(() => useChatStore.getState().received({ id: 'k:1', threadId: 'room', fromYou: false, body: 'x', ts: 0 }, 'k:1'));
  expect(screen.getByRole('button', { name: 'Chat, 1 unread' })).toBeTruthy();
  openChat();
  expect(useChatStore.getState().unread).toBe(0);
});

it('W6.7: the host sends the name typed on Getting ready, never the role word "Host"', () => {
  const send = (selfName?: string) => {
    const sendChat = okSend();
    const { unmount } = render(<Room v={view({ role: 'host', people: [{ id: 'me', name: 'Host', isYou: true }] })} sendChat={sendChat} selfName={selfName} />);
    openChat();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    unmount();
    return JSON.parse(new TextDecoder().decode(sendChat.mock.calls[0][0])); // pad spaces are JSON whitespace
  };
  expect(send()).not.toHaveProperty('name');
  expect(send('Ada').name).toBe('Ada');
});

it('S3.R1: Raise a hand sends a sealed hand, presses the button, and marks our tile and our row', () => {
  const sendChat = okSend();
  render(<Room v={view()} sendChat={sendChat} />);
  fireEvent.click(screen.getByRole('button', { name: 'Raise a hand' }));
  expect(sentKinds(sendChat)).toEqual([{ kind: 'hand', raised: true }]);
  expect(screen.getByRole('button', { name: 'Raise a hand' }).getAttribute('aria-pressed')).toBe('true');
  expect(within(screen.getByTestId('video-tile-me')).getByRole('img', { name: 'Hand raised' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^Who/ }));
  expect(screen.getAllByRole('img', { name: 'Hand raised' })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Raise a hand' }));
  expect(sentKinds(sendChat)[1]).toEqual({ kind: 'hand', raised: false });
  expect(screen.queryAllByRole('img', { name: 'Hand raised' })).toHaveLength(0);
});

it('S3.R2: a hand from someone else marks their tile and row only, and goes when they leave', () => {
  const { rerender } = render(<Room v={view()} />);
  receive('g1', buildSignalEnvelope({ kind: 'hand', raised: true }));
  expect(within(screen.getByTestId('video-tile-g1')).getByRole('img', { name: 'Hand raised' })).toBeTruthy();
  expect(within(screen.getByTestId('video-tile-me')).queryByRole('img', { name: 'Hand raised' })).toBeNull();
  rerender(<Room v={view({ people: [{ id: 'me', name: 'Ada', isYou: true }] })} />);
  expect(useSignalsStore.getState().hands).toEqual({});
});

it('S3.R3: React offers the four reactions; a pick sends it and floats it over our tile, then it goes', () => {
  vi.useFakeTimers();
  const sendChat = okSend();
  render(<Room v={view()} sendChat={sendChat} />);
  fireEvent.click(screen.getByRole('button', { name: 'React' }));
  const picker = screen.getByRole('group', { name: 'Reactions' });
  expect(within(picker).getAllByRole('button').map(b => b.textContent)).toEqual(['👍', '👏', '❤️', '😂']);
  fireEvent.click(within(picker).getByRole('button', { name: 'React 👏' }));
  expect(sentKinds(sendChat)).toEqual([{ kind: 'react', emoji: '👏' }]);
  expect(within(screen.getByTestId('video-tile-me')).getByRole('img', { name: 'Reaction 👏' })).toBeTruthy();
  act(() => vi.advanceTimersByTime(REACTION_MS));
  expect(screen.queryByRole('img', { name: 'Reaction 👏' })).toBeNull();
});

it('S3.R4: a reaction from someone else floats over their tile, never in chat, and adds no unread', () => {
  render(<Room v={view()} />);
  receive('g1', buildSignalEnvelope({ kind: 'react', emoji: '❤️' }));
  expect(within(screen.getByTestId('video-tile-g1')).getByRole('img', { name: 'Reaction ❤️' })).toBeTruthy();
  expect(within(screen.getByTestId('video-tile-me')).queryByRole('img', { name: 'Reaction ❤️' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Chat' })).toBeTruthy();
  expect(useChatStore.getState().messages).toHaveLength(0);
});

it('S3.R5: a raised hand is said again at each new epoch, so someone just let in sees it', () => {
  const sendChat = okSend();
  const { rerender } = render(<Room v={view()} sendChat={sendChat} />);
  rerender(<Room v={view({ epoch: 4 })} sendChat={sendChat} />);
  expect(sendChat).not.toHaveBeenCalled(); // hand down: nothing to say
  fireEvent.click(screen.getByRole('button', { name: 'Raise a hand' }));
  rerender(<Room v={view({ epoch: 5 })} sendChat={sendChat} />);
  expect(sentKinds(sendChat)).toEqual([{ kind: 'hand', raised: true }, { kind: 'hand', raised: true }]);
});

it('S3.R6: chat, hands and reactions never touch browser storage', () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const idb = globalThis.indexedDB ? vi.spyOn(globalThis.indexedDB, 'open') : null;
  const sendChat = okSend();
  render(<Room v={view()} sendChat={sendChat} />);
  openChat();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'secret words' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  fireEvent.click(screen.getByRole('button', { name: 'Raise a hand' }));
  fireEvent.click(screen.getByRole('button', { name: 'React' }));
  fireEvent.click(screen.getByRole('button', { name: 'React 👍' }));
  receive('g1', buildSignalEnvelope({ kind: 'hand', raised: true }));
  receive('g1', buildSignalEnvelope({ kind: 'react', emoji: '😂' }));
  expect(setItem.mock.calls.filter(([key]) => !String(key).startsWith('latch.pref.'))).toEqual([]);
  if (idb) expect(idb).not.toHaveBeenCalled();
  setItem.mockRestore();
  idb?.mockRestore();
});
