import { beforeEach, expect, it, vi } from 'vitest';
import { buildGroupEnvelope } from './chatEnvelope';
import { handleLegacyChatEvent, sendDirectMessage, sendGroupMessage } from './chatBridge';
import { useChatStore } from './chatStore';

const from = (over = {}) => ({ clientId: 'alice', signatureKey: new Uint8Array([1, 2]), isHost: false, ...over });
const envelope = (over = {}) => buildGroupEnvelope({ id: 'i1', ts: 9, body: 'hello', ...over })!;
beforeEach(() => useChatStore.getState().reset());

it('B5.4: the author is the MLS roster name; the envelope name is only a claimed label; the badge follows MLS', () => {
  handleLegacyChatEvent({ type: 'received', data: envelope({ name: 'Host' }), from: from({ rosterName: 'Ali\u202Ece' }) });
  const [msg] = useChatStore.getState().messages;
  expect(msg.fromName).toBe('Ali\uFFFDce');
  expect(msg.claimedName).toBe('Host');
  expect(msg.fromHost).toBe(false);
  expect(msg.id).toBe('0102:i1');
});

it('B5.4c: a received body takes the body rule, which keeps \\n (build review B2)', () => {
  handleLegacyChatEvent({ type: 'received', data: envelope({ body: 'a\nb‮c' }), from: from() });
  expect(useChatStore.getState().messages[0].body).toBe('a\nb�c');
});

it('B5.4d: a claimed name takes the name rule, which also replaces \\n and U+200D (build review B3)', () => {
  handleLegacyChatEvent({ type: 'received', data: envelope({ name: 'A\nB‍C‮' }), from: from() });
  expect(useChatStore.getState().messages[0].claimedName).toBe('A�B�C�');
});

it('B5.4b: a guest sees no roster name, so the author is left for the "Guest" label', () => {
  handleLegacyChatEvent({ type: 'received', data: envelope({ name: 'Ada' }), from: from() });
  expect(useChatStore.getState().messages[0].fromName).toBeUndefined();
});

it('B5.10: a malformed envelope is dropped', () => {
  handleLegacyChatEvent({ type: 'received', data: new TextEncoder().encode('{"v":2,"kind":"msg","to":"x","id":"a","body":"b"}'), from: from() });
  expect(useChatStore.getState().messages).toHaveLength(0);
});

it('B5.11: the same id from another sender is a different message', () => {
  handleLegacyChatEvent({ type: 'received', data: envelope(), from: from() });
  handleLegacyChatEvent({ type: 'received', data: envelope({ body: 'other' }), from: from({ signatureKey: new Uint8Array([9]) }) });
  expect(useChatStore.getState().messages.map(x => x.body)).toEqual(['hello', 'other']);
});

it('B5.12: sendGroupMessage sends the neutralised envelope and shows our message', () => {
  const send = vi.fn().mockReturnValue({ ok: true, ref: 4 });
  expect(sendGroupMessage('hi\u202E', 'Ada', send, 7, 'id7')).toBe(true);
  const sent = new TextDecoder().decode(send.mock.calls[0][0] as Uint8Array);
  expect(JSON.parse(sent)).toEqual({ v: 2, id: 'id7', ts: 7, kind: 'msg', body: 'hi\uFFFD', name: 'Ada' });
  expect(useChatStore.getState().messages[0]).toMatchObject({ id: 'self:id7', fromYou: true, body: 'hi\uFFFD' });
});

it('B5.12b: the name we send takes the name rule (build review B7)', () => {
  const send = vi.fn().mockReturnValue({ ok: true, ref: 5 });
  sendGroupMessage('hi', 'A\nB‮', send, 7, 'id9');
  expect(JSON.parse(new TextDecoder().decode(send.mock.calls[0][0] as Uint8Array)).name).toBe('A�B�');
});

it('B5.13: a send the session refuses shows as not sent, offline', () => {
  sendGroupMessage('hi', undefined, () => ({ ok: false, reason: 'offline' }), 7, 'id8');
  expect(useChatStore.getState().messages[0].notSent).toBe('offline');
});

it('B5.14: reset from the session empties the store', () => {
  handleLegacyChatEvent({ type: 'received', data: envelope(), from: from() });
  handleLegacyChatEvent({ type: 'reset' });
  expect(useChatStore.getState().messages).toHaveLength(0);
});

it('Slice 6: a textOff sender\'s text is dropped, but its hand still goes up', async () => {
  const { buildSignalEnvelope } = await import('./chatEnvelope');
  const { useSignalsStore } = await import('../signals/signalsStore');
  handleLegacyChatEvent({ type: 'received', data: envelope(), from: from({ textOff: true }) });
  expect(useChatStore.getState().messages).toHaveLength(0);
  handleLegacyChatEvent({ type: 'received', data: buildSignalEnvelope({ kind: 'hand', raised: true })!, from: from({ textOff: true }) });
  expect(useSignalsStore.getState().hands.alice).toBe(true);
  handleLegacyChatEvent({ type: 'received', data: envelope(), from: from() });
  expect(useChatStore.getState().messages).toHaveLength(1);
});

it('direct B1: a direct message goes to its sender\'s thread, keyed apart from room messages with the same id', () => {
  handleLegacyChatEvent({ type: 'received', data: envelope(), from: from() });
  handleLegacyChatEvent({ type: 'direct-received', data: envelope({ name: 'Host' }), from: from({ rosterName: 'Alice' }) });
  const [room, dm] = useChatStore.getState().messages;
  expect(room.threadId).toBe('room');
  expect(dm.threadId).toBe('dm:alice');
  expect(dm.id).toBe('0102:dm:i1');
  expect(dm.fromName).toBe('Alice');
  expect(dm.claimedName).toBeUndefined();
  expect(useChatStore.getState().directs).toEqual(['alice']);
});

it('direct B2: a hand, a reaction or a guest\'s text while guest chat is off never shows in a direct thread', () => {
  handleLegacyChatEvent({ type: 'direct-received', data: new TextEncoder().encode('{"v":2,"kind":"hand","raised":true}'), from: from() });
  handleLegacyChatEvent({ type: 'direct-received', data: envelope(), from: from({ textOff: true }) });
  expect(useChatStore.getState().messages).toEqual([]);
});

it('direct B3: sendDirectMessage seals the room envelope without a name and shows it as ours in their thread', () => {
  const send = vi.fn((_peer: string, _bytes: Uint8Array) => ({ ok: true as const, ref: 4 }));
  expect(sendDirectMessage('bob', 'hi bob', send, 5, 'm1')).toBe(true);
  const [peer, bytes] = send.mock.calls[0];
  expect(peer).toBe('bob');
  expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({ v: 2, id: 'm1', ts: 5, kind: 'msg', body: 'hi bob' });
  expect(useChatStore.getState().messages[0]).toMatchObject({ id: 'self:m1', threadId: 'dm:bob', fromYou: true });
  handleLegacyChatEvent({ type: 'direct-refused', ref: 4, reason: 'gone' });
  expect(useChatStore.getState().messages[0].notSent).toBe('gone');
});

it('direct B4: a send that cannot go out is kept as not sent, with the reason the call gave', () => {
  sendDirectMessage('bob', 'one', () => ({ ok: false, reason: 'gone' }));
  sendDirectMessage('bob', 'two', () => ({ ok: false, reason: 'not-ready' }));
  expect(useChatStore.getState().messages.map(m => m.notSent)).toEqual(['gone', 'offline']);
});
