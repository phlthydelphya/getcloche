import { create } from 'zustand';
import { LayoutEngine, moveTile, type LayoutEngineInput } from './layoutEngine';
import type { FilmstripPosition, GalleryOrder, LayoutMode, PipPosition, PresentationMode, ViewMode } from './types';

/** Pins allowed with multi-pin (owner 18:05, design rev 2.2 §3); 1 without it. */
export const MULTI_PIN_MAX = 9;

/** A spotlight set as the server sends it: the whole set and the room's seq (§2). */
export interface SpotlightUpdate {
  ids: readonly string[];
  seq: number;
}

/** Who may multi-pin (§3): the room-wide toggle, a personal grant, or the host. */
export interface MultiPinState {
  all: boolean;
  granted: boolean;
  isHost: boolean;
}

export interface LayoutState {
  mode: LayoutMode;
  /** The local choice beneath temporary screen sharing or a host spotlight. */
  viewMode: ViewMode;
  previousMode: LayoutMode;
  layoutChosenDuringShare: boolean;
  userLockedMode: LayoutMode | null;
  pinnedIds: string[];
  /** Pin order before gallery dragging, with pin additions and removals applied to both. */
  pinsBeforeDrag: string[] | null;
  customOrder: string[];
  galleryOrder: GalleryOrder;
  hideSelfView: boolean;
  hideNonVideo: boolean;
  spotlightIds: string[];
  /** The seq of the last spotlight set applied; null before the first. */
  spotlightSeq: number | null;
  multiPin: MultiPinState;
  activeSpeakerId: string | null;
  recentSpeakerIds: string[];
  speakerConfidence: number;
  screenShareOwnerId: string | null;
  presentationMode: PresentationMode;
  galleryPage: number;
  isPipEnabled: boolean;
  pipPosition: PipPosition;
  filmstripPosition: FilmstripPosition;
  /** People whose video this member hid on this device (room redesign R6). Never sent or stored. */
  hiddenIds: string[];
  /** Slice 7: the remote tiles on show, stage first, then the page. Memory only. */
  shownIds: string[];
  /** The screen share view's main area: the share ('content') or the people ('gallery'). */
  stageFocus: StageFocus;
  /** Heights for the visible tiles on a pooled bridge. */
  bridgeHints: BridgeHints | null;
  /** With two shares on: the one to show (its tile id), 'both', or null to follow the pins. */
  shareChoice: string | null;

  setLayoutMode: (mode: LayoutMode) => void;
  reorderTiles: (order: readonly string[], source: string, target: string) => void;
  setGalleryOrder: (order: GalleryOrder) => void;
  resetGalleryOrder: () => void;
  pruneCustomOrder: (present: ReadonlySet<string>) => void;
  toggleHideSelfView: () => void;
  toggleHideNonVideo: () => void;
  /** Pins or unpins; a pin past the cap is refused and the list stays. */
  pinParticipant: (id: string) => void;
  unpinAll: () => void;
  /** Applies a server set; returns false when its seq is not new (§5 C2, C3). */
  applySpotlight: (update: SpotlightUpdate) => boolean;
  setMultiPin: (next: Partial<MultiPinState>) => void;
  setActiveSpeaker: (id: string | null, confidence?: number) => void;
  setRecentSpeakers: (ids: readonly string[]) => void;
  setSpeakerConfidence: (confidence: number) => void;
  setScreenShareOwner: (id: string | null) => void;
  setPresentationMode: (mode: PresentationMode) => void;
  setGalleryPage: (page: number) => void;
  togglePip: () => void;
  setPipPosition: (pos: PipPosition) => void;
  setFilmstripPosition: (pos: FilmstripPosition) => void;
  /** Hides someone's video on this device, or shows it again. */
  toggleHidden: (id: string) => void;
  /** Slice 7: the view reports the remote tiles it shows; an unchanged list changes nothing. */
  setShownIds: (ids: readonly string[], hints?: BridgeHints | null) => void;
  /** Swaps the share view's main area between the share and the people. Local only. */
  setStageFocus: (focus: StageFocus) => void;
  toggleStageFocus: () => void;
  setShareChoice: (choice: string | null) => void;
  resolveStage: (remoteParticipantIds: readonly string[], visibleIds?: ReadonlySet<string>) => string[];
  reset: () => void;
}

export type StageFocus = 'content' | 'gallery';

/** Hints for a pooled bridge (Slice 7 constraints): a height per featured tile,
    and the height for every other tile on show. Never sent anywhere on the shipped path. */
export interface BridgeHints {
  heights: Record<string, number>;
  other: number;
}

const sameHints = (a: BridgeHints | null, b: BridgeHints | null) =>
  a === b || (a !== null && b !== null && a.other === b.other
    && JSON.stringify(a.heights) === JSON.stringify(b.heights));

const initialState = {
  mode: 'gallery' as LayoutMode,
  viewMode: 'gallery' as LayoutState['viewMode'],
  previousMode: 'gallery' as LayoutMode,
  layoutChosenDuringShare: false,
  userLockedMode: null as LayoutMode | null,
  pinnedIds: [] as string[],
  pinsBeforeDrag: null as string[] | null,
  customOrder: [] as string[],
  galleryOrder: 'active-speaker' as GalleryOrder,
  hideSelfView: false,
  hideNonVideo: false,
  spotlightIds: [] as string[],
  spotlightSeq: null as number | null,
  // The room-wide toggle starts on (owner 18:17).
  multiPin: { all: true, granted: false, isHost: false } as MultiPinState,
  activeSpeakerId: null,
  recentSpeakerIds: [] as string[],
  speakerConfidence: 0,
  screenShareOwnerId: null,
  presentationMode: 'side-by-side' as PresentationMode,
  galleryPage: 0,
  isPipEnabled: true,
  pipPosition: 'bottom-right' as PipPosition,
  filmstripPosition: 'bottom' as FilmstripPosition,
  hiddenIds: [] as string[],
  shownIds: [] as string[],
  stageFocus: 'content' as StageFocus,
  bridgeHints: null as BridgeHints | null,
  shareChoice: null as string | null,
};

function engineInput(
  state: LayoutState,
  remoteParticipantIds: readonly string[] = [],
): LayoutEngineInput {
  return {
    hasScreenShare: Boolean(state.screenShareOwnerId),
    screenShareOwnerId: state.screenShareOwnerId,
    spotlightIds: state.spotlightIds,
    pinnedIds: state.pinnedIds,
    activeSpeakerId: state.activeSpeakerId,
    recentSpeakerIds: state.recentSpeakerIds,
    speakerConfidence: state.speakerConfidence,
    userLockedMode: state.userLockedMode,
    viewMode: state.viewMode,
    layoutChosenDuringShare: state.layoutChosenDuringShare,
    totalParticipants: 0,
    remoteParticipantIds,
  };
}

export function pinCap(multiPin: MultiPinState): number {
  return multiPin.isHost || multiPin.all || multiPin.granted ? MULTI_PIN_MAX : 1;
}

function normalizedConfidence(confidence: number): number {
  return Math.min(1, Math.max(0, confidence));
}

export const useLayoutStore = create<LayoutState>((set, get) => {
  const layoutEngine = new LayoutEngine();
  const resolveMode = (state: LayoutState) => layoutEngine.evaluate(engineInput(state)).resolvedMode;

  return {
    ...initialState,

    setLayoutMode: (mode) =>
      set((state) => {
        const layoutChosenDuringShare = Boolean(state.screenShareOwnerId);
        const viewMode = mode === 'content' ? state.viewMode : mode;
        const nextState = { ...state, viewMode, userLockedMode: mode, layoutChosenDuringShare };
        return {
          mode: resolveMode(nextState),
          viewMode,
          previousMode: state.mode,
          userLockedMode: mode,
          layoutChosenDuringShare,
          galleryPage: 0,
        };
      }),

    setGalleryOrder: (galleryOrder) =>
      set(state => ({
        galleryOrder, customOrder: [], galleryPage: 0,
        pinnedIds: state.pinsBeforeDrag ?? state.pinnedIds,
        pinsBeforeDrag: null,
      })),
    resetGalleryOrder: () => get().setGalleryOrder(get().galleryOrder),

    reorderTiles: (order, source, target) =>
      set((state) => {
        const moved = moveTile(order, source, target);
        if (!moved) return state;
        const pins = state.pinnedIds;
        const movedPins = moveTile(pins, source, target);
        const customOrder = [...moved, ...state.customOrder.filter(id => !moved.includes(id))];
        const pinnedIds = movedPins ? [...movedPins, ...pins.slice(movedPins.length)] : pins;
        const pinsBeforeDrag = movedPins ? state.pinsBeforeDrag ?? pins : state.pinsBeforeDrag;
        return { customOrder, pinnedIds, pinsBeforeDrag };
      }),

    pruneCustomOrder: (present) =>
      set(state => state.customOrder.every(id => present.has(id))
        ? state
        : { customOrder: state.customOrder.filter(id => present.has(id)) }),

    toggleHideSelfView: () => set(state => ({ hideSelfView: !state.hideSelfView, galleryPage: 0 })),
    toggleHideNonVideo: () => set(state => ({ hideNonVideo: !state.hideNonVideo, galleryPage: 0 })),

    pinParticipant: (id) =>
      set((state) => {
        const wasPinned = state.pinnedIds.includes(id);
        let pinnedIds: string[];
        if (wasPinned) {
          pinnedIds = state.pinnedIds.filter((pinned) => pinned !== id);
        } else if (state.pinnedIds.length < pinCap(state.multiPin)) {
          pinnedIds = [...state.pinnedIds, id];
        } else {
          return state;
        }
        const pinsBeforeDrag = state.pinsBeforeDrag && (wasPinned
          ? state.pinsBeforeDrag.filter(pinned => pinned !== id)
          : [...state.pinsBeforeDrag, id]);
        return { pinnedIds, pinsBeforeDrag, mode: resolveMode({ ...state, pinnedIds }) };
      }),

    unpinAll: () =>
      set((state) => ({ pinnedIds: [], pinsBeforeDrag: null, mode: resolveMode({ ...state, pinnedIds: [] }) })),

    applySpotlight: ({ ids, seq }) => {
      const state = get();
      if (state.spotlightSeq !== null && seq <= state.spotlightSeq) {
        return false;
      }
      const spotlightIds = [...ids];
      // Q1: a set that adds someone overrides a camera view lock once.
      // A content lock holds while a share is on, because the share outranks it.
      const adds = spotlightIds.some((id) => !state.spotlightIds.includes(id));
      const shareHoldsLock = state.userLockedMode === 'content' && Boolean(state.screenShareOwnerId);
      const userLockedMode = adds && !shareHoldsLock ? null : state.userLockedMode;
      const nextState = { ...state, spotlightIds, spotlightSeq: seq, userLockedMode };
      set({
        spotlightIds,
        spotlightSeq: seq,
        userLockedMode,
        mode: resolveMode(nextState),
      });
      return true;
    },

    setMultiPin: (next) =>
      set((state) => {
        const multiPin = { ...state.multiPin, ...next };
        // Losing multi-pin keeps the first pin (§3, C5).
        const pinnedIds = state.pinnedIds.slice(0, pinCap(multiPin));
        const pinsBeforeDrag = state.pinsBeforeDrag?.filter(id => pinnedIds.includes(id)) ?? null;
        return { multiPin, pinnedIds, pinsBeforeDrag, mode: resolveMode({ ...state, multiPin, pinnedIds }) };
      }),

    setActiveSpeaker: (id, confidence) =>
      set((state) => {
        const speakerConfidence = normalizedConfidence(
          confidence ?? (id === null ? 0 : state.speakerConfidence),
        );
        const nextState = { ...state, activeSpeakerId: id, speakerConfidence };
        return {
          activeSpeakerId: id,
          speakerConfidence,
          mode: resolveMode(nextState),
        };
      }),

    setSpeakerConfidence: (confidence) =>
      set((state) => {
        const speakerConfidence = normalizedConfidence(confidence);
        return {
          speakerConfidence,
          mode: resolveMode({ ...state, speakerConfidence }),
        };
      }),

    setRecentSpeakers: (ids) =>
      set(state => state.recentSpeakerIds.length === ids.length && state.recentSpeakerIds.every((id, i) => id === ids[i])
        ? state
        : { recentSpeakerIds: [...ids] }),

    setScreenShareOwner: (id) =>
      set((state) => {
        const layoutChosenDuringShare = Boolean(id && state.screenShareOwnerId && state.layoutChosenDuringShare);
        const userLockedMode = !id && state.userLockedMode === 'content' ? state.viewMode : state.userLockedMode;
        const nextState = { ...state, screenShareOwnerId: id, userLockedMode, layoutChosenDuringShare };
        return {
          screenShareOwnerId: id,
          // The share view opens on the share again after every share has ended.
          stageFocus: id ? state.stageFocus : 'content',
          shareChoice: id ? state.shareChoice : null,
          userLockedMode,
          layoutChosenDuringShare,
          previousMode: id && state.mode !== 'content' ? state.mode : state.previousMode,
          mode: resolveMode(nextState),
        };
      }),

    setPresentationMode: (presentationMode) =>
      set((state) => (state.mode === 'content' ? { presentationMode } : state)),

    setGalleryPage: (page) =>
      set((state) => ({
        galleryPage: Math.max(0, page),
        mode: resolveMode(state),
      })),

    togglePip: () =>
      set((state) => ({
        isPipEnabled: !state.isPipEnabled,
      })),

    setPipPosition: (pipPosition) =>
      set({
        pipPosition,
      }),

    setFilmstripPosition: (filmstripPosition) =>
      set({
        filmstripPosition,
      }),

    toggleHidden: (id) =>
      set((state) => ({
        hiddenIds: state.hiddenIds.includes(id)
          ? state.hiddenIds.filter((hidden) => hidden !== id)
          : [...state.hiddenIds, id],
      })),

    setShownIds: (ids, bridgeHints = null) =>
      set((state) =>
        state.shownIds.length === ids.length && state.shownIds.every((id, i) => id === ids[i])
          && sameHints(state.bridgeHints, bridgeHints)
          ? state
          : { shownIds: [...ids], bridgeHints }),

    setStageFocus: (stageFocus) => set((state) => (state.stageFocus === stageFocus ? state : { stageFocus })),
    toggleStageFocus: () => set(state => ({ stageFocus: state.stageFocus === 'content' ? 'gallery' : 'content' })),

    setShareChoice: (shareChoice) => set((state) => (state.shareChoice === shareChoice ? state : { shareChoice })),

    resolveStage: (remoteParticipantIds, visibleIds) =>
      layoutEngine.resolveStage(engineInput(get(), remoteParticipantIds), visibleIds),

    reset: () => set(initialState),
  };
});
