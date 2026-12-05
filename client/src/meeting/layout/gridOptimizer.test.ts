import { describe, expect, it } from 'vitest';
import {
  calculateOptimalGrid,
  MAX_PAGE_TILES,
  paginateParticipants,
} from './gridOptimizer';

const CONTAINER = {
  containerWidth: 1280,
  containerHeight: 720,
} as const;

describe('Grid optimizer', () => {
  it('calculates single-tile geometry for one participant', () => {
    const grid = calculateOptimalGrid({ ...CONTAINER, participantCount: 1, maxPerPage: 1 });

    expect(grid.cols).toBe(1);
    expect(grid.rows).toBe(1);
    expect(grid.tileWidth).toBeGreaterThan(0);
    expect(grid.tileHeight).toBeGreaterThan(0);
    expect(grid.orphans).toBe(0);
    expect(grid.totalPages).toBe(1);
  });

  it('keeps upright 3:4 tiles in a wide room too, so the shape never changes as the window narrows', () => {
    const one = calculateOptimalGrid({ ...CONTAINER, participantCount: 1, maxPerPage: 1 });
    expect(one).toMatchObject({ cols: 1, rows: 1, tileWidth: 540, tileHeight: 720 });
    for (const count of [2, 4, 6, 9]) {
      const grid = calculateOptimalGrid({ ...CONTAINER, participantCount: count, maxPerPage: count });
      expect(grid.tileWidth / grid.tileHeight).toBeCloseTo(3 / 4, 1);
    }
  });

  it('gives upright 3:4 tiles on a screen taller than it is wide, stacked for two', () => {
    const one = calculateOptimalGrid({ containerWidth: 360, containerHeight: 600, participantCount: 1, maxPerPage: 1 });
    expect(one).toMatchObject({ cols: 1, rows: 1, tileWidth: 360, tileHeight: 480 });
    const two = calculateOptimalGrid({ containerWidth: 360, containerHeight: 600, participantCount: 2, maxPerPage: 2 });
    expect(two).toMatchObject({ cols: 1, rows: 2 });
    expect(two.tileWidth / two.tileHeight).toBeCloseTo(3 / 4, 1);
  });

  it('calculates 2x1 geometry for two participants', () => {
    const grid = calculateOptimalGrid({ ...CONTAINER, participantCount: 2, maxPerPage: 2 });

    expect(grid.cols).toBe(2);
    expect(grid.rows).toBe(1);
    expect(grid.orphans).toBe(0);
  });

  it('puts four upright tiles in one row of a wide room', () => {
    const grid = calculateOptimalGrid({ ...CONTAINER, participantCount: 4, maxPerPage: 4 });

    expect(grid.cols).toBe(4);
    expect(grid.rows).toBe(1);
    expect(grid.orphans).toBe(0);
  });

  it('calculates 2x2 geometry for four participants in a square room', () => {
    const grid = calculateOptimalGrid({ containerWidth: 800, containerHeight: 800, participantCount: 4, maxPerPage: 4 });

    expect(grid.cols).toBe(2);
    expect(grid.rows).toBe(2);
    expect(grid.orphans).toBe(0);
  });

  it('calculates 3x2 geometry for six participants', () => {
    const grid = calculateOptimalGrid({ ...CONTAINER, participantCount: 6, maxPerPage: 6 });

    expect(grid.cols).toBe(3);
    expect(grid.rows).toBe(2);
    expect(grid.orphans).toBe(0);
  });

  it('lays out every tile on a seven-participant page', () => {
    const grid = calculateOptimalGrid({ containerWidth: 900, containerHeight: 900, participantCount: 7, maxPerPage: 7 });

    expect(grid.perPage).toBe(7);
    expect(grid.rows).toBe(3);
    expect(grid.cols).toBe(3);
    expect(grid.rows * grid.cols).toBeGreaterThanOrEqual(7);
    expect(grid.orphans).toBe(1);
  });

  it('lays out every tile on a 25-participant page without a 9-tile cap', () => {
    const grid = calculateOptimalGrid({ ...CONTAINER, participantCount: 25, maxPerPage: 25 });

    expect(grid.perPage).toBe(25);
    expect(grid.rows).toBe(3);
    expect(grid.cols).toBe(9);
    expect(grid.rows * grid.cols).toBeGreaterThanOrEqual(25);
  });

  it('partitions visible and throttled tiles across pages', () => {
    const participantIds = Array.from({ length: 15 }, (_, index) => `p-${index + 1}`);

    const page0 = paginateParticipants(participantIds, 0, 9);
    expect(page0.totalPages).toBe(2);
    expect(page0.currentPage).toBe(0);
    expect(page0.visibleTileIds).toEqual(participantIds.slice(0, 9));
    expect(page0.throttledTileIds).toEqual(participantIds.slice(9));

    const page1 = paginateParticipants(participantIds, 1, 9);
    expect(page1.currentPage).toBe(1);
    expect(page1.visibleTileIds).toEqual(participantIds.slice(9));
    expect(page1.throttledTileIds).toEqual(participantIds.slice(0, 9));
  });

  it('uses 9 only as the default page size for the internal pager', () => {
    const participantIds = Array.from({ length: 12 }, (_, index) => `p-${index + 1}`);

    expect(MAX_PAGE_TILES).toBe(9);
    expect(paginateParticipants(participantIds, 0).visibleTileIds).toHaveLength(9);
  });

  it('clamps invalid page indices gracefully', () => {
    const ids = ['p-1', 'p-2', 'p-3'];

    expect(paginateParticipants(ids, -5, 9).currentPage).toBe(0);
    expect(paginateParticipants(ids, 999, 9).currentPage).toBe(0);
  });
});

it('keeps the grid rule: 16px between seats in a row and 32px between rows', () => {
  // Four upright seats, height-bound in 2 by 2: one 32px row gutter comes off the height.
  const grid = calculateOptimalGrid({ containerWidth: 1000, containerHeight: 832, participantCount: 4, maxPerPage: 9, columnGap: 16, rowGap: 32 });
  expect([grid.cols, grid.rows]).toEqual([2, 2]);
  expect([grid.tileWidth, grid.tileHeight]).toEqual([300, 400]);
  // A single gap still sets both.
  const even = calculateOptimalGrid({ containerWidth: 1000, containerHeight: 832, participantCount: 4, maxPerPage: 9, gap: 16 });
  expect([even.tileWidth, even.tileHeight]).toEqual([306, 408]);
});
