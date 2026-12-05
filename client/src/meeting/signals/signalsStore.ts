import { create } from 'zustand';
import type { Reaction } from '../chat/chatEnvelope';

/** How long a reaction floats over its sender's tile. */
export const REACTION_MS = 4000;
/** Reactions on screen at once, oldest dropped first: a burst can't pile up. */
export const MAX_REACTIONS = 24;

export type FloatingReaction = { key: number; from: string; emoji: Reaction };

type SignalsStore = {
  /** Our own hand. */
  raised: boolean;
  /** Other members' raised hands, by clientId (the MLS identity). */
  hands: Record<string, true>;
  reactions: FloatingReaction[];
  nextKey: number;
  setRaised(raised: boolean): void;
  setHand(from: string, raised: boolean): void;
  /** Adds one reaction and returns its key. */
  addReaction(from: string, emoji: Reaction): number;
  dropReaction(key: number): void;
  /** Forget the hands of anyone no longer in the room. */
  keepOnly(ids: readonly string[]): void;
  reset(): void;
};

const EMPTY = { raised: false, hands: {} as Record<string, true>, reactions: [] as FloatingReaction[], nextKey: 0 };

/** Slice 3: hands and reactions for this call only. Memory, never storage; reset at call end. */
export const useSignalsStore = create<SignalsStore>()((set, get) => ({
  ...EMPTY,
  setRaised: raised => set({ raised }),
  setHand: (from, raised) =>
    set(s => {
      if (raised === (s.hands[from] === true)) return s;
      const hands = { ...s.hands };
      if (raised) hands[from] = true;
      else delete hands[from];
      return { hands };
    }),
  addReaction: (from, emoji) => {
    const key = get().nextKey + 1;
    set(s => ({ nextKey: key, reactions: [...s.reactions, { key, from, emoji }].slice(-MAX_REACTIONS) }));
    return key;
  },
  dropReaction: key => set(s => ({ reactions: s.reactions.filter(r => r.key !== key) })),
  keepOnly: ids =>
    set(s => {
      const keep = new Set(ids);
      const gone = Object.keys(s.hands).filter(id => !keep.has(id));
      if (!gone.length) return s;
      const hands = { ...s.hands };
      for (const id of gone) delete hands[id];
      return { hands };
    }),
  reset: () => set({ ...EMPTY }),
}));
