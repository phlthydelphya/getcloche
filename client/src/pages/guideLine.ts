import { motionAllowed } from '../motion';
import { corners, pointAt, toPath, track } from './landingJourney';
import type { Point, Track } from './landingJourney';

/** The guide line of a single screen (Cloche Lines, the "Getting ready" board, 2026-12-03). One
    line leaves the wordmark and runs round each stop in turn, ending at the screen's one action.
    It draws itself once when the screen opens, a head with a halo at its tip; each stop settles
    (its --e goes from 1 to 0) as the line reaches it. When motion is not allowed the line stands
    drawn, without its head, and nothing moves. The landing's scroll-driven line is
    landingJourney.ts; this one shares its path geometry.

    The engine owns the DOM it touches: React draws the screen, and this file only sets
    attributes and inline custom properties. Pieces are found by data attributes:
      [data-guide-start]  where the line leaves: the bottom of the element, at data-sx (a fraction
                          of its width, 0.5 by default), heading data-out (bottom by default)
      [data-stop]         box | end, in document order; data-in and data-out name the sides the
                          line comes in and goes out by (left and right by default), and
                          data-shape="circle" laps a disc round instead of a box. The line stops
                          at the first end.
      [data-guide-svg|path|head]  the line's own pieces; a hidden svg (display: none) means no line,
                          and every stop rests settled */

type Side = 'top' | 'right' | 'bottom' | 'left';

export interface GuideStart { x: number; y: number; out: Side }
export interface GuideStop { x: number; y: number; w: number; h: number; radius: number; in: Side; out: Side; end: boolean; circle?: boolean }

const SIDES: Side[] = ['top', 'right', 'bottom', 'left'];
/** Outward normals of each side, and the way round the box (clockwise) along it. */
const NORMAL = [{ x: 0, y: -1 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }];
const ALONG = [{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }, { x: 0, y: -1 }];
/** The board's numbers: the lap runs INSET px outside each stop; bends between stops round at
    BEND px, the arrival at ARRIVE px; a lap that leaves by the side it came in steps STEP px along
    it first, so the two runs stand apart. A leg leaves and arrives 14 to 48 px out. */
const INSET = 9;
const BEND = 24;
const ARRIVE = 18;
const STEP = 28;
const REACH = 40;

const side = (v: string | undefined, fallback: Side): Side => (SIDES.includes(v as Side) ? (v as Side) : fallback);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** The line's corner points, and the index of the point where it arrives at each stop. */
export function route(start: GuideStart, stops: GuideStop[]): { pts: Point[]; marks: number[] } {
  const pts: Point[] = [];
  const marks: number[] = [];
  const P = (x: number, y: number, r = 0) => { pts.push({ x, y, r }); };
  let X = { x: start.x, y: start.y };
  let nX = NORMAL[SIDES.indexOf(start.out)];
  P(X.x, X.y);
  for (const s of stops) {
    const R = { x: s.x - INSET, y: s.y - INSET, w: s.w + 2 * INSET, h: s.h + 2 * INSET };
    const cx = R.x + R.w / 2;
    const cy = R.y + R.h / 2;
    const rad = Math.min(s.radius + INSET, R.w / 2, R.h / 2);
    const mid = [{ x: cx, y: R.y }, { x: R.x + R.w, y: cy }, { x: cx, y: R.y + R.h }, { x: R.x, y: cy }];
    const corner = [{ x: R.x + R.w, y: R.y }, { x: R.x + R.w, y: R.y + R.h }, { x: R.x, y: R.y + R.h }, { x: R.x, y: R.y }];
    const sIn = SIDES.indexOf(s.in);
    const S = mid[sIn];
    const nS = NORMAL[sIn];
    const gapS = Math.abs((S.x - X.x) * nS.x + (S.y - X.y) * nS.y);
    const gapX = Math.abs((S.x - X.x) * nX.x + (S.y - X.y) * nX.y);
    const dX = clamp(gapX / 2, 14, 48);
    const dS = clamp(gapS / 2, 14, 48);
    const A = { x: X.x + nX.x * dX, y: X.y + nX.y * dX };
    const B = { x: S.x + nS.x * dS, y: S.y + nS.y * dS };
    const C = nX.x !== 0 ? { x: B.x, y: A.y } : { x: A.x, y: B.y };
    P(A.x, A.y, BEND); P(C.x, C.y, BEND); P(B.x, B.y, BEND); P(S.x, S.y, ARRIVE);
    marks.push(pts.length - 1);
    if (s.circle) {
      // Round the disc from where the line came in, once whole and on to the side it leaves by.
      const sOut = s.end ? sIn : SIDES.indexOf(s.out);
      const r = R.w / 2;
      const a0 = sIn * 90 - 90;
      const sweep = s.end ? 360 : 360 + ((sOut - sIn + 4) % 4) * 90;
      const steps = Math.ceil(sweep / 3);
      for (let k = 1; k <= steps; k++) {
        const a = ((a0 + (sweep * k) / steps) * Math.PI) / 180;
        P(cx + r * Math.cos(a), cy + r * Math.sin(a));
      }
      const last = pts[pts.length - 1];
      last.r = s.end ? 0 : BEND;
      if (s.end) break;
      X = { x: last.x, y: last.y };
      nX = NORMAL[sOut];
      continue;
    }
    for (let k = 0; k < 4; k++) { const c = corner[(sIn + k) % 4]; P(c.x, c.y, rad); }
    if (s.end) { P(S.x, S.y); break; }
    const sOut = SIDES.indexOf(s.out);
    let out = mid[sOut];
    if (sOut === sIn) out = { x: out.x + ALONG[sIn].x * STEP, y: out.y + ALONG[sIn].y * STEP };
    else for (let m = 0; m < (sOut - sIn + 4) % 4; m++) { const c = corner[(sIn + m) % 4]; P(c.x, c.y, rad); }
    P(out.x, out.y, BEND);
    X = out;
    nX = NORMAL[sOut];
  }
  return { pts, marks };
}

/** How long the line takes to draw: 1.2 px a millisecond, between 1.5 and 3.2 seconds. */
export function drawTime(length: number): number {
  return clamp(length / 1.2, 1500, 3200);
}

/** Ease in and out (cubic) over p in 0..1. */
export function ease(p: number): number {
  return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
}

const WAIT = 300;

export function startGuideLine(root: HTMLElement): () => void {
  const svg = root.querySelector<SVGSVGElement>('[data-guide-svg]');
  const path = root.querySelector<SVGPathElement>('[data-guide-path]');
  const head = root.querySelector<SVGGElement>('[data-guide-head]');
  if (!svg || !path || !head) return () => {};

  let tr: Track | null = null;
  let stops: Array<{ el: HTMLElement; at: number; on?: boolean }> = [];
  let t0 = 0;
  let done = false;
  let dirty = true;
  let raf = 0;
  let alive = true;

  /** A box in the root's own coordinates, by offsets, so a stop's settling move (a transform)
      does not move the line. */
  const box = (el: HTMLElement) => {
    let x = 0;
    let y = 0;
    let e: HTMLElement | null = el;
    while (e && e !== root) { x += e.offsetLeft; y += e.offsetTop; e = e.offsetParent as HTMLElement | null; }
    return { x, y, w: el.offsetWidth, h: el.offsetHeight };
  };

  /** --e 1 before the line arrives, 0 once it has. The first hide skips the transition, so a stop
      does not visibly leave before the line sets off. */
  const settle = (s: { el: HTMLElement; on?: boolean }, on: boolean) => {
    if (s.on === on) return;
    if (s.on === undefined && !on) {
      s.el.style.transition = 'none';
      s.el.style.setProperty('--e', '1');
      void s.el.offsetWidth;
      s.el.style.transition = '';
    } else {
      s.el.style.setProperty('--e', on ? '0' : '1');
    }
    s.on = on;
  };

  const build = () => {
    dirty = false;
    const startEl = root.querySelector<HTMLElement>('[data-guide-start]');
    const els = [...root.querySelectorAll<HTMLElement>('[data-stop]')].filter((el) => el.offsetWidth && el.offsetHeight);
    const end = els.findIndex((el) => el.dataset.stop === 'end');
    const used = end < 0 ? els : els.slice(0, end + 1);
    if (!startEl || !used.length || getComputedStyle(svg).display === 'none') {
      tr = null;
      for (const s of stops) settle(s, true);
      path.setAttribute('d', 'M 0 0');
      return;
    }
    const W = root.offsetWidth;
    const H = root.offsetHeight;
    svg.setAttribute('width', String(W));
    svg.setAttribute('height', String(H));
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const sp = box(startEl);
    const start: GuideStart = { x: sp.x + sp.w * Number(startEl.dataset.sx ?? 0.5), y: sp.y + sp.h, out: side(startEl.dataset.out, 'bottom') };
    const shapes = used.map((el): GuideStop => ({
      ...box(el),
      radius: parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,
      in: side(el.dataset.in, 'left'),
      out: side(el.dataset.out, 'right'),
      end: el.dataset.stop === 'end',
      circle: el.dataset.shape === 'circle',
    }));
    const { pts, marks } = route(start, shapes);
    const line = corners(pts);
    if (!line) { tr = null; return; }
    tr = track(line);
    path.setAttribute('d', toPath(pts));
    const old = stops;
    for (const s of old) if (!used.includes(s.el)) settle(s, true);
    stops = marks.map((idx, i) => ({
      el: used[i],
      at: track(corners(pts.slice(0, idx + 1)) ?? line).total,
      on: old.find((s) => s.el === used[i])?.on,
    }));
  };

  const tick = (now: number) => {
    raf = 0;
    if (dirty) build();
    if (!tr) { head.style.opacity = '0'; return; }
    const still = !motionAllowed();
    if (!t0) t0 = now;
    const p = still || done ? 1 : clamp((now - t0 - WAIT) / drawTime(tr.total), 0, 1);
    if (p >= 1) done = true;
    const total = tr.total;
    const drawn = total * ease(p);
    path.style.strokeDasharray = `${total.toFixed(1)} ${(total + REACH).toFixed(1)}`;
    path.style.strokeDashoffset = (total - drawn).toFixed(1);
    const q = pointAt(tr, drawn);
    head.setAttribute('transform', `translate(${q.x.toFixed(1)} ${q.y.toFixed(1)})`);
    head.style.opacity = still ? '0' : '1';
    for (const s of stops) settle(s, still || drawn >= s.at - REACH);
    if (!done) raf = requestAnimationFrame(tick);
  };

  const kick = () => { if (alive && !raf) raf = requestAnimationFrame(tick); };
  const rebuild = () => { dirty = true; kick(); };

  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(rebuild) : null;
  resize?.observe(root);
  root.querySelectorAll('[data-stop]').forEach((el) => resize?.observe(el));
  const still = new MutationObserver(kick);
  still.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
  const reduce = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  reduce?.addEventListener('change', kick);
  window.addEventListener('resize', rebuild);
  void document.fonts?.ready.then(rebuild);
  kick();

  return () => {
    alive = false;
    if (raf) cancelAnimationFrame(raf);
    resize?.disconnect();
    still.disconnect();
    reduce?.removeEventListener('change', kick);
    window.removeEventListener('resize', rebuild);
    for (const s of stops) s.el.style.removeProperty('--e');
    path.setAttribute('d', 'M 0 0');
  };
}
