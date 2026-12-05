import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLayoutStore } from './layoutStore';
import { BRIDGE_HEIGHT, useTilePage } from './useTilePage';
import { GalleryView } from './GalleryView';
import { filterLayoutTiles } from './layoutEngine';
import { MAX_PAGE_TILES } from './gridOptimizer';
import { PageControls } from './PageControls';
import { PipPresenter } from './PipPresenter';
import { useSplitHandle } from './useSplitHandle';
import type { LayoutPageWindow, LayoutParticipantTile, PresentationMode } from './types';
import { VideoTile } from './VideoTile';
import { aspectStyle, useVideoAspect } from './useVideoAspect';
import type { RoomMenuAction } from '../room/RoomMenu';

export interface ContentViewProps {
  tiles: readonly LayoutParticipantTile[];
  window?: LayoutPageWindow;
  /** The shares on the stage, side by side (LayoutFeed.screens); empty while none has arrived. */
  screens: readonly LayoutParticipantTile[];
  onPageChange: (page: number) => void;
  onPin?: (id: string) => void;
  onSpotlight?: (id: string, on: boolean) => void;
  onChat?: (id: string) => void;
  actionsFor?: (tile: LayoutParticipantTile) => RoomMenuAction[];
}

/** The share's part of the split, in percent of the view (`--stage-split`). */
const SPLIT = { min: 50, max: 82, start: 72, step: 2 } as const;
/** Swap stage: a share card's height in px (`--share-card-size`; its width follows the share's
    shape, room-lines.css); the people keep at least
    half the view. Until the view is measured, the card stops at `fallbackMax`. */
const CARD = { start: 135, narrow: 90, min: 72, step: 16, fallbackMax: 400 } as const;
const clampCard = (value: number, size: number) =>
  Math.min(Math.max(CARD.min, value), Math.max(CARD.min, size > 0 ? Math.floor(size / 2) : CARD.fallbackMax));
/** The minimum tile size used for pagination and the stacked split. */
const MIN_TILE_WIDTH = 160;
const STRIP_GAP = 8;
const STRIP_PAD = 4;
/** A tile's placemat around its picture: the name strip and the frame (VideoTile, room-lines.css).
    The strip measures it from its first tile (the name strip grows on bigger tiles); this is the
    small-tile value, used until then. The strip sizes tiles so the picture itself is 16:9. */
const TILE_CHROME = { x: 20, y: 42 } as const;
type Chrome = { x: number; y: number };
/** The smallest whole tile: a 16:9 picture at least 140 wide, inside its placemat. */
const MIN_STRIP_TILE_HEIGHT = Math.ceil(((MIN_TILE_WIDTH - TILE_CHROME.x) * 9) / 16) + TILE_CHROME.y;
/** Below this width the view stacks: the share on top, the people under it. */
const NARROW = 768;

function useNarrowViewport() {
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW);
  useEffect(() => {
    const query = window.matchMedia?.(`(width < ${NARROW}px)`);
    if (!query) return undefined;
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return narrow;
}

/** The split, kept within 50% to 82%; stacked, also short of leaving the people too little height
    for one whole tile (`room` is the view's height in px, 0 while unknown). */
const clampSplit = (value: number, room = 0, stacked = false) => {
  const fit = stacked && room > 0
    ? 100 - ((MIN_STRIP_TILE_HEIGHT + 2 * STRIP_PAD + 3 * STRIP_GAP + 14) / room) * 100
    : SPLIT.max;
  return Math.min(Math.max(SPLIT.min, Math.min(SPLIT.max, fit)), Math.max(SPLIT.min, value));
};

type Tools = Pick<ContentViewProps, 'onPin' | 'onSpotlight' | 'onChat' | 'actionsFor'>;

/** Watches the content box; remeasure before paint when a split switches direction. */
function useBoxSize(ref: RefObject<HTMLElement | null>, active = true, direction?: 'row' | 'column') {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !active || typeof ResizeObserver === 'undefined') return undefined;
    const update = (width: number, height: number) => {
      const next = { width: Math.max(0, Math.round(width)), height: Math.max(0, Math.round(height)) };
      setSize((old) => old.width === next.width && old.height === next.height ? old : next);
    };
    const css = getComputedStyle(el);
    const px = (value: string) => Number.parseFloat(value) || 0;
    update(el.clientWidth - px(css.paddingLeft) - px(css.paddingRight),
      el.clientHeight - px(css.paddingTop) - px(css.paddingBottom));
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect.width, entry.contentRect.height));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, active, direction]);
  return size;
}

export interface StripGeometry {
  cols: number;
  tileWidth: number | null;
  tileHeight: number | null;
  perPage: number;
}

/** Fit camera pictures to the strip at 16:9, outside the placemat's name and frame. */
export function stripGeometry(
  width: number,
  height: number,
  beside: boolean,
  chrome: Chrome = TILE_CHROME,
  roomHeight = height,
  audienceCount = 3,
): StripGeometry {
  if (width <= 0 || height <= 0) return { cols: 1, tileWidth: null, tileHeight: null, perPage: MAX_PAGE_TILES };
  const heightForWidth = (w: number) => (Math.max(1, w - chrome.x) * 9) / 16 + chrome.y;
  const widthForHeight = (h: number) => (Math.max(1, h - chrome.y) * 16) / 9 + chrome.x;
  const minWidth = Math.min(MIN_TILE_WIDTH, width);
  // Pick columns from the room before pagination. A footer taking space from the strip
  // must not change whether the row needs pagination. Beside the share, aim for up to
  // three rows. Below it, use the height the default split gives the camera row.
  const targetRows = Math.min(3, Math.max(1, audienceCount));
  const targetHeight = beside
    ? (roomHeight - (targetRows - 1) * STRIP_GAP) / targetRows
    : roomHeight * (1 - SPLIT.start / 100);
  const targetWidth = Math.max(MIN_TILE_WIDTH, (targetHeight - TILE_CHROME.y) * 16 / 9 + TILE_CHROME.x);
  const maxCols = Math.min(beside ? 2 : MAX_PAGE_TILES, Math.max(1, audienceCount));
  const fit = (cols: number) => {
    const columnWidth = (width - (cols - 1) * STRIP_GAP) / cols;
    // Cap a lone column by the target row height, even where it has extra width.
    const widthLimit = cols < maxCols ? Math.min(columnWidth, targetWidth) : columnWidth;
    return Math.min(widthLimit, Math.max(minWidth, widthForHeight(height)));
  };
  // Beside the share, a second column comes only once it gives bigger tiles than one, so
  // dragging the divider to widen the strip never shrinks a camera (owner, 2026-12-03).
  // Below the share, as many columns of the target width as fit.
  const cols = beside
    ? (maxCols > 1 && fit(2) > fit(1) ? 2 : 1)
    : Math.min(maxCols, Math.max(1, Math.floor((width + STRIP_GAP) / (targetWidth + STRIP_GAP))));
  const tileWidth = fit(cols);
  const tileHeight = heightForWidth(tileWidth);
  const rows = beside ? Math.max(1, Math.floor((height + STRIP_GAP) / (tileHeight + STRIP_GAP))) : 1;
  return { cols, tileWidth, tileHeight, perPage: Math.min(MAX_PAGE_TILES, cols * rows) };
}

/** One share on the stage: its own video, its owner's name, and an unpin control when pinned. */
function StageScreen({ tile, pinned, onPin }: { tile: LayoutParticipantTile; pinned: boolean; onPin: (id: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.srcObject = tile.stream;
    }
  }, [tile.stream]);

  return (
    <div
      data-testid="stage-screen"
      // Stretched to the whole share region (which centres its other content), so the video,
      // pinned to this box, fits inside the stage whatever the share's shape.
      style={{ flex: '1 1 0', alignSelf: 'stretch', minWidth: 0, minHeight: 0, position: 'relative', display: 'flex' }}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        aria-label={`Screen presentation: ${tile.name}`}
        // The smokes count remote video as `video:not(.local)`; your own share is not remote.
        className={tile.isLocal ? 'local' : undefined}
        // Pinned to the stage's box: in the flow, a tall share grew to its own height and the
        // stage cut off its top and bottom (owner, 2026-12-03).
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          background: 'var(--cl-seat)',
        }}
      />
      {pinned ? (
        <button
          type="button"
          aria-label={`Unpin ${tile.name}`}
          onClick={() => onPin(tile.id)}
          style={{
            position: 'absolute',
            top: 'var(--cl-space-1)',
            right: 'var(--cl-space-1)',
          }}
        >
          Unpin
        </button>
      ) : null}
    </div>
  );
}

/** A share shrunk to a corner card while the people have the stage; a click puts it back. */
function ShareCard({ tile, onOpen }: { tile: LayoutParticipantTile; onOpen: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (video) video.srcObject = tile.stream;
  }, [tile.stream]);
  const aspect = useVideoAspect(videoRef, true, tile.stream);
  return (
    <button type="button" className="cloche-share-card" data-testid="share-card" onClick={onOpen}
      aria-label={`Put ${tile.name} back on the stage`} style={aspectStyle(aspect)}>
      <video ref={videoRef} autoPlay playsInline muted aria-label={`Screen presentation: ${tile.name}`}
        className={tile.isLocal ? 'local' : undefined} />
      <span className="cloche-share-card-name">{tile.name}</span>
    </button>
  );
}

/** The share has the stage: the split with its drag handle, or the picture-in-picture and
    content-only variants. */
function ContentFocus({ tiles, window: suppliedWindow, stageScreens, presenterTile, presentationMode, onPageChange, tools, alone, roomHeight, dual, split }: {
  tiles: readonly LayoutParticipantTile[];
  window?: LayoutPageWindow;
  stageScreens: readonly LayoutParticipantTile[];
  presenterTile: LayoutParticipantTile | undefined;
  presentationMode: PresentationMode;
  onPageChange: (page: number) => void;
  tools: Tools & { onPin: (id: string) => void };
  alone: boolean;
  roomHeight: number;
  dual: boolean;
  split: RefObject<number>;
}) {
  const pinnedIds = useLayoutStore((state) => state.pinnedIds);
  const spotlightIds = useLayoutStore((state) => state.spotlightIds);
  const hideSelfView = useLayoutStore((state) => state.hideSelfView);
  const hideNonVideo = useLayoutStore((state) => state.hideNonVideo);
  const rootRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrowViewport();
  const hasAudience = presentationMode === 'side-by-side' || presentationMode === 'over-below';
  // Side by side, the people sit beside the share; over and below, or on a narrow screen, under it.
  const beside = presentationMode === 'side-by-side' && !narrow;
  const direction = beside ? 'row' : 'column';
  const strip = useBoxSize(stripRef, hasAudience, direction);
  const [chrome, setChrome] = useState<Chrome>(TILE_CHROME);
  const stage = [...stageScreens];
  if (presentationMode === 'pip' && presenterTile) stage.push(presenterTile);
  const audienceCount = filterLayoutTiles(tiles, hideSelfView, hideNonVideo)
    .filter(tile => (!dual || !tile.isScreen) && !stage.some(screen => screen.id === tile.id)).length;
  const geometry = stripGeometry(strip.width, strip.height, beside, chrome, roomHeight || strip.height, audienceCount);
  const pageWindow = useTilePage(tiles, stage, suppliedWindow, hasAudience, geometry.perPage, {
    stageHeight: BRIDGE_HEIGHT.primary, audienceHeight: BRIDGE_HEIGHT.thumb, camerasOnly: dual,
  });
  const filmstripTiles = pageWindow.tiles;
  const showStrip = hasAudience && (filmstripTiles.length > 0 || pageWindow.pageCount > 1);
  // The placemat around the first tile's picture, as drawn at this size.
  useLayoutEffect(() => {
    const tile = stripRef.current?.firstElementChild;
    const picture = tile?.querySelector('video:not([hidden]), .cloche-tile-still');
    if (!tile || !picture) return;
    const outer = tile.getBoundingClientRect();
    const inner = picture.getBoundingClientRect();
    if (inner.width <= 0 || inner.height <= 0) return;
    const next = { x: Math.round(outer.width - inner.width), y: Math.round(outer.height - inner.height) };
    if (next.x < 0 || next.y < 0) return;
    setChrome((old) => (Math.abs(old.x - next.x) <= 1 && Math.abs(old.y - next.y) <= 1 ? old : next));
  });

  const handleProps = useSplitHandle({
    rootRef,
    handleRef,
    value: split,
    cssVar: '--stage-split',
    unit: '%',
    axis: beside ? 'x' : 'y',
    fromOffset: (offset, size) => (offset / size) * 100,
    clamp: (value, size) => clampSplit(value, size, !beside),
    step: SPLIT.step,
    deps: [showStrip, beside, split],
  });

  return (
    <>
      <div
        ref={rootRef}
        data-testid="content-view"
        data-presentation-mode={presentationMode}
        data-stage-focus="content"
        data-narrow={narrow || undefined}
        className="cloche-content-view"
        style={{
          display: 'flex',
          flexDirection: direction,
          flex: 1,
          minHeight: 0,
          gap: 'var(--cl-space-2)',
          padding: 'var(--cl-space-2)',
          boxSizing: 'border-box',
          overflow: 'hidden',
        }}
      >
        <div
          role="region"
          aria-label="Shared screen content"
          style={{
            flex: showStrip ? '0 1 var(--stage-split, 72%)' : '1 1 0',
            minHeight: 0,
            minWidth: 0,
            position: 'relative',
            borderRadius: 'var(--cl-radius-panel)',
            overflow: 'hidden',
            background: 'var(--cl-ground)',
            border: '1px solid var(--cl-edge)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 'var(--cl-space-2)',
          }}
        >
          {stageScreens.length > 0 ? (
            stageScreens.map((tile) => (
              <StageScreen key={tile.id} tile={tile} pinned={pinnedIds.includes(tile.id)} onPin={tools.onPin} />
            ))
          ) : (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 'var(--cl-space-2)',
                color: 'var(--cl-text-2)',
                fontSize: '14px',
              }}
            >
              <span>Waiting for screen share content…</span>
            </div>
          )}

          {presentationMode === 'pip' && presenterTile ? (
            <PipPresenter presenterTile={presenterTile} />
          ) : null}
        </div>

        {showStrip ? (
          <div
            ref={handleRef}
            role="separator"
            aria-orientation={beside ? 'vertical' : 'horizontal'}
            aria-label={beside ? 'Resize the shared screen and the people beside it' : 'Resize the shared screen and the people below it'}
            aria-valuemin={SPLIT.min}
            aria-valuemax={SPLIT.max}
            aria-valuenow={SPLIT.start}
            tabIndex={0}
            data-testid="content-resize"
            className="cloche-content-resize"
            data-orientation={beside ? 'vertical' : 'horizontal'}
            {...handleProps}
          />
        ) : null}

        {hasAudience ? (
          <div
            ref={stripRef}
            role="region"
            aria-label="Audience filmstrip"
            data-columns={geometry.cols}
            hidden={!showStrip}
            style={{
              flex: '1 1 0',
              minWidth: 0,
              minHeight: 0,
              overflow: 'hidden',
              padding: `${STRIP_PAD}px`,
              boxSizing: 'border-box',
              ...(beside
                ? {
                    display: showStrip ? 'grid' : 'none',
                    gridTemplateColumns: `repeat(${geometry.cols}, minmax(0, ${geometry.tileWidth ? `${geometry.tileWidth}px` : '1fr'}))`,
                    gridAutoRows: geometry.tileHeight ? `${Math.floor(geometry.tileHeight)}px` : '100px',
                    alignContent: 'start',
                    justifyContent: 'center',
                    gap: `${STRIP_GAP}px`,
                  }
                : {
                    display: showStrip ? 'flex' : 'none',
                    flexDirection: 'row',
                    justifyContent: 'center',
                    gap: `${STRIP_GAP}px`,
                  }),
            }}
          >
            {filmstripTiles.map((tile) => (
              <div
                key={tile.id}
                style={{
                  position: 'relative',
                  minWidth: 0,
                  ...(beside
                    ? {}
                    // Shrinks rather than overflows while the strip's new size is still being measured.
                    : { flex: `0 1 ${geometry.tileWidth ? `${Math.floor(geometry.tileWidth)}px` : '160px'}`, height: geometry.tileHeight ? `${Math.floor(geometry.tileHeight)}px` : '100%' }),
                }}
              >
                <VideoTile
                  {...tile}
                  onPin={tools.onPin}
                  onSpotlight={tile.isScreen ? undefined : tools.onSpotlight}
                  onChat={tools.onChat}
                  menuActions={tile.isScreen ? undefined : tools.actionsFor?.(tile)}
                  alone={alone}
                  pinned={pinnedIds.includes(tile.id)}
                  spotlighted={spotlightIds.includes(tile.id)}
                />
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {hasAudience ? (
        <PageControls
          page={pageWindow.page}
          pageCount={pageWindow.pageCount}
          onPageChange={onPageChange}
          label="Audience pages"
        />
      ) : null}
    </>
  );
}

/** The people have the stage (Swap stage): the gallery, and each share as a corner card. */
function GalleryFocus({ tiles, cards, presentationMode, onOpen, onPageChange, tools, cardSize }: {
  tiles: readonly LayoutParticipantTile[];
  cards: readonly LayoutParticipantTile[];
  presentationMode: PresentationMode;
  onOpen: () => void;
  onPageChange: (page: number) => void;
  tools: Tools;
  cardSize: RefObject<number>;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const cardsRef = useRef<HTMLDivElement>(null);
  // The divider between the gallery and the cards, as in the share view.
  const handleProps = useSplitHandle({
    rootRef,
    handleRef,
    value: cardSize,
    cssVar: '--share-card-size',
    unit: 'px',
    axis: 'y',
    reverse: true,
    // The card runs from the divider down to the cards' bottom padding.
    fromOffset: (offset, size) => {
      const pad = cardsRef.current ? Number.parseFloat(getComputedStyle(cardsRef.current).paddingBottom) || 0 : 0;
      return size - offset - pad;
    },
    clamp: clampCard,
    step: CARD.step,
    deps: [cardSize],
  });
  return (
    <div
      ref={rootRef}
      data-testid="content-view"
      data-presentation-mode={presentationMode}
      data-stage-focus="gallery"
      className="cloche-content-view"
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }}
    >
      <div style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <GalleryView tiles={tiles} shareCards={cards} onPageChange={onPageChange} {...tools} />
      </div>
      <div
        ref={handleRef}
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize the people and the shared screen below them"
        tabIndex={0}
        data-testid="share-cards-resize"
        className="cloche-content-resize"
        data-orientation="horizontal"
        {...handleProps}
      />
      <div ref={cardsRef} role="region" aria-label="Shared screen content" className="cloche-share-cards">
        {cards.map((tile) => <ShareCard key={tile.id} tile={tile} onOpen={onOpen} />)}
      </div>
    </div>
  );
}

export function ContentView({ tiles, window: suppliedWindow, screens, onPageChange, onPin, onSpotlight, onChat, actionsFor }: ContentViewProps) {
  const alone = tiles.filter((tile) => !tile.isScreen).length <= 1;
  const screenShareOwnerId = useLayoutStore((state) => state.screenShareOwnerId);
  const presentationMode = useLayoutStore((state) => state.presentationMode);
  const pinParticipant = useLayoutStore((state) => state.pinParticipant);
  const stageFocus = useLayoutStore((state) => state.stageFocus);
  const setStageFocus = useLayoutStore((state) => state.setStageFocus);
  const toggleStageFocus = useLayoutStore((state) => state.toggleStageFocus);
  const shareChoice = useLayoutStore((state) => state.shareChoice);
  const setShareChoice = useLayoutStore((state) => state.setShareChoice);
  const hideSelfView = useLayoutStore((state) => state.hideSelfView);
  const hideNonVideo = useLayoutStore((state) => state.hideNonVideo);
  const handlePin = onPin ?? pinParticipant;

  const presenterTile = useMemo(() => {
    const people = filterLayoutTiles(tiles.filter(tile => !tile.isScreen), hideSelfView, hideNonVideo);
    return people.find(tile => tile.id === screenShareOwnerId) ?? people.find(tile => tile.isLocal) ?? people[0];
  }, [screenShareOwnerId, tiles, hideSelfView, hideNonVideo]);

  // Two shares at once (ShareSlots = 2): pick one of them, or both side by side.
  // Without a pick, the stage follows the pins (LayoutFeed.screens).
  const shares = tiles.filter((tile) => tile.isScreen);
  const dual = shares.length === 2;
  const choice = dual && (shareChoice === 'both' || shares.some((tile) => tile.id === shareChoice)) ? shareChoice : null;
  const stageScreens = choice === 'both'
    ? shares
    : choice
      ? shares.filter((tile) => tile.id === choice)
      : screens;
  const focus = stageScreens.length > 0 ? stageFocus : 'content';
  const roomRef = useRef<HTMLDivElement>(null);
  const split = useRef<number>(SPLIT.start);
  const narrow = useNarrowViewport();
  const cardSize = useRef<number>(narrow ? CARD.narrow : CARD.start);
  const { height: roomHeight } = useBoxSize(roomRef, focus === 'content');
  const tools = { onPin: handlePin, onSpotlight, onChat, actionsFor };

  return (
    <div
      ref={roomRef}
      className="cloche-content"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        color: 'var(--cl-text)',
      }}
    >
      {stageScreens.length > 0 ? (
        <div className="cloche-content-controls">
          <button type="button" className="cloche-layout-menu-option" aria-pressed={focus === 'gallery'} onClick={toggleStageFocus}>
            <span>Swap stage</span>
          </button>
          {dual ? (
            <div role="group" aria-label="Shared screens" className="cloche-share-switcher">
              {shares.map(tile => (
                <button key={tile.id} type="button" className="cloche-layout-menu-option"
                  aria-pressed={stageScreens.length === 1 && stageScreens[0].id === tile.id} onClick={() => setShareChoice(tile.id)}>
                  <span>{tile.shareOwnerName ?? tile.name}</span>
                </button>
              ))}
              <button type="button" className="cloche-layout-menu-option"
                aria-pressed={stageScreens.length === 2} onClick={() => setShareChoice('both')}>
                <span>Both</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {focus === 'gallery' ? (
        <GalleryFocus
          tiles={tiles}
          cards={stageScreens}
          presentationMode={presentationMode}
          onOpen={() => setStageFocus('content')}
          onPageChange={onPageChange}
          tools={tools}
          cardSize={cardSize}
        />
      ) : (
        <ContentFocus
          tiles={tiles}
          window={suppliedWindow}
          stageScreens={stageScreens}
          presenterTile={presenterTile}
          presentationMode={presentationMode}
          onPageChange={onPageChange}
          tools={tools}
          alone={alone}
          roomHeight={roomHeight}
          dual={dual}
          split={split}
        />
      )}
    </div>
  );
}
