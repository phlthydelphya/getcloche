import { create } from 'zustand';
import type { ChatMessage as PanelMessage, ChatThreadId } from './types';

/** The merged ChatMessage plus plan Task 3's fields. Space Bunny adds them to types.ts (Q-C); until
    that lands, this lane declares them here, and the intersection collapses to ChatMessage after. */
export type ChatMessage = PanelMessage & {
  claimedName?: string;
  fromHost?: boolean;
  notSent?: PanelMessage['notSent'];
};

/** Messages kept in memory, oldest dropped first: a long meeting stays bounded (plan Review Focus 5). */
export const MAX_KEPT = 500;

type ChatStore = {
  messages: ChatMessage[];
  /** `${signatureKeyHex}:${id}` of received messages kept (amendment §3.4). */
  keys: string[];
  /** Our sends waiting for their echo or refusal: ref -> message id. */
  refs: Record<number, string>;
  /** Direct chats: our direct sends, ref -> message id. A direct send has no echo; only a refusal names it. */
  directRefs: Record<number, string>;
  unread: number;
  open: boolean;
  /** The thread on show. */
  active: ChatThreadId;
  /** Direct chats: the people with a thread, by clientId, in the order their threads began. */
  directs: string[];
  /** Unread per thread, counted while that thread is not the one on show in an open panel. */
  threadUnread: Record<string, number>;
  received(message: ChatMessage, key: string): void;
  sent(message: ChatMessage, ref: number): void;
  sentDirect(message: ChatMessage, ref: number): void;
  addNotSent(message: ChatMessage, reason: NonNullable<ChatMessage['notSent']>): void;
  delivered(ref: number, crossed: boolean): void;
  refused(ref: number, reason: 'size' | 'rate'): void;
  refusedDirect(ref: number, reason: NonNullable<ChatMessage['notSent']>): void;
  setOpen(open: boolean): void;
  setActive(id: ChatThreadId): void;
  /** Open (or return to) a direct thread with one person and show it. */
  startDirect(personId: string): void;
  reset(): void;
};

const EMPTY = {
  messages: [] as ChatMessage[],
  keys: [] as string[],
  refs: {} as Record<number, string>,
  directRefs: {} as Record<number, string>,
  unread: 0,
  open: false,
  active: 'room' as ChatThreadId,
  directs: [] as string[],
  threadUnread: {} as Record<string, number>,
};

const peerOf = (id: ChatThreadId) => (id === 'room' ? null : id.slice('dm:'.length));
const withDirect = (directs: string[], id: ChatThreadId) => {
  const peer = peerOf(id);
  return peer === null || directs.includes(peer) ? directs : [...directs, peer];
};
const cleared = (counts: Record<string, number>, id: string) => (counts[id] ? { ...counts, [id]: 0 } : counts);
/** Our direct refs, newest MAX_KEPT only: a long call stays bounded. */
const keepRefs = (refs: Record<number, string>) => {
  const keys = Object.keys(refs).map(Number);
  if (keys.length <= MAX_KEPT) return refs;
  const next: Record<number, string> = {};
  for (const k of keys.sort((a, b) => a - b).slice(-MAX_KEPT)) next[k] = refs[k];
  return next;
};

const mark = (messages: ChatMessage[], id: string | undefined, patch: Partial<ChatMessage>) =>
  id === undefined ? messages : messages.map(m => (m.id === id ? { ...m, ...patch } : m));

const without = (refs: Record<number, string>, ref: number) => {
  const next = { ...refs };
  delete next[ref];
  return next;
};

/** Chat for this call only: memory, never storage (UX-03/04 §6 privacy posture). */
export const useChatStore = create<ChatStore>()(set => ({
  ...EMPTY,
  received: (message, key) =>
    set(s => {
      if (s.keys.includes(key)) return s;
      const viewing = s.open && s.active === message.threadId;
      return {
        messages: [...s.messages, message].slice(-MAX_KEPT),
        keys: [...s.keys, key].slice(-MAX_KEPT),
        unread: s.open ? 0 : s.unread + 1,
        directs: withDirect(s.directs, message.threadId),
        threadUnread: viewing ? s.threadUnread : { ...s.threadUnread, [message.threadId]: (s.threadUnread[message.threadId] ?? 0) + 1 },
      };
    }),
  sent: (message, ref) => set(s => ({ messages: [...s.messages, message].slice(-MAX_KEPT), refs: { ...s.refs, [ref]: message.id } })),
  sentDirect: (message, ref) =>
    set(s => ({
      messages: [...s.messages, message].slice(-MAX_KEPT),
      directRefs: keepRefs({ ...s.directRefs, [ref]: message.id }),
      directs: withDirect(s.directs, message.threadId),
    })),
  addNotSent: (message, reason) =>
    set(s => ({ messages: [...s.messages, { ...message, notSent: reason }].slice(-MAX_KEPT), directs: withDirect(s.directs, message.threadId) })),
  delivered: (ref, crossed) =>
    set(s => ({ messages: crossed ? mark(s.messages, s.refs[ref], { mayNotHaveArrived: true }) : s.messages, refs: without(s.refs, ref) })),
  refused: (ref, reason) => set(s => ({ messages: mark(s.messages, s.refs[ref], { notSent: reason }), refs: without(s.refs, ref) })),
  refusedDirect: (ref, reason) =>
    set(s => ({ messages: mark(s.messages, s.directRefs[ref], { notSent: reason }), directRefs: without(s.directRefs, ref) })),
  setOpen: open =>
    set(s => ({ open, unread: open ? 0 : s.unread, threadUnread: open ? cleared(s.threadUnread, s.active) : s.threadUnread })),
  setActive: id =>
    set(s => ({ active: id, directs: withDirect(s.directs, id), threadUnread: s.open ? cleared(s.threadUnread, id) : s.threadUnread })),
  startDirect: personId => set(s => {
    const id: ChatThreadId = `dm:${personId}`;
    return { active: id, directs: withDirect(s.directs, id), threadUnread: s.open ? cleared(s.threadUnread, id) : s.threadUnread };
  }),
  reset: () => set({ ...EMPTY }),
}));
