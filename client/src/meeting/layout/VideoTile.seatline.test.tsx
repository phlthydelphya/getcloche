import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VideoTile } from './VideoTile';

let resize: ((width: number, height: number) => void) | null = null;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() {
      resize = (width, height) =>
        this.callback([{ contentRect: { width, height } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resize = null;
  document.body.innerHTML = '';
});

function Room({ speaking = false }: { speaking?: boolean }) {
  return (
    <div className="latch-room">
      <span data-security="securing" />
      <VideoTile id="ada" name="Ada" stream={null} isLocal={false} isScreen={false}
        videoEnabled={false} audioEnabled={true} speaking={speaking} alone />
    </div>
  );
}

const security = (state: string) => document.querySelector('[data-security]')!.setAttribute('data-security', state);

it('draws the seat line open while the keys settle, closed once the mark says verified, open again if lost', async () => {
  const { container, rerender } = render(<Room />);
  act(() => resize?.(240, 320));
  const line = () => container.querySelector('.cloche-seat-line');
  await waitFor(() => expect(line()).not.toBeNull());
  // Two halves from the stem at the bottom middle round to the top middle, 5px out from the picture.
  const halves = [...line()!.querySelectorAll('.cloche-seat-half')].map((path) => path.getAttribute('d'));
  expect(halves).toHaveLength(2);
  expect(halves[0]).toMatch(/^M 125 330 .* H 125$/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(line()!.hasAttribute('data-keyed')).toBe(false);

  act(() => security('verified'));
  await waitFor(() => expect(line()!.hasAttribute('data-keyed')).toBe(true));
  act(() => security('failed'));
  await waitFor(() => expect(line()!.hasAttribute('data-keyed')).toBe(false));

  rerender(<Room speaking />);
  expect(container.querySelector('.cloche-video-tile')!.hasAttribute('data-speaking')).toBe(true);
});
