import type { GridGeometry } from './types';

export const MAX_PAGE_TILES = 9;
/** Every camera placemat in the room views is upright 3:4, however the window is sized. A 16:9
    tile on a phone was a thin band that lost the top and bottom of an upright camera (owner,
    2026-11-22), and switching between 16:9 and 3:4 as the window narrowed changed the picture's
    shape mid-call (owner, 2026-11-27). Shares keep 16:9 (room-lines.css). */
export const CAMERA_ASPECT = 3 / 4;

export interface GridCalcOptions {
  containerWidth: number;
  containerHeight: number;
  participantCount: number;
  maxPerPage: number;
  gap?: number;
  /** The gutters between rows and between seats in a row, where they differ (the grid rule:
      cloche-ds --cl-gutter-row and --cl-gutter-seat). Each falls back to gap. */
  rowGap?: number;
  columnGap?: number;
}

export function calculateOptimalGrid({
  containerWidth,
  containerHeight,
  participantCount,
  maxPerPage,
  gap = 12,
  rowGap = gap,
  columnGap = gap,
}: GridCalcOptions): GridGeometry {
  if (participantCount <= 0) {
    return {
      rows: 0,
      cols: 0,
      tileWidth: 0,
      tileHeight: 0,
      orphans: 0,
      perPage: maxPerPage,
      totalPages: 1,
    };
  }

  const perPage = Math.min(participantCount, maxPerPage);
  const totalPages = Math.max(1, Math.ceil(participantCount / maxPerPage));

  const aspect = CAMERA_ASPECT;
  let bestCols = 1;
  let bestRows = 1;
  let maxTileArea = 0;
  let bestTileWidth = 0;
  let bestTileHeight = 0;

  for (let cols = 1; cols <= perPage; cols += 1) {
    const rows = Math.ceil(perPage / cols);
    const availableWidth = containerWidth - (cols - 1) * columnGap;
    const availableHeight = containerHeight - (rows - 1) * rowGap;

    if (availableWidth <= 0 || availableHeight <= 0) {
      continue;
    }

    const candidateWidth = availableWidth / cols;
    const candidateHeight = availableHeight / rows;
    let tileWidth = candidateWidth;
    let tileHeight = candidateWidth / aspect;

    if (tileHeight > candidateHeight) {
      tileHeight = candidateHeight;
      tileWidth = candidateHeight * aspect;
    }

    const area = tileWidth * tileHeight;
    if (area > maxTileArea) {
      maxTileArea = area;
      bestCols = cols;
      bestRows = rows;
      bestTileWidth = Math.floor(tileWidth);
      bestTileHeight = Math.floor(tileHeight);
    }
  }

  const itemsOnLastRow = perPage % bestCols;
  const orphans = itemsOnLastRow === 1 && bestCols > 2 ? 1 : 0;

  return {
    rows: bestRows,
    cols: bestCols,
    tileWidth: bestTileWidth,
    tileHeight: bestTileHeight,
    orphans,
    perPage: maxPerPage,
    totalPages,
  };
}

export function paginateParticipants(
  allParticipantIds: string[],
  pageIndex: number,
  pageSize = MAX_PAGE_TILES,
): {
  visibleTileIds: string[];
  throttledTileIds: string[];
  totalPages: number;
  currentPage: number;
} {
  const total = allParticipantIds.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(Math.max(0, pageIndex), totalPages - 1);
  const startIndex = currentPage * pageSize;
  const visibleTileIds = allParticipantIds.slice(startIndex, startIndex + pageSize);
  const visibleSet = new Set(visibleTileIds);
  const throttledTileIds = allParticipantIds.filter((id) => !visibleSet.has(id));

  return {
    visibleTileIds,
    throttledTileIds,
    totalPages,
    currentPage,
  };
}
