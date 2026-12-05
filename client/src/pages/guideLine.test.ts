import { describe, expect, it } from 'vitest';
import { drawTime, ease, route, startGuideLine } from './guideLine';
import type { GuideStop } from './guideLine';

const seat: GuideStop = { x: 40, y: 100, w: 380, h: 500, radius: 18, in: 'top', out: 'right', end: false };
const name: GuideStop = { x: 500, y: 300, w: 400, h: 52, radius: 12, in: 'left', out: 'left', end: false };
const knock: GuideStop = { x: 500, y: 500, w: 200, h: 56, radius: 28, in: 'left', out: 'right', end: true };

describe('route', () => {
  const start = { x: 15, y: 60, out: 'bottom' as const };
  const { pts, marks } = route(start, [seat, name, knock]);

  it('leaves the start and arrives at each stop 9px out from the middle of its side', () => {
    expect(pts[0]).toMatchObject({ x: 15, y: 60 });
    expect(marks.map((i) => [pts[i].x, pts[i].y])).toEqual([[230, 91], [491, 326], [491, 528]]);
  });

  it('runs only across and down: every leg is straight along one axis', () => {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      expect(a.x === b.x || a.y === b.y).toBe(true);
    }
  });

  it('closes its lap round the end and stops there, whatever follows', () => {
    const last = pts[pts.length - 1];
    expect([last.x, last.y]).toEqual([491, 528]);
    const after = route(start, [seat, name, knock, { ...name, y: 700 }]);
    expect(after.pts).toEqual(pts);
  });

  it('steps along the side before leaving by the side it came in, so the runs stand apart', () => {
    const leave = pts[marks[1] + 5];
    expect([leave.x, leave.y]).toEqual([491, 326 - 28]);
  });
});

it('laps a disc round once and leaves by the side it names', () => {
  const disc: GuideStop = { x: 100, y: 100, w: 200, h: 200, radius: 100, in: 'top', out: 'right', end: false, circle: true };
  const { pts, marks } = route({ x: 15, y: 40, out: 'bottom' }, [disc, knock]);
  const arrive = pts[marks[0]];
  expect([arrive.x, arrive.y]).toEqual([200, 91]);
  // Every point of the lap sits on the disc's ring, 109px from its middle.
  const lap = pts.slice(marks[0] + 1, marks[1] - 3);
  for (const p of lap) expect(Math.hypot(p.x - 200, p.y - 200)).toBeCloseTo(109, 0);
  // Once round and a quarter more, it leaves from the right of the ring.
  const leave = lap[lap.length - 1];
  expect(leave.x).toBeCloseTo(309, 0);
  expect(leave.y).toBeCloseTo(200, 0);
});

it('draws at 1.2px a millisecond, between 1.5 and 3.2 seconds, eased at both ends', () => {
  expect([drawTime(100), drawTime(2400), drawTime(10000)]).toEqual([1500, 2000, 3200]);
  expect([ease(0), ease(0.5), ease(1)]).toEqual([0, 0.5, 1]);
  expect(ease(0.25)).toBeLessThan(0.25);
  expect(ease(0.75)).toBeGreaterThan(0.75);
});

it('does nothing to a screen without the line, and leaves no move behind', () => {
  const root = document.createElement('section');
  root.innerHTML = '<input data-stop="box">';
  document.body.append(root);
  const stop = startGuideLine(root);
  stop();
  expect(root.querySelector('input')!.style.getPropertyValue('--e')).toBe('');
  root.remove();
});
