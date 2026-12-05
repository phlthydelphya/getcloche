import { useRef } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GridRule } from './GridRule';

/** Two rows: three seats over two, each 120 x 160 with 16px between seats and 32px between rows. */
const SEATS = [
  { x: 56, y: 8 }, { x: 192, y: 8 }, { x: 328, y: 8 },
  { x: 56, y: 200 }, { x: 192, y: 200 },
];

function Room({ seatsKey }: { seatsKey: string }) {
  const region = useRef<HTMLDivElement>(null);
  return (
    <div className="latch-room">
      <div ref={region} data-testid="region">
        <div data-testid="gallery-grid" style={{ paddingLeft: '56px' }}>
          {SEATS.map((_, index) => (
            <div key={index} className="cloche-gallery-cell">
              <div className="cloche-video-tile" data-seat={index} />
            </div>
          ))}
        </div>
        <GridRule region={region} seatsKey={seatsKey} />
      </div>
    </div>
  );
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const seat = this.dataset.seat === undefined ? null : SEATS[Number(this.dataset.seat)]!;
    const r = seat ? { x: seat.x, y: seat.y, width: 120, height: 160 } : { x: 0, y: 0, width: 600, height: 420 };
    return { ...r, left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height, toJSON: () => r } as DOMRect;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const pill = (epoch: string) => {
  let el = document.querySelector<HTMLElement>('[data-security]');
  if (!el) {
    el = document.createElement('span');
    el.dataset.security = 'verified';
    document.querySelector('.latch-room')!.append(el);
  }
  el.dataset.epoch = epoch;
};

it('draws the door, the spine, one rib under each row to its last seat and one stem to each seat', async () => {
  const { container } = render(<Room seatsKey="a" />);
  await waitFor(() => expect(container.querySelector('.cloche-grid-rule[data-drawn]')).not.toBeNull());
  expect(container.querySelector('.cloche-grid-door')).not.toBeNull();
  // The spine runs from the foot of the door (8 + 44) down to the last rib (200 + 160 + 16).
  expect(container.querySelector('.cloche-grid-spine')!.getAttribute('d')).toBe('M 28 52 V 376');
  expect([...container.querySelectorAll('.cloche-grid-rib')].map((rib) => rib.getAttribute('d')))
    .toEqual(['M 28 184 H 388', 'M 28 376 H 252']);
  expect(container.querySelectorAll('.cloche-grid-stem')).toHaveLength(5);
  // A stem stops 4px under the seat, where its line stands.
  expect(container.querySelector('.cloche-grid-stem')!.getAttribute('d')).toBe('M 116 184 V 172');
});

it('lets the ribs go while the seats move and draws them again once they settle', async () => {
  const { container, rerender } = render(<Room seatsKey="a" />);
  await waitFor(() => expect(container.querySelector('.cloche-grid-rule[data-drawn]')).not.toBeNull());
  rerender(<Room seatsKey="b" />);
  expect(container.querySelector('.cloche-grid-rule[data-drawn]')).toBeNull();
  await waitFor(() => expect(container.querySelector('.cloche-grid-rule[data-drawn]')).not.toBeNull());
});

it('pulses once when the key changes, never for the first key the room shows', async () => {
  const { container } = render(<Room seatsKey="a" />);
  await waitFor(() => expect(container.querySelector('.cloche-grid-rule[data-drawn]')).not.toBeNull());
  act(() => pill('3'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(container.querySelector('.cloche-grid-pulse')).toBeNull();
  act(() => pill('4'));
  await waitFor(() => expect(container.querySelector('.cloche-grid-pulse')).not.toBeNull());
  // Down the spine and along both ribs at once.
  expect(container.querySelectorAll('.cloche-grid-pulse > .cl-pulse')).toHaveLength(3);
});

it('draws a short line out of the door while someone knocks', async () => {
  const { container } = render(<Room seatsKey="a" />);
  await waitFor(() => expect(container.querySelector('.cloche-grid-rule')).not.toBeNull());
  expect(container.querySelector('.cloche-grid-knock')).toBeNull();
  const knock = document.createElement('div');
  knock.className = 'host-knock';
  act(() => { document.querySelector('.latch-room')!.append(knock); });
  await waitFor(() => expect(container.querySelector('.cloche-grid-knock')).not.toBeNull());
  act(() => knock.remove());
  await waitFor(() => expect(container.querySelector('.cloche-grid-knock')).toBeNull());
});
