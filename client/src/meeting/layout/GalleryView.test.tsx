import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GalleryView } from './GalleryView';
import { useLayoutStore } from './layoutStore';
import type { LayoutPageWindow, LayoutParticipantTile } from './types';

const makeTile = (id: string, name = id): LayoutParticipantTile => ({
  id,
  name,
  stream: null,
  isLocal: false,
  isScreen: false,
  videoEnabled: false,
  audioEnabled: true,
  speaking: false,
});

const makeWindow = (
  tiles: LayoutParticipantTile[],
  page = 0,
  pageCount = 2,
  pageSize = Math.max(1, tiles.length),
): LayoutPageWindow => ({
  tiles,
  page,
  pageSize,
  pageCount,
});

let triggerResize: (() => void) | null = null;
let containerSize = { width: 1280, height: 720 };

beforeEach(() => {
  useLayoutStore.getState().reset();
  triggerResize = null;
  containerSize = { width: 1280, height: 720 };
  vi.stubGlobal(
    'ResizeObserver',
    class {
      // Every tile's seat line watches its own picture too, so a resize reaches each live observer.
      static live = new Set<() => void>();

      private readonly notify: () => void;

      constructor(callback: ResizeObserverCallback) {
        this.notify = () => callback([], this as unknown as ResizeObserver);
        const live = (this.constructor as unknown as { live: Set<() => void> }).live;
        triggerResize = () => live.forEach((notify) => notify());
      }

      observe() {
        (this.constructor as unknown as { live: Set<() => void> }).live.add(this.notify);
      }

      unobserve() {}

      disconnect() {
        (this.constructor as unknown as { live: Set<() => void> }).live.delete(this.notify);
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: containerSize.width,
        bottom: containerSize.height,
        width: containerSize.width,
        height: containerSize.height,
        toJSON: () => containerSize,
      }) as DOMRect,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('renders the supplied external window instead of slicing the full meeting', () => {
  const onPageChange = vi.fn();
  render(
    <GalleryView
      window={makeWindow([makeTile('b', 'Bravo'), makeTile('c', 'Charlie')])}
      onPageChange={onPageChange}
    />,
  );

  expect(screen.getByText('Bravo')).toBeTruthy();
  expect(screen.getByText('Charlie')).toBeTruthy();
  expect(screen.queryByText('Alpha')).toBeNull();
  expect(screen.getByRole('navigation', { name: 'Gallery pages' })).toBeTruthy();
});

it('uses page-local dynamic geometry and reflows after resize, page, and tile changes', () => {
  const tiles = Array.from({ length: 25 }, (_, index) => makeTile(`p-${index + 1}`));
  const { rerender } = render(
    <GalleryView window={makeWindow(tiles, 0, 2, 25)} onPageChange={vi.fn()} />,
  );

  let grid = screen.getByTestId('gallery-grid');
  expect(grid.dataset.tileCount).toBe('25');
  // Upright 3:4 placemats in a wide room: three rows of nine.
  expect(grid.dataset.rows).toBe('3');
  expect(grid.dataset.cols).toBe('9');
  expect(screen.getByTestId('gallery-tile-p-25')).toBeTruthy();
  const originalWidth = Number(grid.dataset.tileWidth);

  containerSize = { width: 640, height: 360 };
  act(() => triggerResize?.());
  grid = screen.getByTestId('gallery-grid');
  expect(Number(grid.dataset.tileWidth)).toBeLessThan(originalWidth);

  const nextPage = Array.from({ length: 25 }, (_, index) => makeTile(`next-${index + 1}`));
  rerender(<GalleryView window={makeWindow(nextPage, 1, 2, 25)} onPageChange={vi.fn()} />);
  expect(screen.getByTestId('gallery-grid').dataset.page).toBe('1');
  expect(screen.getByText('next-25')).toBeTruthy();

  const sevenTiles = Array.from({ length: 7 }, (_, index) => makeTile(`seven-${index + 1}`));
  // Under the grid rule's wider row gutter, a stage a little taller than wide keeps 3 by 3.
  containerSize = { width: 900, height: 1000 };
  act(() => triggerResize?.());
  rerender(<GalleryView window={makeWindow(sevenTiles, 1, 3, 7)} onPageChange={vi.fn()} />);
  grid = screen.getByTestId('gallery-grid');
  expect(grid.dataset.tileCount).toBe('7');
  expect(grid.dataset.rows).toBe('3');
  expect(grid.dataset.cols).toBe('3');
  expect(screen.queryByTestId('gallery-tile-p-1')).toBeNull();

  const orphan = screen.getByTestId('gallery-tile-seven-7');
  expect(orphan.style.gridColumn).toBe('1 / -1');
  expect(orphan.style.justifySelf).toBe('center');
});

it('sizes a width-bound tile inside the grid padding, so its right edge is never clipped', () => {
  containerSize = { width: 1056, height: 2000 };
  render(<GalleryView window={makeWindow([makeTile('solo', 'Solo')], 0, 1, 1)} onPageChange={vi.fn()} />);
  const grid = screen.getByTestId('gallery-grid');
  // jsdom does not resolve the padding token, so give the grid the 8px it has in a browser.
  grid.style.padding = '8px';
  act(() => triggerResize?.());
  expect(Number(screen.getByTestId('gallery-grid').dataset.tileWidth)).toBe(1040);
});

it('reports page changes without clearing the pin or PiP', () => {
  const onPageChange = vi.fn();
  useLayoutStore.getState().pinParticipant('pinned');
  useLayoutStore.getState().togglePip();

  render(
    <GalleryView
      window={makeWindow([makeTile('b')], 0, 3)}
      onPageChange={onPageChange}
    />,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  expect(onPageChange).toHaveBeenCalledWith(1);
  expect(useLayoutStore.getState().pinnedIds).toEqual(['pinned']);
  expect(useLayoutStore.getState().isPipEnabled).toBe(false);
});

it('C6 (Q4): past the video slots, the last people in precedence order are name cards with no <video>', () => {
  const tiles = Array.from({ length: 10 }, (_, i) => ({
    ...makeTile(`t${i}`),
    stream: {} as MediaStream,
    videoEnabled: true,
  }));
  act(() => {
    useLayoutStore.getState().applySpotlight({ ids: ['t9'], seq: 1 });
    useLayoutStore.getState().pinParticipant('t9');
  });

  const { container } = render(<GalleryView window={makeWindow(tiles, 0, 1)} onPageChange={vi.fn()} videoSlots={8} />);

  expect(container.querySelectorAll('video')).toHaveLength(8);
  expect(screen.getByTestId('gallery-tile-t9').querySelector('video')).not.toBeNull();
  expect(screen.getByTestId('gallery-tile-t9').getAttribute('data-spotlit')).toBe('true');
  expect(screen.getByTestId('gallery-tile-t7').querySelector('video')).toBeNull();
  expect(screen.getByTestId('gallery-tile-t8').querySelector('video')).toBeNull();
  expect(screen.getByTestId('gallery-tile-t6').querySelector('video')).not.toBeNull();
});

it('F9: in a set of two, pressing the second asks to remove only that person; the first stays pressed', () => {
  const tiles = ['t0', 't1', 't2'].map((id) => makeTile(id));
  const onSpotlight = vi.fn();
  act(() => useLayoutStore.getState().applySpotlight({ ids: ['t0', 't1'], seq: 1 }));

  render(<GalleryView window={makeWindow(tiles, 0, 1)} onPageChange={vi.fn()} onSpotlight={onSpotlight} />);

  // Spotlight sits in each tile's "more" menu (owner, 2026-11-21).
  const spotlightItem = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: `Options for ${name} camera` }));
    return screen.getByRole('menuitemcheckbox', { name: `Spotlight ${name}` });
  };
  fireEvent.click(spotlightItem('t1'));
  expect(onSpotlight.mock.calls).toEqual([['t1', false]]);
  expect(spotlightItem('t0').getAttribute('aria-checked')).toBe('true');
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  expect(spotlightItem('t2').getAttribute('aria-checked')).toBe('false');
});

it('reorders keyed tiles without replacing their video elements or streams', () => {
  const tiles = ['a', 'b', 'c'].map(id => ({ ...makeTile(id), videoEnabled: true, stream: {} as MediaStream }));
  render(<GalleryView tiles={tiles} onPageChange={vi.fn()} />);
  const grid = screen.getByTestId('gallery-grid');
  const a = screen.getByTestId('gallery-tile-a');
  const video = a.querySelector('video');
  const dataTransfer = { setData: vi.fn() };
  fireEvent.dragStart(a, { dataTransfer });
  expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', '');
  fireEvent.drop(screen.getByTestId('gallery-tile-c'), { dataTransfer });
  expect([...grid.children].map(el => el.getAttribute('data-testid')))
    .toEqual(['gallery-tile-b', 'gallery-tile-c', 'gallery-tile-a']);
  expect(screen.getByTestId('gallery-tile-a').querySelector('video')).toBe(video);
  expect(video?.srcObject).toBe(tiles[0].stream);
});
