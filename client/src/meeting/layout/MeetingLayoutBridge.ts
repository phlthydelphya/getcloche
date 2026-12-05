import { useLayoutStore } from './layoutStore';
import type { LayoutParticipantTile } from './types';

/**
 * What the bridge reads from the legacy call's view (CallView in
 * client/src/legacy/adapter.ts). It is structural, so the layout package
 * doesn't import the legacy client.
 */
export interface BridgeView {
  role: 'host' | 'guest' | null;
  mic: boolean | null;
  camera: boolean | null;
  people: readonly { id: string; name?: string; isYou: boolean; role?: 'host' | 'cohost' | 'guest'; camera?: boolean; mic?: boolean }[];
  tiles?: readonly { id: string; stream: MediaStream }[];
  remoteShareIds?: readonly string[];
  spotlight?: { ids: readonly string[]; seq: number } | null;
  multiPin?: { all: boolean; granted: boolean } | null;
  localStream?: MediaStream | null;
  /** This member's own screen share (video only, muted), while it shares; null otherwise. */
  localShare?: MediaStream | null;
}

export interface LayoutFeed {
  /** Everyone, self first, then the roster, then any video the roster doesn't name yet. */
  tiles: LayoutParticipantTile[];
  /** The screen share on show, if any; its id is `<clientId>.share`. The first of `screens`. */
  screen: LayoutParticipantTile | null;
  /**
   * The shares on the content stage, side by side: every pinned share in pin
   * order, or the first share when none is pinned. Empty without a share.
   */
  screens: LayoutParticipantTile[];
}

const SHARE_SUFFIX = '.share';

/** The id of this member's own share tile, `<own clientId>.share`, while it shares. */
function localShareId(view: BridgeView): string | null {
  const self = view.people.find((person) => person.isYou);
  return view.localShare && self ? `${self.id}${SHARE_SUFFIX}` : null;
}

function remoteShareTileIds(view: BridgeView): readonly string[] {
  return view.remoteShareIds?.map(id => `${id}${SHARE_SUFFIX}`)
    ?? (view.tiles ?? []).filter(tile => tile.id.endsWith(SHARE_SUFFIX)).map(tile => tile.id);
}

/**
 * Maps the view to layout tiles. Pure: app.js decides which video shows, and
 * this only names it. A remote mic is what that member said; null until it has said.
 * `pinnedIds` is this member's local pin list; it picks the stage shares.
 */
export function toLayoutFeed(
  view: BridgeView,
  unnamedLabel = 'Guest',
  pinnedIds: readonly string[] = [],
): LayoutFeed {
  const streams = new Map((view.tiles ?? []).map((tile) => [tile.id, tile.stream]));
  const names = new Map(view.people.map((person) => [person.id, person.name]));
  const tiles: LayoutParticipantTile[] = view.people.map((person) => {
    const stream = person.isYou ? view.localStream ?? null : streams.get(person.id) ?? null;
    return {
      id: person.id,
      name: person.name ?? (person.isYou ? 'You' : unnamedLabel),
      stream,
      isLocal: person.isYou,
      isScreen: false,
      role: person.role,
      // A member who said its camera is resting shows its still life to everyone, not a black window.
      videoEnabled: person.isYou ? view.camera === true : (person.camera ?? (stream !== null)),
      audioEnabled: person.isYou ? view.mic : (person.mic ?? null),
      speaking: false,
    };
  });
  const listed = new Set(view.people.map((person) => person.id));
  for (const [id, stream] of streams) {
    if (!id.endsWith(SHARE_SUFFIX) && !listed.has(id)) {
      // Video can arrive before the roster names its sender; show it anyway.
      tiles.push({
        id,
        name: unnamedLabel,
        stream,
        isLocal: false,
        isScreen: false,
        videoEnabled: true,
        audioEnabled: null,
        speaking: false,
      });
    }
  }
  for (const id of remoteShareTileIds(view)) {
    const owner = id.slice(0, -SHARE_SUFFIX.length);
    const shareOwnerName = names.get(owner) ?? unnamedLabel;
    tiles.push({
      id,
      name: `${shareOwnerName}'s screen`,
      shareOwnerName,
      stream: streams.get(id) ?? null,
      isLocal: false,
      isScreen: true,
      videoEnabled: true,
      audioEnabled: null,
      speaking: false,
    });
  }
  // The sharer's own screen counts as a share on its own device too, after the others'.
  const ownShare = localShareId(view);
  if (ownShare && view.localShare) {
    tiles.push({
      id: ownShare,
      name: 'Your screen',
      shareOwnerName: 'You',
      stream: view.localShare,
      isLocal: true,
      isScreen: true,
      videoEnabled: true,
      audioEnabled: null,
      speaking: false,
    });
  }
  const shares = tiles.filter(tile => tile.isScreen);
  const pinnedShares = pinnedIds
    .map(id => shares.find(tile => tile.id === id))
    .filter((tile): tile is LayoutParticipantTile => tile !== undefined);
  const screens = pinnedShares.length > 0 ? pinnedShares : shares.slice(0, 1);
  return {
    tiles,
    screen: screens[0] ?? null,
    screens,
  };
}

export interface LayoutBridge {
  /** Pushes the view's share owner, host seat and present people into the store. */
  update(view: BridgeView): void;
  /** Ends the call's layout state, so nothing leaks into the next room. */
  detach(): void;
}

export function attachLayoutBridge(store = useLayoutStore): LayoutBridge {
  return {
    update(view) {
      const state = store.getState();
      const shares = remoteShareTileIds(view);
      const ownShare = localShareId(view);
      const shareId = shares[0] ?? ownShare;
      const owner = shareId ? shareId.slice(0, -SHARE_SUFFIX.length) : null;
      if (state.screenShareOwnerId !== owner) {
        state.setScreenShareOwner(owner);
      }
      const isHost = view.role === 'host';
      if (state.multiPin.isHost !== isHost) {
        state.setMultiPin({ isHost });
      }
      // UX-01 §2: the store keeps the newest seq and applies Q1's one override itself.
      if (view.spotlight) {
        store.getState().applySpotlight({ ids: [...view.spotlight.ids], seq: view.spotlight.seq });
      }
      if (view.multiPin) {
        const { all, granted } = store.getState().multiPin;
        if (all !== view.multiPin.all || granted !== view.multiPin.granted) {
          store.getState().setMultiPin({ all: view.multiPin.all, granted: view.multiPin.granted });
        }
      }
      // A pin on someone who has left would hold the stage for nobody.
      const present = new Set([
        ...view.people.map((person) => person.id),
        ...(view.tiles ?? []).filter(tile => !tile.id.endsWith(SHARE_SUFFIX)).map(tile => tile.id),
        ...shares,
        ...(ownShare ? [ownShare] : []),
      ]);
      store.getState().pruneCustomOrder(present);
      for (const id of store.getState().pinnedIds) {
        if (!present.has(id)) {
          store.getState().pinParticipant(id);
        }
      }
      // Nor should a hide outlive the person: someone who comes back is shown again.
      for (const id of store.getState().hiddenIds) {
        if (!present.has(id)) {
          store.getState().toggleHidden(id);
        }
      }
    },
    detach() {
      store.getState().reset();
    },
  };
}
