import { useEffect, useRef } from 'react';
import { MAX_PAGE_TILES, paginateParticipants } from './gridOptimizer';
import { featuredOrder, filterLayoutTiles } from './layoutEngine';
import { useLayoutStore } from './layoutStore';
import type { LayoutPageWindow, LayoutParticipantTile } from './types';

export const BRIDGE_HEIGHT = { primary: 1080, thumb: 180, gallery: 720 } as const;

interface TilePageOptions {
  stageHeight?: number;
  audienceHeight?: number;
  /** True when shares are handled separately from the participants. */
  camerasOnly?: boolean;
  /** The gallery's selected automatic ordering applies to gallery views. */
  useGalleryOrder?: boolean;
  /** Audience tiles outside the scroll viewport. */
  clippedIds?: ReadonlySet<string>;
}

/** The stage is independent of the page. Only the remaining tiles consume page slots. */
export function useTilePage(
  tiles: readonly LayoutParticipantTile[],
  stage: readonly LayoutParticipantTile[],
  suppliedWindow?: LayoutPageWindow,
  showAudience = true,
  /** Tiles per page; the share view's strip sets it from the room it has. */
  pageSize = MAX_PAGE_TILES,
  { stageHeight, audienceHeight, camerasOnly, clippedIds, useGalleryOrder }: TilePageOptions = {},
): LayoutPageWindow & { orderedIds: string[] } {
  const pins = useLayoutStore(state => state.pinnedIds);
  const customOrder = useLayoutStore(state => state.customOrder);
  const galleryOrder = useLayoutStore(state => useGalleryOrder ? state.galleryOrder : undefined);
  const hideSelf = useLayoutStore(state => state.hideSelfView);
  const hideNonVideo = useLayoutStore(state => state.hideNonVideo);
  const speaker = useLayoutStore(state => state.activeSpeakerId);
  const page = useLayoutStore(state => state.galleryPage);
  const setShownIds = useLayoutStore(state => state.setShownIds);
  const onStage = new Set(stage.map(tile => tile.id));
  const candidates = filterLayoutTiles(suppliedWindow?.tiles ?? tiles, hideSelf, hideNonVideo)
    .filter(tile => !onStage.has(tile.id) && (!camerasOnly || !tile.isScreen));
  const ordered = featuredOrder(candidates, pins, customOrder, speaker, galleryOrder);
  const orderedIds = ordered.map(tile => tile.id);
  const { currentPage, totalPages, visibleTileIds } =
    paginateParticipants(orderedIds, page, Math.max(1, pageSize));
  const pageIds = new Set(visibleTileIds);
  const visible = suppliedWindow ? ordered : ordered.filter(tile => pageIds.has(tile.id));
  const audience = showAudience ? visible.filter(tile => !clippedIds?.has(tile.id)) : [];
  const shown = new Set([...onStage, ...audience.map(tile => tile.id)]);
  // Slice 7: the remote tiles on show, stage first, so a pooled call asks the bridge for
  // exactly these and nothing off the page.
  const shownKey = [...stage, ...audience]
    .filter(tile => !tile.isLocal)
    .map(tile => tile.id)
    .join('\n');
  const stageKey = stage.filter(tile => !tile.isLocal).map(tile => tile.id).join('\n');
  useEffect(() => {
    const heights = stageHeight && stageKey
      ? Object.fromEntries(stageKey.split('\n').map(id => [id, stageHeight]))
      : {};
    const hints = stageHeight || audienceHeight ? { heights, other: audienceHeight ?? BRIDGE_HEIGHT.gallery } : null;
    setShownIds(shownKey ? shownKey.split('\n') : [], hints);
  }, [shownKey, stageKey, stageHeight, audienceHeight, setShownIds]);
  useEffect(() => () => setShownIds([]), [setShownIds]);
  const paused = useRef(new Set<MediaStreamTrack>());
  useEffect(() => {
    const wanted = new Set<MediaStreamTrack>();
    const protectedTracks = new Set<MediaStreamTrack>();
    for (const tile of tiles) {
      const shouldPause = !tile.isLocal && !shown.has(tile.id);
      const target = shouldPause ? wanted : protectedTracks;
      for (const track of tile.stream?.getVideoTracks?.() ?? []) target.add(track);
    }
    for (const track of protectedTracks) wanted.delete(track);
    for (const track of paused.current) {
      if (wanted.has(track)) continue;
      track.enabled = true;
      paused.current.delete(track);
    }
    for (const track of wanted) {
      if (!track.enabled) continue;
      track.enabled = false;
      paused.current.add(track);
    }
  });
  useEffect(() => {
    const owned = paused.current;
    return () => {
      for (const track of owned) track.enabled = true;
      owned.clear();
    };
  }, []);
  return {
    tiles: visible,
    orderedIds,
    page: suppliedWindow?.page ?? currentPage,
    pageSize: suppliedWindow?.pageSize ?? Math.max(1, pageSize),
    pageCount: suppliedWindow?.pageCount ?? totalPages,
  };
}
