import { expect, it } from 'vitest';
import { advance, corners, onLap, pointAt, toPath, track } from './landingJourney';

// A line along the top, round one 20px corner, and down: the shape of every turn the guide makes.
const TURN = [{ x: 0, y: 0, r: 0 }, { x: 100, y: 0, r: 20 }, { x: 100, y: 100, r: 0 }];

it('draws a rounded corner as a straight run, one cubic curve and a straight run, to a tenth', () => {
  expect(toPath(TURN)).toBe('M 0.0 0.0 L 80.0 0.0 C 91.0 0.0 100.0 9.0 100.0 20.0 L 100.0 100.0');
  expect(toPath([{ x: 5, y: 5, r: 0 }])).toBe('M 0 0');
});

it('lays the line flat with the right length, and finds points along it without the browser', () => {
  const line = corners(TURN);
  expect(line).not.toBeNull();
  const tr = track(line!);
  // Two 80px runs and a quarter circle of radius 20.
  expect(Math.abs(tr.total - (160 + Math.PI * 10))).toBeLessThan(0.3);
  expect(pointAt(tr, 40)).toEqual({ x: 40, y: 0 });
  expect(pointAt(tr, -5)).toEqual({ x: 0, y: 0 });
  expect(pointAt(tr, tr.total + 5)).toEqual({ x: 100, y: 100 });
  const near = pointAt(tr, tr.total - 30);
  expect(near.x).toBeCloseTo(100, 6);
  expect(near.y).toBeCloseTo(70, 6);
  // Halfway round the corner the point sits on the circle about (80, 20).
  const mid = pointAt(tr, 80 + (tr.total - 160) / 2);
  expect(Math.abs(Math.hypot(mid.x - 80, mid.y - 20) - 20)).toBeLessThan(0.2);
});

it('walks the head along the line at a pace the eye can follow', () => {
  const frame = 1 / 60;
  // A card edge 1000px long appears at once: the head moves 600px a second, not the whole gap.
  expect(advance(0, 1000, frame)).toBeCloseTo(600 / 60, 6);
  expect(advance(0, 32000, 0.05)).toBeCloseTo(30, 6);
  let drawn = 0;
  let t = 0;
  while (drawn < 1000 && t < 10) { drawn = advance(drawn, 1000, frame); t += frame; }
  expect(t).toBeGreaterThan(1.6);
  expect(t).toBeLessThan(5);
  // Scrolling back up draws the line back at the same pace, and it settles exactly on its target.
  expect(advance(1000, 0, frame)).toBeCloseTo(1000 - 600 / 60, 6);
  expect(advance(99.8, 100, frame)).toBe(100);
});

it('runs round a card faster than it runs along the timeline', () => {
  expect(advance(0, 5000, 1 / 60, 1800)).toBeCloseTo(1800 / 60, 6);
  expect(advance(0, 5000, 1 / 60)).toBeCloseTo(600 / 60, 6);
  // A card's outline box, 300 x 200 with a 29px corner, as build() makes it.
  const card = { x: 100, y: 100, w: 300, h: 200, rad: 29 };
  expect(onLap({ x: 250, y: 100 }, card)).toBe(true);            // along its top edge
  expect(onLap({ x: 400, y: 220 }, card)).toBe(true);            // down its right edge
  const cut = 29 * (1 - Math.SQRT1_2);                           // the middle of a rounded corner
  expect(onLap({ x: 400 - cut, y: 300 - cut }, card)).toBe(true);
  expect(onLap({ x: 250, y: 74 }, card)).toBe(false);            // the lane 26px above it
  expect(onLap({ x: 250, y: 200 }, card)).toBe(false);           // its middle
  expect(onLap({ x: 640, y: 150 }, card)).toBe(false);           // the thread, elsewhere
});
