import { useLayoutEffect, useRef, useState } from 'react';
import { BRIDGE_HEIGHT, useTilePage } from './useTilePage';
import { filterLayoutTiles } from './layoutEngine';
import { useLayoutStore } from './layoutStore';
import { PageControls } from './PageControls';
import type { LayoutPageWindow, LayoutParticipantTile } from './types';
import { VideoTile } from './VideoTile';
import type { RoomMenuAction } from '../room/RoomMenu';
import { useSplitHandle } from './useSplitHandle';

export interface SpeakerViewProps {
  tiles: readonly LayoutParticipantTile[];
  window?: LayoutPageWindow;
  onPageChange: (page: number) => void;
  onPin?: (id: string) => void;
  onSpotlight?: (id: string, on: boolean) => void;
  onChat?: (id: string) => void;
  actionsFor?: (tile: LayoutParticipantTile) => RoomMenuAction[];
}

/** The strip's size in px (`--strip-size`): below the stage or beside it. The stage keeps at
    least half the view; until the view is measured, the strip stops at `fallbackMax`. */
const STRIP = { bottom: 140, side: 200, minBottom: 120, minSide: 160, step: 16, fallbackMax: 400 } as const;

const clampStrip = (min: number) => (value: number, size: number) =>
  Math.min(Math.max(min, value), Math.max(min, size > 0 ? Math.floor(size / 2) : STRIP.fallbackMax));

export function SpeakerView({ tiles, window: suppliedWindow, onPageChange, onPin, onSpotlight, onChat, actionsFor }: SpeakerViewProps) {
  const alone = tiles.filter((tile) => !tile.isScreen).length <= 1;
  const multiSpeaker = useLayoutStore((state) => state.mode === 'multi-speaker');
  const pinnedIds = useLayoutStore((state) => state.pinnedIds);
  const spotlightIds = useLayoutStore((state) => state.spotlightIds);
  // A speaker change can move a tile between the stage and the strip.
  useLayoutStore((state) => state.activeSpeakerId);
  useLayoutStore((state) => multiSpeaker ? state.recentSpeakerIds : null);
  const hideSelfView = useLayoutStore((state) => state.hideSelfView);
  const hideNonVideo = useLayoutStore((state) => state.hideNonVideo);
  const filmstripPosition = useLayoutStore((state) => state.filmstripPosition);
  const pinParticipant = useLayoutStore((state) => state.pinParticipant);
  const resolveStage = useLayoutStore((state) => state.resolveStage);
  const eligible = filterLayoutTiles(tiles, hideSelfView, hideNonVideo);
  const byId = new Map(eligible.map(tile => [tile.id, tile]));
  const remote = eligible.filter(tile => !tile.isLocal);

  // The stage is the spotlight set, else the pins, else the speaker(s) (§5).
  const fallbacks = multiSpeaker
    ? [...remote, ...eligible.filter(tile => tile.isLocal)].filter(tile => !tile.isScreen)
    : remote;
  const staged = resolveStage(fallbacks.map(tile => tile.id), new Set(byId.keys()))
    .flatMap(id => byId.get(id) ?? []);
  const fallback = remote[0] ?? eligible[0];
  const stageTiles = staged.length || !fallback ? staged : [fallback];

  const handlePin = onPin ?? pinParticipant;
  const isVertical = !multiSpeaker && filmstripPosition === 'side';
  const stripRef = useRef<HTMLDivElement>(null);
  const [clippedIds, setClippedIds] = useState<ReadonlySet<string>>(() => new Set());
  const pageWindow = useTilePage(tiles, stageTiles, suppliedWindow, true, undefined, {
    stageHeight: BRIDGE_HEIGHT.primary, audienceHeight: BRIDGE_HEIGHT.thumb, clippedIds,
  });
  const filmstripTiles = pageWindow.tiles;
  const showStrip = filmstripTiles.length > 0 || pageWindow.pageCount > 1;
  // The divider between the stage and the strip, as in the share view; one size per position.
  const rootRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const bottomStrip = useRef<number>(STRIP.bottom);
  const sideStrip = useRef<number>(STRIP.side);
  const handleProps = useSplitHandle({
    rootRef,
    handleRef,
    value: isVertical ? sideStrip : bottomStrip,
    cssVar: '--strip-size',
    unit: 'px',
    axis: isVertical ? 'x' : 'y',
    reverse: true,
    // The strip runs from the divider to the view's far edge, inside its padding.
    fromOffset: (offset, size) => {
      const css = rootRef.current ? getComputedStyle(rootRef.current) : null;
      const pad = Number.parseFloat((isVertical ? css?.paddingRight : css?.paddingBottom) ?? '') || 0;
      return size - offset - pad;
    },
    clamp: clampStrip(isVertical ? STRIP.minSide : STRIP.minBottom),
    step: STRIP.step,
    deps: [isVertical, showStrip],
  });
  const stageColumns = stageTiles.length <= 1 ? 1 : stageTiles.length <= 4 ? 2 : 3;
  const stripKey = filmstripTiles.map(tile => tile.id).join('\n');
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip || typeof IntersectionObserver === 'undefined') return;
    const measure = () => {
      const bounds = strip.getBoundingClientRect();
      const clipped = new Set<string>();
      for (const node of strip.children) {
        const tile = node as HTMLElement;
        const rect = tile.getBoundingClientRect();
        if (rect.right <= bounds.left || rect.left >= bounds.right
          || rect.bottom <= bounds.top || rect.top >= bounds.bottom) {
          if (tile.dataset.filmstripId) clipped.add(tile.dataset.filmstripId);
        }
      }
      setClippedIds(current => current.size === clipped.size && [...clipped].every(id => current.has(id)) ? current : clipped);
    };
    measure();
    const observer = new IntersectionObserver(measure, { root: strip });
    for (const node of strip.children) observer.observe(node);
    return () => observer.disconnect();
  }, [stripKey, isVertical]);

  if (stageTiles.length === 0) {
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          color: 'var(--cl-text-2)',
          fontSize: '16px',
        }}
      >
        <span>No one else is here yet.</span>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      style={{
        display: 'flex',
        flexDirection: isVertical ? 'row' : 'column',
        height: '100%',
        minHeight: 0,
        gap: 'var(--cl-space-2)',
        padding: 'var(--cl-space-2)',
        color: 'var(--cl-text)',
        overflow: 'hidden',
      }}
    >
      <div
        role="region"
        aria-label="Active speaker stage"
        className="cloche-stage-region"
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          position: 'relative',
        }}
      >
        <div
          data-testid="speaker-stage"
          data-count={stageTiles.length}
          data-multi-speaker={multiSpeaker || undefined}
          style={{
            display: 'grid',
            gridTemplateColumns: `repeat(${stageColumns}, minmax(0, 1fr))`,
            gap: 'var(--cl-space-2)',
            width: '100%',
            height: '100%',
          }}
        >
          {stageTiles.map((tile) => (
            <div key={tile.id} data-testid={`stage-tile-${tile.id}`} className="cloche-stage-slot" style={{ position: 'relative', minWidth: 0, minHeight: 0 }}>
              <VideoTile
                {...tile}
                pinned={pinnedIds.includes(tile.id)}
                spotlighted={spotlightIds.includes(tile.id)}
                onPin={handlePin}
                onSpotlight={tile.isScreen ? undefined : onSpotlight}
                onChat={onChat}
                menuActions={tile.isScreen ? undefined : actionsFor?.(tile)}
                alone={alone}
              />
            </div>
          ))}
        </div>
      </div>

      {showStrip ? (
        <div
          ref={handleRef}
          role="separator"
          aria-orientation={isVertical ? 'vertical' : 'horizontal'}
          aria-label={isVertical ? 'Resize the stage and the people beside it' : 'Resize the stage and the people below it'}
          tabIndex={0}
          data-testid="speaker-resize"
          className="cloche-content-resize"
          data-orientation={isVertical ? 'vertical' : 'horizontal'}
          {...handleProps}
        />
      ) : null}

      {showStrip ? (
        <div
          ref={stripRef}
          role="region"
          aria-label="Everyone else in the room"
          style={{
            display: 'flex',
            flexDirection: isVertical ? 'column' : 'row',
            gap: 'var(--cl-space-2)',
            overflowX: isVertical ? 'hidden' : 'auto',
            overflowY: isVertical ? 'auto' : 'hidden',
            width: isVertical ? `var(--strip-size, ${STRIP.side}px)` : '100%',
            height: isVertical ? '100%' : `var(--strip-size, ${STRIP.bottom}px)`,
            minHeight: isVertical ? 0 : '120px',
            flexShrink: 0,
            padding: 'var(--cl-space-1)',
          }}
        >
          {filmstripTiles.map((tile) => (
            <div
              key={tile.id}
              data-filmstrip-id={tile.id}
              role="button"
              tabIndex={0}
              aria-label={`Select ${tile.name}`}
              title={`Click to pin ${tile.name}`}
              aria-pressed={pinnedIds.includes(tile.id)}
              onClick={() => handlePin(tile.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  handlePin(tile.id);
                }
              }}
              // Each thumbnail keeps its placemat shape, upright 3:4 for a camera and 16:9 for a
              // share, at the strip's full height (or width, beside the stage); the strip scrolls
              // once they cannot fit (owner, 2026-11-27).
              style={{
                width: isVertical ? '100%' : undefined,
                height: isVertical ? undefined : '100%',
                aspectRatio: tile.isScreen ? '16 / 9' : '3 / 4',
                flex: 'none',
                position: 'relative',
                cursor: 'pointer',
              }}
            >
              <VideoTile
                {...tile}
                pinned={pinnedIds.includes(tile.id)}
                spotlighted={spotlightIds.includes(tile.id)}
                onPin={handlePin}
                onSpotlight={tile.isScreen ? undefined : onSpotlight}
                onChat={onChat}
                menuActions={tile.isScreen ? undefined : actionsFor?.(tile)}
                alone={alone}
              />
            </div>
          ))}
        </div>
      ) : null}

      <PageControls
        page={pageWindow.page}
        pageCount={pageWindow.pageCount}
        onPageChange={onPageChange}
        label="Speaker filmstrip pages"
      />
    </div>
  );
}
