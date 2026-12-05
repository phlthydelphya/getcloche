import { beforeEach, expect, it } from 'vitest';
import { MAX_KEPT, useChatStore } from './chatStore';
import type { ChatMessage } from './types';

const m = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({ id, threadId: 'room', fromYou: false, body: id, ts: 0, ...over });
beforeEach(() => useChatStore.getState().reset());

it('B5.5: a repeated (sender, id) is dropped and counts once as unread', () => {
  const s = useChatStore.getState();
  s.received(m('k:1'), 'k:1');
  s.received(m('k:1', { body: 'overwrite' }), 'k:1');
  expect(useChatStore.getState().messages.map(x => x.body)).toEqual(['k:1']);
  expect(useChatStore.getState().unread).toBe(1);
});

it('B5.6: keeps at most MAX_KEPT messages, newest last', () => {
  for (let i = 0; i < MAX_KEPT + 3; i++) useChatStore.getState().received(m(`k:${i}`), `k:${i}`);
  const { messages } = useChatStore.getState();
  expect(messages).toHaveLength(MAX_KEPT);
  expect(messages[messages.length - 1].id).toBe(`k:${MAX_KEPT + 2}`);
  expect(useChatStore.getState().keys).toHaveLength(MAX_KEPT); // build review B7
});

it('B5.6b: our own sends are kept to MAX_KEPT too (build review B7)', () => {
  for (let i = 0; i < MAX_KEPT + 3; i++) useChatStore.getState().sent(m(`self:${i}`, { fromYou: true }), i);
  const { messages } = useChatStore.getState();
  expect(messages).toHaveLength(MAX_KEPT);
  expect(messages[messages.length - 1].id).toBe(`self:${MAX_KEPT + 2}`);
});

it('B5.6c: the seen keys drop the oldest, so the newest sender ids still dedupe (re-vet R-B-3)', () => {
  for (let i = 0; i < MAX_KEPT + 3; i++) useChatStore.getState().received(m(`k:${i}`), `k:${i}`);
  const { keys } = useChatStore.getState();
  expect(keys[0]).toBe('k:3');
  expect(keys[keys.length - 1]).toBe(`k:${MAX_KEPT + 2}`);
  useChatStore.getState().received(m(`k:${MAX_KEPT + 2}`, { body: 'again' }), `k:${MAX_KEPT + 2}`);
  expect(useChatStore.getState().messages.filter(x => x.body === 'again')).toEqual([]);
});

it('B5.6d: messages that were not sent are kept to MAX_KEPT too (re-vet R-B-3)', () => {
  for (let i = 0; i < MAX_KEPT + 3; i++) useChatStore.getState().addNotSent(m(`self:${i}`, { fromYou: true }), 'offline');
  const { messages } = useChatStore.getState();
  expect(messages).toHaveLength(MAX_KEPT);
  expect(messages[messages.length - 1].id).toBe(`self:${MAX_KEPT + 2}`);
});

it('B5.7: unread counts only while closed; opening clears it', () => {
  useChatStore.getState().setOpen(true);
  useChatStore.getState().received(m('k:a'), 'k:a');
  expect(useChatStore.getState().unread).toBe(0);
  useChatStore.getState().setOpen(false);
  useChatStore.getState().received(m('k:b'), 'k:b');
  expect(useChatStore.getState().unread).toBe(1);
  useChatStore.getState().setOpen(true);
  expect(useChatStore.getState().unread).toBe(0);
});

it('B5.8: delivered-crossed and refused mark only our own message', () => {
  const s = useChatStore.getState();
  s.sent(m('self:1', { fromYou: true }), 1);
  s.sent(m('self:2', { fromYou: true }), 2);
  s.delivered(1, true);
  s.refused(2, 'rate');
  const [one, two] = useChatStore.getState().messages;
  expect(one.mayNotHaveArrived).toBe(true);
  expect(two.notSent).toBe('rate');
});

it('B5.8b: an echo spends its ref, so a later refusal for that ref marks nothing (build review B7)', () => {
  const s = useChatStore.getState();
  s.sent(m('self:1', { fromYou: true }), 1);
  s.delivered(1, false);
  s.refused(1, 'rate');
  expect(useChatStore.getState().messages[0].notSent).toBeUndefined();
  expect(useChatStore.getState().refs).toEqual({});
});

it('B5.8c: a refusal and a crossed echo each spend their ref too (re-vet R-B-3)', () => {
  const s = useChatStore.getState();
  s.sent(m('self:1', { fromYou: true }), 1);
  s.sent(m('self:2', { fromYou: true }), 2);
  s.refused(1, 'size');
  s.delivered(2, true);
  expect(useChatStore.getState().refs).toEqual({});
  s.delivered(1, true);
  s.refused(2, 'rate');
  const [one, two] = useChatStore.getState().messages;
  expect(one).toMatchObject({ notSent: 'size' });
  expect(one.mayNotHaveArrived).toBeUndefined();
  expect(two).toMatchObject({ mayNotHaveArrived: true });
  expect(two.notSent).toBeUndefined();
});

it('B5.9: reset empties everything', () => {
  useChatStore.getState().received(m('k:1'), 'k:1');
  useChatStore.getState().reset();
  expect(useChatStore.getState()).toMatchObject({ messages: [], unread: 0 });
});

it('direct S1: unread counts per thread, and only while that thread is not on show in an open panel', () => {
  const s = useChatStore.getState();
  s.setOpen(true);
  s.received(m('k:1'), 'k:1'); // Everyone is on show
  s.received(m('k:2', { threadId: 'dm:bob' }), 'k:2');
  expect(useChatStore.getState().threadUnread).toEqual({ 'dm:bob': 1 });
  expect(useChatStore.getState().unread).toBe(0);
  expect(useChatStore.getState().directs).toEqual(['bob']);
  s.setActive('dm:bob');
  expect(useChatStore.getState().threadUnread['dm:bob']).toBe(0);
  s.setOpen(false);
  s.received(m('k:3', { threadId: 'dm:bob' }), 'k:3');
  expect(useChatStore.getState().threadUnread['dm:bob']).toBe(1);
  s.setOpen(true);
  expect(useChatStore.getState().threadUnread['dm:bob']).toBe(0);
});

it('direct S2: startDirect shows the thread once; a direct refusal finds our send by its own ref', () => {
  const s = useChatStore.getState();
  s.startDirect('bob');
  s.startDirect('bob');
  expect(useChatStore.getState()).toMatchObject({ active: 'dm:bob', directs: ['bob'] });
  s.sent(m('self:room', { fromYou: true }), 1);
  s.sentDirect(m('self:dm', { fromYou: true, threadId: 'dm:bob' }), 1);
  s.refusedDirect(1, 'rate');
  const byId = Object.fromEntries(useChatStore.getState().messages.map(x => [x.id, x.notSent]));
  expect(byId).toEqual({ 'self:room': undefined, 'self:dm': 'rate' });
  s.reset();
  expect(useChatStore.getState()).toMatchObject({ active: 'room', directs: [], threadUnread: {} });
});
