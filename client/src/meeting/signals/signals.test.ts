import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { announceHand, handleLegacyChatEvent, sendGroupMessage, sendHand, sendReaction } from '../chat/chatBridge';
import { buildGroupEnvelope, buildSignalEnvelope, parseGroupEnvelope, parseSignalEnvelope } from '../chat/chatEnvelope';
import { useChatStore } from '../chat/chatStore';
import { MAX_REACTIONS, REACTION_MS, useSignalsStore } from './signalsStore';

const enc = new TextEncoder();
const from = (clientId: string) => ({ clientId, signatureKey: new Uint8Array([clientId.length]), isHost: false });
const received = (clientId: string, data: Uint8Array) => handleLegacyChatEvent({ type: 'received', data, from: from(clientId) });
const raw = (value: unknown) => enc.encode(JSON.stringify(value));

beforeEach(() => {
  vi.useFakeTimers();
  handleLegacyChatEvent({ type: 'reset' });
});
afterEach(() => {
  handleLegacyChatEvent({ type: 'reset' });
  vi.useRealTimers();
});

it('S3.E1: a hand, a reaction and a short message seal to the same padded size', () => {
  const hand = buildSignalEnvelope({ kind: 'hand', raised: true });
  const react = buildSignalEnvelope({ kind: 'react', emoji: '👍' });
  const msg = buildGroupEnvelope({ id: 'x', ts: 0, body: 'hi' })!;
  expect(hand.length).toBe(256);
  expect(react.length).toBe(hand.length);
  expect(msg.length).toBe(hand.length);
});

it('S3.E2: the signal parser takes only a boolean hand or a listed reaction', () => {
  expect(parseSignalEnvelope(buildSignalEnvelope({ kind: 'hand', raised: false }))).toEqual({ kind: 'hand', raised: false });
  expect(parseSignalEnvelope(buildSignalEnvelope({ kind: 'react', emoji: '❤️' }))).toEqual({ kind: 'react', emoji: '❤️' });
  expect(parseSignalEnvelope(raw({ v: 2, kind: 'hand', raised: 'yes' }))).toBeNull();
  expect(parseSignalEnvelope(raw({ v: 2, kind: 'react', emoji: '<img src=x>' }))).toBeNull();
  expect(parseSignalEnvelope(raw({ v: 1, kind: 'hand', raised: true }))).toBeNull();
  expect(parseSignalEnvelope(raw({ v: 2, kind: 'hand', raised: true, to: 'g1' }))).toBeNull();
  expect(parseSignalEnvelope(new Uint8Array([0xff, 0xfe]))).toBeNull();
  // Neither parser reads the other's kinds.
  expect(parseGroupEnvelope(buildSignalEnvelope({ kind: 'hand', raised: true }))).toBeNull();
  expect(parseSignalEnvelope(buildGroupEnvelope({ id: 'x', ts: 0, body: 'hi' })!)).toBeNull();
});

it('S3.B1: a received hand goes up and down by MLS sender, and never reaches chat', () => {
  received('g1', buildSignalEnvelope({ kind: 'hand', raised: true }));
  expect(useSignalsStore.getState().hands).toEqual({ g1: true });
  expect(useChatStore.getState().messages).toHaveLength(0);
  expect(useChatStore.getState().unread).toBe(0);
  received('g1', buildSignalEnvelope({ kind: 'hand', raised: false }));
  expect(useSignalsStore.getState().hands).toEqual({});
});

it('S3.B2: a received reaction floats for REACTION_MS, then goes', () => {
  received('g1', buildSignalEnvelope({ kind: 'react', emoji: '👏' }));
  expect(useSignalsStore.getState().reactions.map(r => [r.from, r.emoji])).toEqual([['g1', '👏']]);
  expect(useChatStore.getState().messages).toHaveLength(0);
  vi.advanceTimersByTime(REACTION_MS);
  expect(useSignalsStore.getState().reactions).toEqual([]);
});

it('S3.B3: a burst of reactions stays bounded', () => {
  for (let i = 0; i < MAX_REACTIONS + 10; i++) received('g1', buildSignalEnvelope({ kind: 'react', emoji: '😂' }));
  expect(useSignalsStore.getState().reactions).toHaveLength(MAX_REACTIONS);
});

it('S3.B4: an unknown or malformed signal is dropped and changes nothing', () => {
  received('g1', raw({ v: 2, kind: 'hand', raised: 1 }));
  received('g1', raw({ v: 2, kind: 'react', emoji: '🔥' }));
  expect(useSignalsStore.getState().hands).toEqual({});
  expect(useSignalsStore.getState().reactions).toEqual([]);
});

it('S3.B5: raising a hand sends a sealed-ready hand envelope; a failed send changes nothing', () => {
  const send = vi.fn().mockReturnValue({ ok: true, ref: 1 });
  expect(sendHand(true, send)).toBe(true);
  expect(parseSignalEnvelope(send.mock.calls[0][0])).toEqual({ kind: 'hand', raised: true });
  expect(useSignalsStore.getState().raised).toBe(true);
  const offline = vi.fn().mockReturnValue({ ok: false, reason: 'not-ready' });
  expect(sendHand(false, offline)).toBe(false);
  expect(useSignalsStore.getState().raised).toBe(true);
});

it('S3.B6: a crossed hand is said again; a delivered one is not', () => {
  let ref = 0;
  const send = vi.fn((_bytes: Uint8Array) => ({ ok: true as const, ref: ++ref }));
  sendHand(true, send);
  handleLegacyChatEvent({ type: 'delivered', ref: 1, crossed: false });
  expect(send).toHaveBeenCalledTimes(1);
  sendHand(false, send);
  handleLegacyChatEvent({ type: 'delivered', ref: 2, crossed: true });
  expect(send).toHaveBeenCalledTimes(3);
  expect(parseSignalEnvelope(send.mock.calls[2][0])).toEqual({ kind: 'hand', raised: false });
});

it('S3.B7: a refused hand is said again after retryAfterMs, with the state at that moment', () => {
  let ref = 0;
  const send = vi.fn((_bytes: Uint8Array) => ({ ok: true as const, ref: ++ref }));
  sendHand(true, send);
  handleLegacyChatEvent({ type: 'refused', ref: 1, reason: 'rate', retryAfterMs: 1500 });
  vi.advanceTimersByTime(1499);
  expect(send).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(send).toHaveBeenCalledTimes(2);
  expect(parseSignalEnvelope(send.mock.calls[1][0])).toEqual({ kind: 'hand', raised: true });
});

it('S3.B8: a hand refusal leaves chat messages alone, and a chat refusal leaves the hand alone', () => {
  let ref = 0;
  const send = vi.fn((_bytes: Uint8Array) => ({ ok: true as const, ref: ++ref }));
  sendGroupMessage('hello', undefined, send, 0, 'm1');
  sendHand(true, send);
  handleLegacyChatEvent({ type: 'refused', ref: 2, reason: 'rate', retryAfterMs: 10 });
  expect(useChatStore.getState().messages[0].notSent).toBeUndefined();
  handleLegacyChatEvent({ type: 'refused', ref: 1, reason: 'rate', retryAfterMs: 10 });
  expect(useChatStore.getState().messages[0].notSent).toBe('rate');
});

it('S3.B9: announceHand speaks only while the hand is up', () => {
  const send = vi.fn().mockReturnValue({ ok: true, ref: 1 });
  announceHand(send);
  expect(send).not.toHaveBeenCalled();
  sendHand(true, send);
  announceHand(send);
  expect(send).toHaveBeenCalledTimes(2);
});

it('S3.B10: our reaction shows over our own tile at once; a failed one shows nothing', () => {
  const send = vi.fn().mockReturnValue({ ok: true, ref: 1 });
  expect(sendReaction('👍', 'me', send)).toBe(true);
  expect(parseSignalEnvelope(send.mock.calls[0][0])).toEqual({ kind: 'react', emoji: '👍' });
  expect(useSignalsStore.getState().reactions.map(r => r.from)).toEqual(['me']);
  expect(sendReaction('👍', 'me', vi.fn().mockReturnValue({ ok: false, reason: 'offline' }))).toBe(false);
  expect(useSignalsStore.getState().reactions).toHaveLength(1);
});

it('S3.B11: reset wipes hands, reactions, our hand and any pending retry', () => {
  let ref = 0;
  const send = vi.fn((_bytes: Uint8Array) => ({ ok: true as const, ref: ++ref }));
  sendHand(true, send);
  received('g1', buildSignalEnvelope({ kind: 'hand', raised: true }));
  received('g1', buildSignalEnvelope({ kind: 'react', emoji: '👍' }));
  handleLegacyChatEvent({ type: 'refused', ref: 1, reason: 'rate', retryAfterMs: 100 });
  handleLegacyChatEvent({ type: 'reset' });
  const s = useSignalsStore.getState();
  expect([s.raised, s.hands, s.reactions]).toEqual([false, {}, []]);
  vi.advanceTimersByTime(REACTION_MS);
  expect(send).toHaveBeenCalledTimes(1);
});

it('S3.B12: keepOnly forgets the hands of people who left', () => {
  received('g1', buildSignalEnvelope({ kind: 'hand', raised: true }));
  received('g2', buildSignalEnvelope({ kind: 'hand', raised: true }));
  useSignalsStore.getState().keepOnly(['me', 'g2']);
  expect(useSignalsStore.getState().hands).toEqual({ g2: true });
});
