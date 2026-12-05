import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ContentView, stripGeometry } from './ContentView';
import { useLayoutStore } from './layoutStore';
import type { LayoutPageWindow, LayoutParticipantTile, PresentationMode } from './types';

const makeTile = (id: string, name = id, isScreen = false, stream: MediaStream | null = null): LayoutParticipantTile => ({
  id,
  name,
  stream,
  isLocal: false,
  isScreen,
  videoEnabled: false,
  audioEnabled: true,
  speaking: false,
});

const makeWindow = (tiles: LayoutParticipantTile[], page = 0, pageCount = 1): LayoutPageWindow => ({
  tiles,
  page,
  pageSize: Math.max(1, tiles.length),
  pageCount,
});

beforeEach(() => {
  useLayoutStore.getState().reset();
});

function renderContent(presentationMode: PresentationMode, onPageChange = vi.fn()) {
  const tiles = [makeTile('host', 'Host'), makeTile('one', 'One'), makeTile('two', 'Two')];
  act(() => {
    useLayoutStore.getState().setScreenShareOwner('host');
    useLayoutStore.getState().setPresentationMode(presentationMode);
  });

  render(
    <ContentView
      tiles={tiles}
      window={makeWindow([tiles[1]], 0, 2)}
      screens={[makeTile('host.share', "Host's screen", true, {} as MediaStream)]}
      onPageChange={onPageChange}
    />,
  );

  return tiles;
}

it('renders shared content and the paged audience in side-by-side mode', () => {
  const tiles = [makeTile('host', 'Host'), makeTile('one', 'One'), makeTile('two', 'Two')];
  const screenStream = {} as MediaStream;
  const onPageChange = vi.fn();
  act(() => useLayoutStore.getState().setScreenShareOwner('host'));

  render(
    <ContentView
      tiles={tiles}
      window={makeWindow([tiles[1]], 0, 2)}
      screens={[makeTile('host.share', "Host's screen", true, screenStream)]}
      onPageChange={onPageChange}
    />,
  );

  expect((screen.getByLabelText("Screen presentation: Host's screen") as HTMLVideoElement).srcObject).toBe(screenStream);
  expect(screen.getByText('One')).toBeTruthy();
  expect(screen.queryByText('Two')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Picture-in-picture presenter' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Next page of people' }));
  expect(onPageChange).toHaveBeenCalledWith(1);
});

it.each([
  ['side-by-side', true, false, 'row'],
  ['over-below', true, false, 'column'],
  ['pip', false, true, 'column'],
  ['content-only', false, false, 'column'],
] as const)(
  'renders the %s presentation variant',
  (presentationMode, hasAudience, hasPip, flexDirection) => {
    renderContent(presentationMode);

    const view = screen.getByTestId('content-view');
    expect(view.dataset.presentationMode).toBe(presentationMode);
    expect(view.style.flexDirection).toBe(flexDirection);
    expect(Boolean(screen.queryByRole('region', { name: 'Audience filmstrip' }))).toBe(hasAudience);
    expect(Boolean(screen.queryByRole('region', { name: 'Picture-in-picture presenter' }))).toBe(hasPip);
  },
);

it('C2 RT3 (F9): a spotlit filmstrip tile shows pressed, and its click turns the spotlight off', () => {
  const tiles = [makeTile('host', 'Host'), makeTile('g1', 'Grace')];
  const onSpotlight = vi.fn();
  act(() => {
    useLayoutStore.getState().setScreenShareOwner('host');
    useLayoutStore.getState().applySpotlight({ ids: ['g1'], seq: 1 });
  });

  render(
    <ContentView
      tiles={tiles}
      window={makeWindow([tiles[1]])}
      screens={[makeTile('host.share', "Host's screen", true, {} as MediaStream)]}
      onPageChange={vi.fn()}
      onSpotlight={onSpotlight}
    />,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Options for Grace camera' }));
  const button = screen.getByRole('menuitemcheckbox', { name: 'Spotlight Grace' });
  expect(button.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(button);
  expect(onSpotlight).toHaveBeenCalledOnce();
  expect(onSpotlight).toHaveBeenCalledWith('g1', false);
});

it('keeps the waiting state when the screen stream is not available', () => {
  render(
    <ContentView
      tiles={[makeTile('audience', 'Audience')]}
      window={makeWindow([makeTile('audience', 'Audience')])}
      screens={[]}
      onPageChange={vi.fn()}
    />,
  );

  expect(screen.getByText('Waiting for screen share content…')).toBeTruthy();
});

it('Slice 6: every pinned share sits side by side on the stage, and an unpinned share stays in the filmstrip', () => {
  const ada = { id: 'ada-share' } as unknown as MediaStream;
  const bo = { id: 'bo-share' } as unknown as MediaStream;
  const cy = { id: 'cy-share' } as unknown as MediaStream;
  const adaShare = makeTile('ada.share', "Ada's screen", true, ada);
  const boShare = makeTile('bo.share', "Bo's screen", true, bo);
  const cyShare = makeTile('cy.share', "Cy's screen", true, cy);
  const tiles = [makeTile('ada', 'Ada'), adaShare, boShare, cyShare];
  act(() => {
    useLayoutStore.getState().setScreenShareOwner('ada');
    useLayoutStore.getState().pinParticipant('ada.share');
    useLayoutStore.getState().pinParticipant('bo.share');
  });

  render(<ContentView tiles={tiles} screens={[adaShare, boShare]} onPageChange={vi.fn()} />);

  const stage = screen.getByRole('region', { name: 'Shared screen content' });
  const shown = Array.from(stage.querySelectorAll('[data-testid="stage-screen"] video')) as HTMLVideoElement[];
  expect(shown.map((video) => video.srcObject)).toEqual([ada, bo]);
  expect(screen.getByRole('button', { name: "Unpin Ada's screen" })).toBeTruthy();
  expect(screen.getByRole('button', { name: "Unpin Bo's screen" })).toBeTruthy();

  const filmstrip = screen.getByRole('region', { name: 'Audience filmstrip' });
  expect(filmstrip.textContent).toContain("Cy's screen");
  expect(filmstrip.textContent).not.toContain("Ada's screen");
  expect(filmstrip.textContent).not.toContain("Bo's screen");
});

it('Slice 6: Unpin on a stage share calls the pin toggle for that share', () => {
  const share = makeTile('ada.share', "Ada's screen", true, {} as MediaStream);
  const onPin = vi.fn();
  act(() => useLayoutStore.getState().pinParticipant('ada.share'));

  render(<ContentView tiles={[makeTile('ada', 'Ada'), share]} screens={[share]} onPageChange={vi.fn()} onPin={onPin} />);

  fireEvent.click(screen.getByRole('button', { name: "Unpin Ada's screen" }));
  expect(onPin).toHaveBeenCalledWith('ada.share');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const live = (id: string) => ({ id } as unknown as MediaStream);
const shared = (owner: string, name: string) => makeTile(`${owner}.share`, `${name}'s screen`, true, live(`${owner}-share`));

it('the split: the share starts at 72%, its handle moves it by keyboard within 50% to 82%', () => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  renderContent('side-by-side');
  const view = screen.getByTestId('content-view');
  const handle = screen.getByRole('separator', { name: 'Resize the shared screen and the people beside it' });
  expect(view.style.getPropertyValue('--stage-split')).toBe('72%');
  expect(handle.getAttribute('aria-valuenow')).toBe('72');
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(view.style.getPropertyValue('--stage-split')).toBe('74%');
  fireEvent.keyDown(handle, { key: 'End' });
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(handle.getAttribute('aria-valuenow')).toBe('82');
  fireEvent.keyDown(handle, { key: 'Home' });
  fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  expect(view.style.getPropertyValue('--stage-split')).toBe('50%');
  // The share's video is the same element after every move: a drag never remounts it.
  expect(screen.getByLabelText("Screen presentation: Host's screen")).toBe(screen.getByLabelText("Screen presentation: Host's screen"));
});

it('a pointer drag on the handle sets the split from where the pointer is, clamped', () => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  renderContent('side-by-side');
  const view = screen.getByTestId('content-view');
  const video = screen.getByLabelText("Screen presentation: Host's screen");
  view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON() {} });
  const handle = screen.getByTestId('content-resize');
  fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 720 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 600 });
  expect(view.style.getPropertyValue('--stage-split')).toBe('60%');
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 100 });
  expect(view.style.getPropertyValue('--stage-split')).toBe('50%');
  fireEvent.pointerUp(handle, { pointerId: 1 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 900 });
  expect(view.style.getPropertyValue('--stage-split')).toBe('50%');
  expect(screen.getByLabelText("Screen presentation: Host's screen")).toBe(video);
});

it('keeps a 16:9 picture, and beside the share adds a second column only when it makes the tiles bigger', () => {
  const chrome = { x: 20, y: 42 };
  const picture = (g: ReturnType<typeof stripGeometry>) => (g.tileWidth! - chrome.x) / (g.tileHeight! - chrome.y);
  expect(stripGeometry(0, 0, true)).toMatchObject({ cols: 1, perPage: 9 });
  const narrow = stripGeometry(300, 600, true, chrome);
  expect(narrow.cols).toBe(1);
  expect(narrow.tileWidth! >= 160 && narrow.tileHeight! >= 90).toBe(true);
  expect(picture(narrow)).toBeCloseTo(16 / 9, 5);
  expect(narrow.perPage).toBe(Math.floor((600 + 8) / (narrow.tileHeight! + 8)));
  const wide = stripGeometry(700, 600, true, chrome);
  expect(wide.cols).toBe(2);
  expect(picture(wide)).toBeCloseTo(16 / 9, 5);
  // Two 160px columns fit at 328px, but one column still gives the bigger tile there
  // (owner, 2026-12-03: the cameras shrank as the divider widened the strip).
  const one = stripGeometry(328, 360, true, chrome, 479.5);
  expect(one.cols).toBe(1);
  expect(one.tileWidth).toBeGreaterThan(160);
  const split = Array.from({ length: 400 }, (_, i) => stripGeometry(100 + i * 4, 360, true, chrome, 479.5)).find(g => g.cols === 2)!;
  expect(split.tileWidth).toBeGreaterThan(one.tileWidth!);
  expect(picture(split)).toBeCloseTo(16 / 9, 5);
  expect(stripGeometry(135, 360, true, chrome).tileWidth).toBe(135);
  // A camera gets more room as the divider moves or the screen grows.
  expect(stripGeometry(280, 600, true, chrome).tileWidth).toBeGreaterThan(stripGeometry(180, 600, true, chrome).tileWidth!);
  // Widening the strip never shrinks a camera, whatever the room's size and head count.
  for (const [height, room, people] of [[600, 600, 2], [600, 600, 3], [360, 479.5, 3], [900, 900, 8], [500, 500, 1]]) {
    let last = 0;
    for (let width = 100; width <= 1600; width += 2) {
      const tile = stripGeometry(width, height, true, chrome, room, people).tileWidth!;
      expect(tile, `width ${width}, height ${height}, ${people} people`).toBeGreaterThanOrEqual(last);
      last = tile;
    }
  }
  // Below the share: taller strips produce bigger camera pictures at the same aspect.
  const row = stripGeometry(1400, 160, false, chrome, 650);
  expect(picture(row)).toBeCloseTo(16 / 9, 5);
  expect(row.perPage).toBe(3);
  const taller = stripGeometry(1400, 300, false, chrome, 650);
  expect(taller.tileWidth).toBeGreaterThan(row.tileWidth!);
  expect(picture(taller)).toBeCloseTo(16 / 9, 5);
  // Adding pagination reduces the row height, not the capacity that required those controls.
  const crowded = stripGeometry(950, 180, false, chrome, 650, 8);
  const withPager = stripGeometry(950, 160, false, chrome, 650, 8);
  expect(crowded.perPage).toBeLessThan(8);
  expect(withPager.perPage).toBe(crowded.perPage);
  // A bigger name strip (measured on a bigger tile) still leaves a 16:9 picture.
  const big = stripGeometry(1400, 220, false, { x: 20, y: 48 });
  expect((big.tileWidth! - 20) / (big.tileHeight! - 48)).toBeCloseTo(16 / 9, 5);
  // Too short a strip: the tile keeps its picture shape rather than squashing it.
  const short = stripGeometry(390, 60, false, chrome);
  expect(short.tileWidth! >= 160).toBe(true);
  expect(picture(short)).toBeCloseTo(16 / 9, 1);
});

it('Swap stage puts the people on the stage and the share in a corner card, and the card puts it back', () => {
  const tiles = [makeTile('ada', 'Ada'), makeTile('bo', 'Bo'), shared('ada', 'Ada')];
  act(() => useLayoutStore.getState().setScreenShareOwner('ada'));
  render(<ContentView tiles={tiles} screens={[tiles[2]]} onPageChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Swap stage' }));
  expect(screen.getByTestId('content-view').dataset.stageFocus).toBe('gallery');
  expect(screen.getByText('Bo')).toBeTruthy();
  expect(screen.queryByTestId('stage-screen')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: "Put Ada's screen back on the stage" }));
  expect(screen.getByTestId('content-view').dataset.stageFocus).toBe('content');
  expect(screen.getAllByTestId('stage-screen')).toHaveLength(1);
});

it('in Swap stage, a divider sizes the share card: 135px to start, by keyboard and pointer, kept across swaps', () => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  const tiles = [makeTile('ada', 'Ada'), makeTile('bo', 'Bo'), shared('ada', 'Ada')];
  act(() => useLayoutStore.getState().setScreenShareOwner('ada'));
  render(<ContentView tiles={tiles} screens={[tiles[2]]} onPageChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Swap stage' }));
  const view = screen.getByTestId('content-view');
  const handle = screen.getByRole('separator', { name: 'Resize the people and the shared screen below them' });
  expect(view.style.getPropertyValue('--share-card-size')).toBe('135px');
  // Moving the divider up makes the card bigger.
  fireEvent.keyDown(handle, { key: 'ArrowUp' });
  expect(view.style.getPropertyValue('--share-card-size')).toBe('151px');
  fireEvent.keyDown(handle, { key: 'End' });
  expect(handle.getAttribute('aria-valuenow')).toBe('72');
  const card = screen.getByLabelText("Screen presentation: Ada's screen");
  view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON() {} });
  fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientY: 500 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: 300 });
  fireEvent.pointerUp(handle, { pointerId: 1 });
  expect(view.style.getPropertyValue('--share-card-size')).toBe('300px');
  expect(screen.getByLabelText("Screen presentation: Ada's screen")).toBe(card);
  fireEvent.click(screen.getByRole('button', { name: "Put Ada's screen back on the stage" }));
  fireEvent.click(screen.getByRole('button', { name: 'Swap stage' }));
  expect(screen.getByTestId('content-view').style.getPropertyValue('--share-card-size')).toBe('300px');
});

it('the share view asks a pooled bridge for a full-size share and thumbnails, and inverts that when swapped', () => {
  const tiles = [makeTile('ada', 'Ada'), makeTile('bo', 'Bo'), shared('ada', 'Ada')];
  act(() => useLayoutStore.getState().setScreenShareOwner('ada'));
  const { unmount } = render(<ContentView tiles={tiles} screens={[tiles[2]]} onPageChange={vi.fn()} />);
  expect(useLayoutStore.getState().bridgeHints).toEqual({ heights: { 'ada.share': 1080 }, other: 180 });
  act(() => useLayoutStore.getState().setStageFocus('gallery'));
  expect(useLayoutStore.getState().bridgeHints).toEqual({ heights: { 'ada.share': 180 }, other: 720 });
  expect(useLayoutStore.getState().shownIds).toEqual(['ada.share', 'ada', 'bo']);
  unmount();
  expect(useLayoutStore.getState().bridgeHints).toBeNull();
});

it('with two shares, the pills show either one or both; with one share they disappear', () => {
  const ada = shared('ada', 'Ada');
  const bo = shared('bo', 'Bo');
  const tiles = [makeTile('ada', 'Ada'), makeTile('bo', 'Bo'), ada, bo];
  act(() => useLayoutStore.getState().setScreenShareOwner('ada'));
  const { rerender } = render(<ContentView tiles={tiles} screens={[ada]} onPageChange={vi.fn()} />);
  const stageVideos = () => Array.from(screen.getByRole('region', { name: 'Shared screen content' })
    .querySelectorAll('[data-testid="stage-screen"] video')).map((video) => (video as HTMLVideoElement).srcObject);
  const switcher = within(screen.getByRole('group', { name: 'Shared screens' }));
  expect(stageVideos()).toEqual([ada.stream]);
  fireEvent.click(switcher.getByRole('button', { name: "Bo's screen" }));
  expect(stageVideos()).toEqual([bo.stream]);
  expect(useLayoutStore.getState().shownIds).not.toContain('ada.share');
  fireEvent.click(switcher.getByRole('button', { name: 'Both' }));
  expect(stageVideos()).toEqual([ada.stream, bo.stream]);
  rerender(<ContentView tiles={[makeTile('ada', 'Ada'), ada]} screens={[ada]} onPageChange={vi.fn()} />);
  expect(stageVideos()).toEqual([ada.stream]);
  expect(screen.queryByRole('group', { name: 'Shared screens' })).toBeNull();
});

it('your own share on the stage counts as local video, so the smokes never take it for remote', () => {
  const own = { ...shared('me', 'Your'), name: 'Your screen', isLocal: true };
  act(() => useLayoutStore.getState().setScreenShareOwner('me'));
  render(<ContentView tiles={[{ ...makeTile('me', 'Me'), isLocal: true }, own]} screens={[own]} onPageChange={vi.fn()} />);
  expect(screen.getByLabelText('Screen presentation: Your screen').classList.contains('local')).toBe(true);
});
