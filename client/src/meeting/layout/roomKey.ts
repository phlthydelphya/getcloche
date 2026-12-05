import { useSyncExternalStore } from 'react';

/** What the room's lines follow (cloche-ds Lines and motion), read from the page and never decided
    here: the privacy mark's own attributes (`data-security`, and `data-epoch` once verified, on the
    status pill LegacyRoom.tsx draws) and whether a knock card is up (app.js `.host-knock`). The lines
    only show what the call already says; nothing here can make a seat look keyed by itself. */
export type RoomKey = {
  /** The privacy mark says this call's keys are in place. */
  verified: boolean;
  /** The verified call's key epoch, or null while settling in or after the line is lost. */
  epoch: string | null;
  /** Someone is at the door: a knock card is showing to the host. */
  knocking: boolean;
};

const NONE: RoomKey = { verified: false, epoch: null, knocking: false };
let current: RoomKey = NONE;
const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;

function read(): RoomKey {
  if (typeof document === 'undefined') return NONE;
  const mark = document.querySelector('.latch-room [data-security]');
  const verified = mark?.getAttribute('data-security') === 'verified';
  return {
    verified,
    epoch: verified ? mark?.getAttribute('data-epoch') ?? null : null,
    knocking: document.querySelector('.latch-room .host-knock') !== null,
  };
}

function refresh() {
  const next = read();
  if (next.verified === current.verified && next.epoch === current.epoch && next.knocking === current.knocking) return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!observer && typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    // One observer for every seat and the grid: the mark can re-render or remount (a layout change),
    // and a knock card comes and goes, so watch the tree, but only these attributes.
    observer = new MutationObserver(refresh);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-security', 'data-epoch'],
    });
  }
  // Read the page after this commit, not inside it: a store change during React's commit would
  // count as a nested update.
  const first = setTimeout(refresh, 0);
  return () => {
    clearTimeout(first);
    listeners.delete(listener);
    if (!listeners.size) {
      observer?.disconnect();
      observer = null;
      current = NONE;
    }
  };
}

export function useRoomKey(): RoomKey {
  return useSyncExternalStore(subscribe, () => current, () => NONE);
}
