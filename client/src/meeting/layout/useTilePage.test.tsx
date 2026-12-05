import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { MAX_PAGE_TILES } from './gridOptimizer';
import { useLayoutStore } from './layoutStore';
import { useTilePage } from './useTilePage';
import type { LayoutParticipantTile } from './types';

const tile = (id: string, extra: Partial<LayoutParticipantTile> = {}): LayoutParticipantTile => ({
  id,
  name: id,
  stream: null,
  isLocal: false,
  isScreen: false,
  videoEnabled: false,
  audioEnabled: true,
  speaking: false,
  ...extra,
});

beforeEach(() => {
  useLayoutStore.getState().reset();
});

// Slice 7: a pooled call asks the bridge for exactly the tiles on show.
it('reports the remote tiles on show, stage first, never the local tile', () => {
  const tiles = [tile('me', { isLocal: true }), ...Array.from({ length: 12 }, (_, i) => tile(`p${i}`))];
  const share = tile('p5.share', { isScreen: true });
  const { result } = renderHook(() => useTilePage(tiles, [share]));
  const shown = useLayoutStore.getState().shownIds;
  expect(shown[0]).toBe('p5.share');
  expect(shown).not.toContain('me');
  expect(shown.slice(1)).toEqual(result.current.tiles.filter(t => !t.isLocal).map(t => t.id));
  expect(shown.length).toBeLessThanOrEqual(MAX_PAGE_TILES + 1);
});

it('follows a page change, and keeps only the stage when the audience is hidden', () => {
  const tiles = Array.from({ length: 12 }, (_, i) => tile(`p${i}`));
  const { result, rerender } = renderHook(({ audience }) => useTilePage(tiles, [], undefined, audience), {
    initialProps: { audience: true },
  });
  const first = useLayoutStore.getState().shownIds;
  act(() => useLayoutStore.getState().setGalleryPage(1));
  rerender({ audience: true });
  const second = useLayoutStore.getState().shownIds;
  expect(second).toEqual(result.current.tiles.map(t => t.id));
  expect(second.some(id => first.includes(id))).toBe(false);
  rerender({ audience: false });
  expect(useLayoutStore.getState().shownIds).toEqual([]);
});

it('an unchanged list leaves the store as it was', () => {
  useLayoutStore.getState().setShownIds(['a', 'b']);
  const before = useLayoutStore.getState();
  useLayoutStore.getState().setShownIds(['a', 'b']);
  expect(useLayoutStore.getState()).toBe(before);
});
