import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { calculateOptimalGrid } from './gridOptimizer';
import { packDynamicRows } from './layoutEngine';
import { BRIDGE_HEIGHT, useTilePage } from './useTilePage';
import { useLayoutStore } from './layoutStore';
import { PageControls } from './PageControls';
import type { GridGeometry, LayoutPageWindow, LayoutParticipantTile } from './types';
import { VideoTile } from './VideoTile';
import { GridRule } from './GridRule';
import type { RoomMenuAction } from '../room/RoomMenu';

export interface GalleryViewProps {
  tiles?: readonly LayoutParticipantTile[];
  dynamic?: boolean;
  window?: LayoutPageWindow;
  onPageChange: (page: number) => void;
  onPin?: (id: string) => void;
  onSpotlight?: (id: string, on: boolean) => void;
  /** Opens the room chat from a tile. */
  onChat?: (id: string) => void;
  /** The host tools a tile's menu offers for that person. */
  actionsFor?: (tile: LayoutParticipantTile) => RoomMenuAction[];
  /** The receiver's video slots; featured people past them are name cards (Q4). */
  videoSlots?: number;
  /** Shares shown as corner previews outside the gallery grid. */
  shareCards?: readonly LayoutParticipantTile[];
}

const NO_SHARES: readonly LayoutParticipantTile[] = [];

/** The grid rule (owner-approved, 2026-12-04; cloche-ds --cl-gutter-seat and --cl-gutter-row): the
    seats' lines live in the gutters, so seats in a row stand 16px apart and rows 32px apart. The
    numbers size the seats; the custom properties draw the same gaps. */
export const SEAT_GUTTER = 16;
export const ROW_GUTTER = 32;

function gridStyleFor(grid: GridGeometry): CSSProperties {
  return {
    display: 'grid',
    gridTemplateColumns:
      grid.cols > 0 ? `repeat(${grid.cols}, minmax(0, ${grid.tileWidth}px))` : undefined,
    gridTemplateRows:
      grid.rows > 0 ? `repeat(${grid.rows}, minmax(0, ${grid.tileHeight}px))` : undefined,
    alignContent: 'center',
    justifyContent: 'center',
    columnGap: `var(--cl-gutter-seat, ${SEAT_GUTTER}px)`,
    rowGap: `var(--cl-gutter-row, ${ROW_GUTTER}px)`,
    width: '100%',
    height: '100%',
    // The door side holds the grid rule's spine (--cl-gutter-door; 28px on a phone, room-lines.css)
    // and the gutter under the last row holds its rib, so the seats are sized without either.
    paddingTop: 'var(--cl-space-2)',
    paddingRight: 'var(--cl-space-2)',
    paddingBottom: `var(--cl-gutter-row, ${ROW_GUTTER}px)`,
    paddingLeft: 'var(--cloche-door-side, var(--cl-gutter-door, 56px))',
  };
}

export function GalleryView({
  window: suppliedWindow,
  tiles: roster = suppliedWindow?.tiles ?? [],
  dynamic = false,
  onPageChange,
  onPin,
  onSpotlight,
  onChat,
  actionsFor,
  videoSlots = Number.POSITIVE_INFINITY,
  shareCards = NO_SHARES,
}: GalleryViewProps) {
  // Room redesign R6: no tile buttons while you are the only person here.
  const alone = roster.filter((tile) => !tile.isScreen).length <= 1;
  const spotlightIds = useLayoutStore((state) => state.spotlightIds);
  const pinnedIds = useLayoutStore((state) => state.pinnedIds);
  const pageWindow = useTilePage(roster, shareCards, suppliedWindow, true, undefined, {
    useGalleryOrder: true,
    ...(shareCards.length ? { stageHeight: BRIDGE_HEIGHT.thumb, camerasOnly: true } : {}),
  });
  const tiles = pageWindow.tiles;
  const reorderTiles = useLayoutStore((state) => state.reorderTiles);
  const draggedId = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const endDrag = () => {
    draggedId.current = null;
    setDropTarget(null);
  };
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const updateSize = () => {
      const bounds = container.getBoundingClientRect();
      // The tiles sit inside the grid's padding, so size them from what is left. Without this a
      // width-bound tile came out one padding too wide on each side and was clipped on the right.
      const gridEl = container.firstElementChild;
      const pad = gridEl ? getComputedStyle(gridEl) : null;
      const px = (value: string | undefined) => Number.parseFloat(value ?? '') || 0;
      const width = Math.max(0, bounds.width - px(pad?.paddingLeft) - px(pad?.paddingRight));
      const height = Math.max(0, bounds.height - px(pad?.paddingTop) - px(pad?.paddingBottom));
      setContainerSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    };

    updateSize();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateSize);
      return () => window.removeEventListener('resize', updateSize);
    }

    const observer = new ResizeObserver(updateSize);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const grid = useMemo(
    () =>
      calculateOptimalGrid({
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
        participantCount: tiles.length,
        maxPerPage: pageWindow.pageSize,
        columnGap: SEAT_GUTTER,
        rowGap: ROW_GUTTER,
      }),
    [containerSize.height, containerSize.width, pageWindow.page, pageWindow.pageSize, tiles.length],
  );
  const packedRows = dynamic ? packDynamicRows(tiles.length, containerSize.width, containerSize.height) : [];
  const packedColumns = (packedRows[0] ?? 1) * (packedRows.at(-1) ?? 1);
  const packedCells = packedRows.flatMap((size, row) =>
    Array.from({ length: size }, (_, column) => ({ row, column, size })));
  const gridStyle = gridStyleFor(grid);
  // What moves a seat, so the grid rule lets go and redraws: who sits where, and the room's size.
  const seatsKey = `${tiles.map((tile) => tile.id).join(',')}|${dynamic ? packedRows.join('.') : `${grid.cols}x${grid.rows}`}|${containerSize.width}x${containerSize.height}`;
  if (dynamic) {
    gridStyle.gridTemplateColumns = `repeat(${packedColumns}, minmax(0, 1fr))`;
    gridStyle.gridTemplateRows = `repeat(${Math.max(1, packedRows.length)}, minmax(0, 1fr))`;
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        color: 'var(--cl-text)',
      }}
    >
      <div
        ref={containerRef}
        role="region"
        aria-label={dynamic ? 'Dynamic view' : 'Gallery view'}
        style={{
          flex: 1,
          minHeight: 0,
          position: 'relative',
          overflow: 'hidden',
        }}
      >
        <div
          data-testid="gallery-grid"
          data-dynamic={dynamic || undefined}
          data-page={pageWindow.page}
          data-tile-count={tiles.length}
          data-rows={dynamic ? packedRows.length : grid.rows}
          data-cols={dynamic ? packedRows[0] : grid.cols}
          data-tile-width={dynamic ? undefined : grid.tileWidth}
          data-tile-height={dynamic ? undefined : grid.tileHeight}
          style={gridStyle}
        >
          {tiles.map((tile, index) => {
            const cell = packedCells[index];
            const isOrphan = !cell && grid.orphans === 1 && index === tiles.length - 1;
            const spotlighted = spotlightIds.includes(tile.id);
            return (
              <div
                key={tile.id}
                className="cloche-gallery-cell"
                data-testid={`gallery-tile-${tile.id}`}
                data-screen={tile.isScreen || undefined}
                data-spotlit={spotlighted || undefined}
                data-gallery-id={tile.id}
                data-drop-target={dropTarget === tile.id || undefined}
                draggable={tiles.length > 1}
                onDragStart={(event) => {
                  if ((event.target as HTMLElement).closest('button')) {
                    event.preventDefault();
                    return;
                  }
                  draggedId.current = tile.id;
                  // The payload enables native drag. The peer ID stays in this gallery.
                  event.dataTransfer.setData('text/plain', '');
                  event.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(event) => {
                  if (!draggedId.current || draggedId.current === tile.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropTarget(tile.id);
                }}
                onDragLeave={(event) => {
                  const next = event.relatedTarget;
                  if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
                    setDropTarget(current => current === tile.id ? null : current);
                  }
                }}
                onDrop={(event) => {
                  if (!draggedId.current) return;
                  event.preventDefault();
                  reorderTiles(pageWindow.orderedIds, draggedId.current, tile.id);
                  endDrag();
                }}
                onDragEnd={endDrag}
                style={{
                  width: cell ? '100%' : grid.tileWidth || '100%',
                  height: cell ? '100%' : grid.tileHeight || '100%',
                  minWidth: 0,
                  minHeight: 0,
                  position: 'relative',
                  gridColumn: cell ? `span ${packedColumns / cell.size}` : isOrphan ? '1 / -1' : undefined,
                  justifySelf: isOrphan ? 'center' : undefined,
                }}
              >
                <VideoTile
                  {...tile}
                  stream={index < videoSlots ? tile.stream : null}
                  pinned={pinnedIds.includes(tile.id)}
                  spotlighted={spotlighted}
                  onPin={onPin}
                  onSpotlight={tile.isScreen ? undefined : onSpotlight}
                  onChat={onChat}
                  menuActions={tile.isScreen ? undefined : actionsFor?.(tile)}
                  alone={alone}
                />
                {tiles.length > 1 ? (
                  <button
                    type="button"
                    className="cloche-gallery-grip"
                    aria-label={`Move tile for ${tile.name}`}
                    title="Drag or use arrow keys to move this tile"
                    onPointerDown={(event) => {
                      if (event.button !== 0) return;
                      event.preventDefault();
                      event.currentTarget.setPointerCapture(event.pointerId);
                      draggedId.current = tile.id;
                    }}
                    onPointerMove={(event) => {
                      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-gallery-id]');
                      setDropTarget(target?.dataset.galleryId ?? null);
                    }}
                    onPointerUp={(event) => {
                      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-gallery-id]');
                      if (target?.dataset.galleryId) reorderTiles(pageWindow.orderedIds, tile.id, target.dataset.galleryId);
                      endDrag();
                    }}
                    onLostPointerCapture={endDrag}
                    onKeyDown={(event) => {
                      const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -grid.cols, ArrowDown: grid.cols }[event.key];
                      if (offset === undefined) return;
                      event.preventDefault();
                      let targetIndex = index + offset;
                      if (cell && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                        const row = cell.row + (event.key === 'ArrowUp' ? -1 : 1);
                        const column = Math.floor((cell.column + 0.5) * (packedRows[row] ?? 0) / cell.size);
                        targetIndex = packedCells.findIndex(candidate => candidate.row === row && candidate.column === column);
                      }
                      const target = tiles[targetIndex];
                      if (target) reorderTiles(pageWindow.orderedIds, tile.id, target.id);
                    }}
                  >
                    <span aria-hidden="true">⋮⋮</span>
                  </button>
                ) : null}
              </div>
            );
          })}

          {tiles.length === 0 ? (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gridColumn: '1 / -1',
                height: '100%',
                gap: 'var(--cl-space-2)',
                color: 'var(--cl-text-2)',
                fontSize: '16px',
              }}
            >
              <span>{roster.length ? 'No tiles match your layout settings.' : 'Waiting for people to come in…'}</span>
            </div>
          ) : null}
        </div>
        {tiles.length ? <GridRule region={containerRef} seatsKey={seatsKey} /> : null}
      </div>

      <PageControls
        page={pageWindow.page}
        pageCount={pageWindow.pageCount}
        onPageChange={onPageChange}
        label="Gallery pages"
      />
    </div>
  );
}
