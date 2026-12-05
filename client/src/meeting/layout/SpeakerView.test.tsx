import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { SpeakerView } from './SpeakerView';
import { LayoutEngine } from './layoutEngine';
import { useLayoutStore } from './layoutStore';
import type { LayoutPageWindow, LayoutParticipantTile } from './types';

const makeTile = (id: string, name = id, isLocal = false): LayoutParticipantTile => ({
  id,
  name,
  stream: null,
  isLocal,
  isScreen: false,
  videoEnabled: false,
  audioEnabled: true,
  speaking: false,
});

const makeWindow = (tiles: LayoutParticipantTile[], page = 0, pageCount = 1): LayoutPageWindow => ({
  tiles,
  page,
  pageSize: 2,
  pageCount,
});

beforeEach(() => {
  useLayoutStore.getState().reset();
});

it('uses spotlight, then pin, then active speaker for the global stage', () => {
  const tiles = [
    makeTile('local', 'Local', true),
    makeTile('pinned', 'Pinned'),
    makeTile('speaker', 'Speaker'),
    makeTile('spotlit', 'Spotlit'),
  ];
  const resolveStage = vi.spyOn(LayoutEngine.prototype, 'resolveStage');
  const { rerender } = render(
    <SpeakerView
      tiles={tiles}
      window={makeWindow([tiles[0]], 0, 2)}
      onPageChange={vi.fn()}
    />,
  );

  expect(resolveStage).toHaveBeenCalled();

  act(() => {
    useLayoutStore.getState().applySpotlight({ ids: ['spotlit'], seq: 1 });
    useLayoutStore.getState().pinParticipant('pinned');
    useLayoutStore.getState().setActiveSpeaker('speaker');
  });

  let stage = screen.getByRole('region', { name: 'Active speaker stage' });
  expect(within(stage).getByText('Spotlit')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Everyone else in the room' }).textContent).not.toContain('Spotlit');

  act(() => useLayoutStore.getState().applySpotlight({ ids: [], seq: 2 }));
  stage = screen.getByRole('region', { name: 'Active speaker stage' });
  expect(within(stage).getByText('Pinned')).toBeTruthy();

  act(() => useLayoutStore.getState().unpinAll());
  stage = screen.getByRole('region', { name: 'Active speaker stage' });
  expect(within(stage).getByText('Speaker')).toBeTruthy();

  rerender(
    <SpeakerView
      tiles={tiles}
      window={makeWindow([tiles[0]], 1, 2)}
      onPageChange={vi.fn()}
    />,
  );
  expect(screen.getByRole('navigation', { name: 'Speaker filmstrip pages' })).toBeTruthy();
});

it('keeps an off-page featured participant on the stage while paging the filmstrip', () => {
  const tiles = [makeTile('visible', 'Visible'), makeTile('off-page', 'Off page')];
  act(() => useLayoutStore.getState().applySpotlight({ ids: ['off-page'], seq: 1 }));
  const onPageChange = vi.fn();

  render(
    <SpeakerView
      tiles={tiles}
      window={makeWindow([tiles[0]], 0, 2)}
      onPageChange={onPageChange}
    />,
  );

  const stage = screen.getByRole('region', { name: 'Active speaker stage' });
  expect(within(stage).getByText('Off page')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Everyone else in the room' }).textContent).toContain('Visible');
  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  expect(onPageChange).toHaveBeenCalledWith(1);
});

it('C1 (N3): the stage is the spotlight set, pins lead the filmstrip, and pins return when the set clears', () => {
  const tiles = ['a', 'b', 'p', 'q', 'r'].map((id) => makeTile(id, id.toUpperCase()));
  act(() => {
    useLayoutStore.getState().applySpotlight({ ids: ['a', 'b'], seq: 1 });
    useLayoutStore.getState().pinParticipant('q');
    useLayoutStore.getState().pinParticipant('p');
  });

  render(<SpeakerView tiles={tiles} window={makeWindow(tiles, 0, 1)} onPageChange={vi.fn()} />);

  const stage = () => screen.getByTestId('speaker-stage');
  expect(Array.from(stage().querySelectorAll('[data-testid^="stage-tile-"]')).map((el) => el.getAttribute('data-testid'))).toEqual([
    'stage-tile-a',
    'stage-tile-b',
  ]);
  const filmstrip = screen.getByRole('region', { name: 'Everyone else in the room' });
  expect(Array.from(filmstrip.querySelectorAll('[data-testid^="video-tile-"]')).map((el) => el.getAttribute('data-testid'))).toEqual([
    'video-tile-q',
    'video-tile-p',
    'video-tile-r',
  ]);

  act(() => useLayoutStore.getState().applySpotlight({ ids: [], seq: 2 }));
  expect(Array.from(stage().querySelectorAll('[data-testid^="stage-tile-"]')).map((el) => el.getAttribute('data-testid'))).toEqual([
    'stage-tile-q',
    'stage-tile-p',
  ]);
});

it('a divider sizes the strip below the stage: 140px to start, by keyboard and pointer, within its limits', () => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  try {
    render(<SpeakerView tiles={[makeTile('local', 'Local', true), makeTile('a', 'A'), makeTile('b', 'B')]} onPageChange={vi.fn()} />);
    const handle = screen.getByRole('separator', { name: 'Resize the stage and the people below it' });
    const view = handle.parentElement as HTMLElement;
    expect(view.style.getPropertyValue('--strip-size')).toBe('140px');
    expect(handle.getAttribute('aria-valuenow')).toBe('140');
    // Moving the divider up gives the strip more room.
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(view.style.getPropertyValue('--strip-size')).toBe('156px');
    fireEvent.keyDown(handle, { key: 'End' });
    expect(view.style.getPropertyValue('--strip-size')).toBe('120px');
    view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON() {} });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientY: 470 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 400 });
    expect(view.style.getPropertyValue('--strip-size')).toBe('200px');
    fireEvent.pointerUp(handle, { pointerId: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 100 });
    expect(view.style.getPropertyValue('--strip-size')).toBe('200px');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('beside the stage, the divider runs side to side and the strip starts 200px wide', () => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  try {
    act(() => useLayoutStore.getState().setFilmstripPosition('side'));
    render(<SpeakerView tiles={[makeTile('local', 'Local', true), makeTile('a', 'A'), makeTile('b', 'B')]} onPageChange={vi.fn()} />);
    const handle = screen.getByRole('separator', { name: 'Resize the stage and the people beside it' });
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect((handle.parentElement as HTMLElement).style.getPropertyValue('--strip-size')).toBe('200px');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle.getAttribute('aria-valuenow')).toBe('216');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('shows no divider while no one is in the strip', () => {
  render(<SpeakerView tiles={[makeTile('a', 'A')]} onPageChange={vi.fn()} />);
  expect(screen.queryByRole('separator')).toBeNull();
});
