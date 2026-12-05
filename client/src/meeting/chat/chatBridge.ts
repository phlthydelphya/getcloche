import type { LegacyChatEvent, LegacyChatSend, LegacyDirectSend } from '../../legacy/adapter';
import {
  buildGroupEnvelope,
  buildSignalEnvelope,
  neutraliseBody,
  neutraliseName,
  parseGroupEnvelope,
  parseSignalEnvelope,
  type Reaction,
} from './chatEnvelope';
import { useChatStore } from './chatStore';
import { REACTION_MS, useSignalsStore } from '../signals/signalsStore';

/** Slice 3: the hand send waiting for its echo, and the seam it went out on, so a crossed or
    refused hand can be said again. Module state for the one call a tab holds; reset clears it. */
let handRef: number | null = null;
let handSend: LegacyChatSend | null = null;
let handRetry: ReturnType<typeof setTimeout> | undefined;
const reactionTimers = new Set<ReturnType<typeof setTimeout>>();

function showReaction(from: string, emoji: Reaction): void {
  const key = useSignalsStore.getState().addReaction(from, emoji);
  const timer = setTimeout(() => {
    reactionTimers.delete(timer);
    useSignalsStore.getState().dropReaction(key);
  }, REACTION_MS);
  reactionTimers.add(timer);
}

function resendHand(): void {
  if (handSend) sendHand(useSignalsStore.getState().raised, handSend);
}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** The adapter-seam client (UX-03/04 §6): legacy chat events in, store writes out. */
export function handleLegacyChatEvent(event: LegacyChatEvent): void {
  const store = useChatStore.getState();
  switch (event.type) {
    case 'received': {
      const env = parseGroupEnvelope(event.data);
      if (!env) {
        // Slice 3: a hand or a reaction. The sender is the MLS identity, never a name.
        const signal = parseSignalEnvelope(event.data);
        if (signal?.kind === 'hand') useSignalsStore.getState().setHand(event.from.clientId, signal.raised);
        else if (signal?.kind === 'react') showReaction(event.from.clientId, signal.emoji);
        return; // anything else is dropped: malformed, oversize, unknown kind, or carrying `to`
      }
      // Slice 6: a guest's text while a moderator has guest chat off.
      if (event.from.textOff) return;
      const key = `${hex(event.from.signatureKey)}:${env.id}`;
      store.received(
        {
          id: key,
          threadId: 'room',
          fromYou: false,
          ...(event.from.rosterName !== undefined ? { fromName: neutraliseName(event.from.rosterName) } : {}),
          ...(env.name !== undefined ? { claimedName: neutraliseName(env.name) } : {}),
          fromHost: event.from.isHost,
          body: neutraliseBody(env.body),
          ts: env.ts,
        },
        key,
      );
      return;
    }
    case 'direct-received': {
      // Inside a pair group only messages count: no hands, reactions or names ride there.
      const env = parseGroupEnvelope(event.data);
      if (!env || event.from.textOff) return;
      const key = `${hex(event.from.signatureKey)}:dm:${env.id}`;
      store.received(
        {
          id: key,
          threadId: `dm:${event.from.clientId}`,
          fromYou: false,
          ...(event.from.rosterName !== undefined ? { fromName: neutraliseName(event.from.rosterName) } : {}),
          fromHost: event.from.isHost,
          body: neutraliseBody(env.body),
          ts: env.ts,
        },
        key,
      );
      return;
    }
    case 'direct-refused':
      store.refusedDirect(event.ref, event.reason);
      return;
    case 'delivered':
      if (event.ref === handRef) {
        handRef = null;
        // Sealed before a commit the server ordered first: no one could open it, so say it again.
        if (event.crossed) resendHand();
        return;
      }
      store.delivered(event.ref, event.crossed);
      return;
    case 'refused':
      if (event.ref === handRef) {
        handRef = null;
        clearTimeout(handRetry);
        handRetry = setTimeout(resendHand, event.retryAfterMs || 1000);
        return;
      }
      store.refused(event.ref, event.reason);
      return;
    case 'reset':
      handRef = null;
      handSend = null;
      clearTimeout(handRetry);
      for (const timer of reactionTimers) clearTimeout(timer);
      reactionTimers.clear();
      useSignalsStore.getState().reset();
      store.reset();
      return;
  }
}

/** Seal and send one group message, and show it as ours. false when nothing went out. */
export function sendGroupMessage(
  body: string,
  name: string | undefined,
  send: LegacyChatSend,
  now = Date.now(),
  id: string = crypto.randomUUID(),
): boolean {
  const clean = neutraliseBody(body);
  const store = useChatStore.getState();
  const mine = { id: `self:${id}`, threadId: 'room' as const, fromYou: true, body: clean, ts: now };
  const bytes = buildGroupEnvelope({ id, ts: now, body: clean, ...(name !== undefined ? { name: neutraliseName(name) } : {}) });
  if (!bytes) {
    store.addNotSent(mine, 'size');
    return false;
  }
  const result = send(bytes);
  if (!result.ok) {
    store.addNotSent(mine, 'offline');
    return false;
  }
  store.sent(mine, result.ref);
  return true;
}

/** Direct chats: seal and send one message to one person, and show it as ours in their thread.
    false when nothing went out. The envelope is the room's, without a name: the pair knows who. */
export function sendDirectMessage(
  peerId: string,
  body: string,
  send: LegacyDirectSend,
  now = Date.now(),
  id: string = crypto.randomUUID(),
): boolean {
  const clean = neutraliseBody(body);
  const store = useChatStore.getState();
  const mine = { id: `self:${id}`, threadId: `dm:${peerId}` as const, fromYou: true, body: clean, ts: now };
  const bytes = buildGroupEnvelope({ id, ts: now, body: clean });
  if (!bytes) {
    store.addNotSent(mine, 'size');
    return false;
  }
  const result = send(peerId, bytes);
  if (!result.ok) {
    store.addNotSent(mine, result.reason === 'gone' ? 'gone' : result.reason === 'rate' ? 'rate' : 'offline');
    return false;
  }
  store.sentDirect(mine, result.ref);
  return true;
}

/** Slice 3: raise or lower our hand for the room. false, and no change, when nothing went out. */
export function sendHand(raised: boolean, send: LegacyChatSend): boolean {
  const result = send(buildSignalEnvelope({ kind: 'hand', raised }));
  if (!result.ok) return false;
  clearTimeout(handRetry);
  handSend = send;
  handRef = result.ref;
  useSignalsStore.getState().setRaised(raised);
  return true;
}

/** Say a raised hand again. Called on each new epoch, so someone just let in can read it. */
export function announceHand(send: LegacyChatSend): void {
  if (useSignalsStore.getState().raised) sendHand(true, send);
}

/** Slice 3: one reaction, shown over our own tile at once. false when nothing went out. */
export function sendReaction(emoji: Reaction, selfId: string, send: LegacyChatSend): boolean {
  const result = send(buildSignalEnvelope({ kind: 'react', emoji }));
  if (!result.ok) return false;
  showReaction(selfId, emoji);
  return true;
}
