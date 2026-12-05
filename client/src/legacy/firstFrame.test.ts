import { afterEach, expect, it, vi } from 'vitest';
import { FIRST_FRAME_MS, firstFrame } from './firstFrame';

const track = { kind: 'video' } as MediaStreamTrack;

// The element the check makes, caught as it is made.
function catchVideo() {
  const made: HTMLVideoElement[] = [];
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((name: string) => {
    const el = create(name);
    if (name === 'video') made.push(el as HTMLVideoElement);
    return el;
  }) as typeof document.createElement);
  return made;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('resolves true at the first frame, through a muted element it lets go of after', async () => {
  vi.stubGlobal('MediaStream', class { constructor(readonly tracks: MediaStreamTrack[]) {} });
  const made = catchVideo();
  const shown = firstFrame(track);
  const [video] = made;
  expect(video.muted).toBe(true);
  expect((video.srcObject as unknown as { tracks: MediaStreamTrack[] }).tracks).toEqual([track]);
  video.onloadeddata?.(new Event('loadeddata'));
  await expect(shown).resolves.toBe(true);
  expect(video.srcObject).toBeNull();
});

it('resolves false when no frame comes in time', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('MediaStream', class { constructor(readonly tracks: MediaStreamTrack[]) {} });
  const made = catchVideo();
  const shown = firstFrame(track);
  vi.advanceTimersByTime(FIRST_FRAME_MS - 1);
  let settled = false;
  void shown.then(() => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  vi.advanceTimersByTime(1);
  await expect(shown).resolves.toBe(false);
  expect(made[0].srcObject).toBeNull();
  expect(made[0].onloadeddata).toBeNull();
});

it('resolves true where it cannot look, so no camera is held back on that', async () => {
  vi.stubGlobal('MediaStream', undefined);
  await expect(firstFrame(track)).resolves.toBe(true);
});
