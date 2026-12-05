import { motionAllowed } from '../motion';

/** The landing's guide line (Cloche Lines, the "Landing" board, 2026-12-03). One line leaves the
    hero's table, runs round every card in reading order and comes to rest at the footer's
    wordmark. While the page scrolls it draws itself up to the reading point, with a head and a
    chapter pill; each card's own move (rise, door, table, scatter, dolly, drift) runs off how far
    it sits from the middle of the view; and the "world falls away" stage changes its perspective
    against its depth. When motion is not allowed the whole line stands drawn and nothing moves.

    The engine owns the DOM it touches: React draws the page once, and this file only sets
    attributes, inline custom properties and the pill's words. Pieces are found by data attributes:
      [data-guide-start]  where the line leaves (the hero picture)
      [data-stop]         box | thread | end, in document order; a box may carry data-out
                          (hop | right | left | bottom), data-lane="near" and data-chapter
      [data-fx]           takes --e (-1 above, 0 in focus, 1 below), --a (|e|) and --d
      [data-hero]         takes --h, how far the hero has scrolled away
      [data-vt-stage]     takes --t, --fly, --persp, --ox and --oy; data-fly (px of flight over the
                          stage, 0 by default), data-pmin and data-pmax (the perspective as the stage
                          starts and ends, 700 and 6300 px) and data-pstatic (without motion, 1400)
      [data-guide-bend]   on the root: the radius the line's bends round at, in px (20 by default)
      [data-guide-svg|path|ghost|head|pill|num|name]  the line's own pieces */

export interface Point { x: number; y: number; r: number }
interface Box { x: number; y: number; w: number; h: number }
interface Rect extends Box { rad: number }
interface Fx { el: HTMLElement; cy: number }
interface ChapterMark { y: number; name: string }

const GUTTER_RADIUS = 20;
const INSET = 7;
const COLUMN = 1240;
const RESTING_NAME = 'Follow the line';

/** How fast the head travels the line on screen, in px of line a second. The line is about six
    times the page's height and loops round whole rows of cards, so the reading point can ask for
    thousands of px at once. The head eases toward it (EASE of the gap a second) but never faster
    than its pace: PACE along the timeline (the gutters and the thread, slow enough to read by),
    PACE_LAP while it runs round a card, so a row of cards does not keep the reader waiting. The
    pace eases between the two (PACE_EASE a second) rather than jumping. A head a fast scroll leaves out of view does not race to
    catch up on screen: once it is wholly out of sight (HIDDEN px past the edge, more than the
    halo's radius) it skips ahead and comes back in near the edge of the view (SKIP_TOP,
    SKIP_BOTTOM: fractions of the view's height). */
const PACE = 600;
const PACE_LAP = 1800;
const PACE_EASE = 8;
const EASE = 2.4;
const SKIP_TOP = 0.12;
const SKIP_BOTTOM = 0.9;
const HIDDEN = 24;

/** The drawn length after dt seconds, moving from drawn toward target at most at pace. */
export function advance(drawn: number, target: number, dt: number, pace = PACE): number {
  const far = Math.abs(target - drawn);
  if (far < 0.5) return target;
  const speed = Math.min(pace, far * EASE);
  return drawn + Math.sign(target - drawn) * Math.min(far, Math.max(speed * dt, 0.5));
}

/** Whether a point of the line is on a card's lap: within the card's outline box and no further
    from its nearest edge than a rounded corner cuts in (about 0.3 of its radius), plus slack. */
export function onLap(p: { x: number; y: number }, r: { x: number; y: number; w: number; h: number; rad: number }, slack = 2): boolean {
  if (p.x < r.x - slack || p.x > r.x + r.w + slack || p.y < r.y - slack || p.y > r.y + r.h + slack) return false;
  return Math.min(p.x - r.x, r.x + r.w - p.x, p.y - r.y, r.y + r.h - p.y) <= r.rad * 0.3 + slack;
}

/** Starts the guide on a landing root. Returns the stop function. */
export function startJourney(root: HTMLElement): () => void {
  const q = <T extends Element>(sel: string) => root.querySelector<T>(sel);
  const svg = q<SVGSVGElement>('[data-guide-svg]');
  const path = q<SVGPathElement>('[data-guide-path]');
  const ghost = q<SVGPathElement>('[data-guide-ghost]');
  const head = q<SVGGElement>('[data-guide-head]');
  const pill = q<HTMLElement>('[data-guide-pill]');
  const pillNum = q<HTMLElement>('[data-guide-num]');
  const pillName = q<HTMLElement>('[data-guide-name]');
  const hero = q<HTMLElement>('[data-hero]');
  const stage = q<HTMLElement>('[data-vt-stage]');
  // A number from a data attribute, or the default when it is missing or not a number.
  const num = (v: string | undefined, fallback: number) => (v?.trim() && Number.isFinite(Number(v)) ? Number(v) : fallback);
  const bend = num(root.dataset.guideBend, GUTTER_RADIUS);
  const flight = { fly: num(stage?.dataset.fly, 0), pmin: num(stage?.dataset.pmin, 700), pmax: num(stage?.dataset.pmax, 6300), pstatic: num(stage?.dataset.pstatic, 1400) };
  // Without SVG geometry (a test DOM, an old engine) the page simply stands.
  if (!svg || !path || !ghost || !head || !pill || typeof path.getTotalLength !== 'function') return () => {};

  let raf = 0;
  let dirty = true;
  let force = true;
  let live: boolean | null = null;
  let drawn = 0;
  let last = 0;
  let pace = PACE;
  let lapStep = 1;
  let lapFlags: Uint8Array = new Uint8Array(1);
  let total = 0;
  let width = 0;
  let key = '';
  let fx: Fx[] = [];
  let thread: Box | null = null;
  let chapters: ChapterMark[] = [];
  let lens: number[] = [];
  let reach: number[] = [];
  let laid: Track = { len: [0], xs: [0], ys: [0], total: 0 };
  let scroller: HTMLElement | null | undefined;
  let shown = { num: '', name: RESTING_NAME };

  const schedule = () => { if (!raf) raf = requestAnimationFrame(frame); };
  const invalidate = () => { dirty = true; schedule(); };
  const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

  /** Where an element sits inside the root, by layout offsets (transforms do not count). */
  function pos(el: HTMLElement): Box {
    let x = 0;
    let y = 0;
    let e: HTMLElement | null = el;
    while (e && e !== root) { x += e.offsetLeft; y += e.offsetTop; e = e.offsetParent as HTMLElement | null; }
    return { x, y, w: el.offsetWidth, h: el.offsetHeight };
  }

  /** The element that scrolls the page: the nearest scrolling ancestor, else the window. */
  function viewport(): { top: number; h: number } {
    if (scroller === undefined || (scroller && !scroller.isConnected)) {
      let el = root.parentElement;
      scroller = null;
      while (el && el !== document.body && el !== document.documentElement) {
        if (/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 4) { scroller = el; break; }
        el = el.parentElement;
      }
    }
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      return { top: r.top + scroller.clientTop, h: scroller.clientHeight };
    }
    return { top: 0, h: window.innerHeight };
  }

  /** How much of the line is drawn once the reading point reaches a page height. */
  function lengthAt(a: number): number {
    const n = reach.length;
    if (!n || a < reach[0]) return 0;
    if (a >= reach[n - 1]) return total;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (reach[mid] <= a) lo = mid; else hi = mid; }
    const span = reach[hi] - reach[lo];
    const f = span > 0 ? (a - reach[lo]) / span : 0;
    return lens[lo] + (lens[hi] - lens[lo]) * f;
  }

  function showChapter(anchor: number) {
    let idx = -1;
    for (let i = 0; i < chapters.length; i++) if (anchor >= chapters[i].y) idx = i;
    const pad = (n: number) => (n < 10 ? '0' : '') + n;
    const next = idx < 0
      ? { num: '', name: RESTING_NAME }
      : { num: pad(idx + 1) + ' / ' + pad(chapters.length), name: chapters[idx].name };
    if (next.num === shown.num && next.name === shown.name) return;
    shown = next;
    if (pillNum) { pillNum.textContent = next.num; pillNum.hidden = next.num === ''; }
    if (pillName) pillName.textContent = next.name;
  }

  function applyFx(isLive: boolean, vpTop: number, vh: number) {
    for (const f of fx) {
      let e = 0;
      let a = 0;
      let d = 0;
      if (isLive) {
        d = clamp((f.cy - (vpTop + vh * 0.5)) / vh, -1.6, 1.6);
        const x = clamp((Math.abs(d) - 0.08) / 0.75, 0, 1);
        a = x * x * (3 - 2 * x);
        e = d < 0 ? -a : a;
      }
      f.el.style.setProperty('--e', e.toFixed(4));
      f.el.style.setProperty('--a', a.toFixed(4));
      f.el.style.setProperty('--d', d.toFixed(4));
    }
    if (hero) hero.style.setProperty('--h', isLive ? clamp(vpTop / vh, 0, 1.5).toFixed(4) : '0');
    if (stage && thread) {
      let t = 0.3;
      let persp = flight.pstatic;
      let ox = 50;
      let oy = 50;
      if (isLive) {
        t = clamp((vpTop - thread.y) / Math.max(1, thread.h - vh), 0, 1);
        persp = flight.pmin * Math.pow(flight.pmax / flight.pmin, t);
        ox = 30 + 40 * t;
        oy = 64 - 28 * t;
      }
      stage.style.setProperty('--t', t.toFixed(4));
      stage.style.setProperty('--fly', (t * flight.fly).toFixed(1));
      stage.style.setProperty('--persp', persp.toFixed(0) + 'px');
      stage.style.setProperty('--ox', ox.toFixed(1) + '%');
      stage.style.setProperty('--oy', oy.toFixed(1) + '%');
    }
  }

  /** Lays the line out from where every piece sits now. */
  function build() {
    const W = root.offsetWidth;
    const H = root.offsetHeight;
    width = W;
    svg!.setAttribute('width', String(W));
    svg!.setAttribute('height', String(H));
    svg!.setAttribute('viewBox', `0 0 ${W} ${H}`);

    fx = Array.from(root.querySelectorAll<HTMLElement>('[data-fx]'), el => { const p = pos(el); return { el, cy: p.y + p.h / 2 }; });
    const threadEl = q<HTMLElement>('[data-stop="thread"]');
    thread = threadEl ? pos(threadEl) : null;

    const cw = Math.min(W, COLUMN);
    const cl = (W - cw) / 2;
    const cr = cl + cw;
    const gL = Math.max(10, cl + 12);
    const gR = Math.min(W - 10, cr - 12);
    const pts: Point[] = [];
    const P = (x: number, y: number, r = 0) => { pts.push({ x, y, r }); };
    const rectOf = (el: HTMLElement): Rect => {
      const p = pos(el);
      const rad = (parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0) + INSET;
      return { x: p.x - INSET, y: p.y - INSET, w: p.w + 2 * INSET, h: p.h + 2 * INSET, rad };
    };

    const startEl = q<HTMLElement>('[data-guide-start]');
    if (!startEl) return;
    // The line leaves where the hero picture's table runs off its right edge (548, 360 of 560 x 440).
    const sp = pos(startEl);
    const artW = Math.min(sp.w, 620);
    let cur = { x: sp.x + sp.w - artW + (artW * 548) / 560, y: sp.y + (artW * 360) / 560 };
    let out = 'right';
    let prevBottom = cur.y;
    P(cur.x, cur.y);

    const stops = Array.from(root.querySelectorAll<HTMLElement>('[data-stop]'));
    const marks: ChapterMark[] = [];
    const laps: Rect[] = [];
    const toGutter = (side: string) => { const g = side === 'left' ? gL : gR; P(g, cur.y, bend); return g; };

    for (let i = 0; i < stops.length; i++) {
      const el = stops[i];
      const kind = el.dataset.stop;
      if (kind === 'box') {
        const R = rectOf(el);
        laps.push(R);
        const cy = R.y + R.h / 2;
        if (el.dataset.chapter) marks.push({ y: R.y - 40, name: el.dataset.chapter });
        let sE: number;
        let S: { x: number; y: number };
        if (out === 'hop') {
          sE = 3;
          S = { x: R.x, y: cur.y };
        } else {
          let lane = R.y - 26;
          const sec = el.closest('section');
          if (el.dataset.lane !== 'near' && sec) lane = Math.min(lane, pos(sec as HTMLElement).y + 56);
          if (lane < prevBottom + 4) lane = (prevBottom + R.y) / 2;
          const ix = R.x + R.rad + 26;
          if (out === 'bottom') P(cur.x, lane, bend);
          else { const g = toGutter(out); P(g, lane, bend); }
          P(ix, lane, bend);
          sE = 0;
          S = { x: ix, y: R.y };
        }
        const C = [
          { x: R.x + R.w, y: R.y },
          { x: R.x + R.w, y: R.y + R.h },
          { x: R.x, y: R.y + R.h },
          { x: R.x, y: R.y },
        ];
        P(S.x, S.y, bend);
        for (let k = 0; k < 4; k++) { const c = C[(sE + k) % 4]; P(c.x, c.y, R.rad); }

        let o = el.dataset.out || 'right';
        if (o === 'hop') {
          let ok = false;
          const next = stops[i + 1];
          if (next && next.dataset.stop === 'box') {
            const N = rectOf(next);
            ok = Math.abs((N.y + N.h / 2) - cy) < 6 && N.x > R.x + R.w - 1;
          }
          if (!ok) o = (R.x + R.w / 2 > W / 2 + 40) ? 'right' : 'left';
        }
        let sX: number;
        let X: { x: number; y: number };
        if (o === 'hop' || o === 'right') { sX = 1; X = { x: R.x + R.w, y: cy + (sE === 1 ? 24 : 0) }; }
        else if (o === 'left') { sX = 3; X = { x: R.x, y: cy + (sE === 3 ? 24 : 0) }; }
        else { sX = 2; X = { x: R.x + R.w / 2, y: R.y + R.h }; }
        const turns = (sX - sE + 4) % 4;
        for (let m = 0; m < turns; m++) { const c = C[(sE + m) % 4]; P(c.x, c.y, R.rad); }
        P(X.x, X.y, bend);
        cur = X;
        out = o;
        prevBottom = R.y + R.h;
      } else if (kind === 'thread') {
        const p = pos(el);
        if (el.dataset.chapter) marks.push({ y: p.y, name: el.dataset.chapter });
        const tx = W / 2;
        const t0 = p.y + 30;
        const t1 = p.y + p.h - 40;
        if (out === 'bottom') P(cur.x, t0, bend);
        else { const g = toGutter(out); P(g, t0, bend); }
        P(tx, t0, bend);
        P(tx, t1, bend);
        cur = { x: tx, y: t1 };
        out = 'bottom';
        prevBottom = p.y + p.h;
      } else if (kind === 'end') {
        const p = pos(el);
        const ty = p.y + p.h / 2;
        if (out === 'bottom') P(cur.x, ty, bend);
        else { const g = toGutter(out); P(g, ty, bend); }
        P(p.x - 10, ty);
      }
    }

    const d = toPath(pts);
    path!.setAttribute('d', d);
    ghost!.setAttribute('d', d);
    // One walk of the path for the length the browser draws; every point comes from the track.
    total = path!.getTotalLength();
    const line = corners(pts);
    const tr = line ? track(line) : { len: [0], xs: [0], ys: [0], total: 0 };
    const scale = tr.total > 0 ? total / tr.total : 1;
    laid = { ...tr, len: tr.len.map(v => v * scale), total };
    path!.style.strokeDasharray = `${total.toFixed(1)} ${(total + 40).toFixed(1)}`;
    // For each length along the line, the lowest point it has reached so far: scrolling down never
    // un-draws a stretch that doubles back up the page.
    const step = Math.max(6, total / 3000);
    const ls: number[] = [];
    const cm: number[] = [];
    const flags: number[] = [];
    let lowest = -Infinity;
    for (let s = 0; s < total; s += step) {
      const pt = pointAt(laid, s);
      if (pt.y > lowest) lowest = pt.y;
      ls.push(s);
      cm.push(lowest);
      flags.push(laps.some(r => onLap(pt, r)) ? 1 : 0);
    }
    lapStep = step;
    lapFlags = Uint8Array.from(flags.length ? flags : [0]);
    const last = pointAt(laid, total);
    ls.push(total);
    cm.push(Math.max(lowest, last.y));
    lens = ls;
    reach = cm;
    chapters = marks;
    drawn = Math.min(drawn, total);
  }

  function frame(now: number = performance.now()) {
    raf = 0;
    if (!root.isConnected) return;
    const vp = viewport();
    const rr = root.getBoundingClientRect();
    const oh = root.offsetHeight || 1;
    const isLive = motionAllowed() && vp.h > 240 && vp.h < 1500;

    if (isLive !== live) {
      live = isLive;
      root.classList.toggle('is-live', isLive);
      dirty = true;
      force = true;
      scroller = undefined;
    }
    const wantVh = isLive ? Math.round(vp.h) + 'px' : '';
    if (root.style.getPropertyValue('--vh').trim() !== wantVh) {
      if (isLive) { root.style.setProperty('--vh', wantVh); root.style.setProperty('--vlen', '2.6'); }
      else { root.style.removeProperty('--vh'); root.style.removeProperty('--vlen'); }
      dirty = true;
    }
    if (dirty) {
      dirty = false;
      build();
      force = true;
    }
    if (!total) return;

    const vh = vp.h;
    const vpTop = vp.top - rr.top;
    let target = total;
    let anchor = 0;
    if (isLive) {
      // The reading point sits at 60% of the view, and slides to the bottom over the last screen
      // so the line can reach the footer.
      const maxS = Math.max(1, oh - vh);
      const tail = clamp((vpTop - (maxS - vh * 0.6)) / (vh * 0.6), 0, 1);
      anchor = vpTop + vh * (0.6 + 0.45 * tail);
      target = lengthAt(anchor);
    }
    const prev = drawn;
    const dt = last ? clamp((now - last) / 1000, 0, 0.05) : 1 / 60;
    last = now;
    if (isLive) {
      // Left above the view by a fast scroll down, the head skips to where the line first reaches
      // the top of the view; left below it by a scroll up, to where it first reaches the bottom.
      // Either way the jump happens out of sight, and on screen it only ever walks.
      const was = pointAt(laid, clamp(drawn, 0, total)).y;
      if (target > drawn && was < vpTop - HIDDEN) drawn = Math.min(target, Math.max(drawn, lengthAt(vpTop + vh * SKIP_TOP)));
      else if (target < drawn && was > vpTop + vh + HIDDEN) drawn = Math.max(target, Math.min(drawn, lengthAt(vpTop + vh * SKIP_BOTTOM)));
      const want = lapFlags[clamp(Math.round(drawn / lapStep), 0, lapFlags.length - 1)] ? PACE_LAP : PACE;
      pace += (want - pace) * Math.min(1, dt * PACE_EASE);
      drawn = advance(drawn, target, dt, pace);
    } else drawn = target;

    if (Math.abs(drawn - prev) > 0.01 || force) {
      path!.style.strokeDashoffset = (total - drawn).toFixed(1);
      if (isLive) {
        const at = pointAt(laid, clamp(drawn, 0, total));
        head!.setAttribute('transform', `translate(${at.x.toFixed(1)} ${at.y.toFixed(1)})`);
        const flip = at.x > width - 280;
        pill!.style.transform = `translate(${at.x.toFixed(1)}px, ${at.y.toFixed(1)}px) translate(${flip ? 'calc(-100% - 22px)' : '22px'}, -50%)`;
      }
    }

    const nextKey = isLive ? Math.round(vpTop) + ':' + Math.round(vh) : 'static';
    if (nextKey !== key || force) {
      key = nextKey;
      applyFx(isLive, vpTop, vh);
      if (isLive) showChapter(anchor);
    }
    force = false;
    // Keep easing until the line catches up with the reading point.
    if (drawn !== target) schedule();
  }

  const onScroll = () => schedule();
  const onResize = () => invalidate();
  window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('resize', onResize);
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  observer?.observe(root);
  const reduce = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  reduce?.addEventListener('change', onResize);
  // Still motion (data-motion on <html>) can change while the page is open.
  const still = new MutationObserver(onResize);
  still.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
  void document.fonts?.ready.then(() => invalidate());
  schedule();

  return () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    window.removeEventListener('scroll', onScroll, { capture: true });
    window.removeEventListener('resize', onResize);
    observer?.disconnect();
    reduce?.removeEventListener('change', onResize);
    still.disconnect();
    root.classList.remove('is-live');
    root.style.removeProperty('--vh');
    root.style.removeProperty('--vlen');
  };
}

/** A path through the points, each corner rounded by its own radius where the legs allow. */
/** The guide line as drawn: a start point, then straight runs and the cubic curves that round its
    corners. Every number is rounded to a tenth, as in the path text, so the geometry is exactly
    what the browser draws. */
export interface Line {
  start: { x: number; y: number };
  segs: Array<{ x: number; y: number; c?: [number, number, number, number] }>;
}

export function corners(raw: Point[]): Line | null {
  const pts: Point[] = [];
  for (const p of raw) {
    const l = pts[pts.length - 1];
    if (!l || Math.hypot(p.x - l.x, p.y - l.y) > 0.5) pts.push({ ...p });
    else l.r = Math.max(l.r, p.r);
  }
  const n = pts.length;
  if (n < 2) return null;
  const t = (v: number) => Number(v.toFixed(1));
  const line: Line = { start: { x: t(pts[0].x), y: t(pts[0].y) }, segs: [] };
  const L = (x: number, y: number) => { line.segs.push({ x: t(x), y: t(y) }); };
  for (let i = 1; i < n - 1; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const c = pts[i + 1];
    const d1 = Math.hypot(b.x - a.x, b.y - a.y);
    const d2 = Math.hypot(c.x - b.x, c.y - b.y);
    const u1 = { x: (b.x - a.x) / d1, y: (b.y - a.y) / d1 };
    const u2 = { x: (c.x - b.x) / d2, y: (c.y - b.y) / d2 };
    const cross = u1.x * u2.y - u1.y * u2.x;
    const dot = u1.x * u2.x + u1.y * u2.y;
    if (!b.r || Math.abs(cross) < 1e-4 || dot < -0.999) { L(b.x, b.y); continue; }
    const ra = i - 1 === 0 ? 0 : a.r;
    const rc = i + 1 === n - 1 ? 0 : c.r;
    const rr = Math.min(b.r, (d1 * b.r) / (b.r + ra), (d2 * b.r) / (b.r + rc));
    const ang = Math.acos(clampUnit(dot));
    const h = (rr / Math.tan(ang / 2)) * (4 / 3) * Math.tan(ang / 4);
    const p1 = { x: b.x - u1.x * rr, y: b.y - u1.y * rr };
    const p2 = { x: b.x + u2.x * rr, y: b.y + u2.y * rr };
    L(p1.x, p1.y);
    line.segs.push({ x: t(p2.x), y: t(p2.y), c: [t(p1.x + u1.x * h), t(p1.y + u1.y * h), t(p2.x - u2.x * h), t(p2.y - u2.y * h)] });
  }
  L(pts[n - 1].x, pts[n - 1].y);
  return line;
}

export function toPath(raw: Point[]): string {
  const line = corners(raw);
  if (!line) return 'M 0 0';
  const f = (v: number) => v.toFixed(1);
  let d = `M ${f(line.start.x)} ${f(line.start.y)}`;
  for (const g of line.segs) {
    d += g.c ? ` C ${f(g.c[0])} ${f(g.c[1])} ${f(g.c[2])} ${f(g.c[3])} ${f(g.x)} ${f(g.y)}` : ` L ${f(g.x)} ${f(g.y)}`;
  }
  return d;
}

/** The line laid flat once: its corners' curves cut into short straight pieces, with the length
    reached at every point. pointAt reads it instead of the SVG path's own point lookup, which walks
    the whole path on every call and took seconds on a page this long. */
export interface Track { len: number[]; xs: number[]; ys: number[]; total: number }

const CURVE_PIECES = 12;

export function track(line: Line): Track {
  const len = [0];
  const xs = [line.start.x];
  const ys = [line.start.y];
  let x = line.start.x;
  let y = line.start.y;
  let run = 0;
  const to = (nx: number, ny: number) => {
    run += Math.hypot(nx - x, ny - y);
    x = nx;
    y = ny;
    len.push(run);
    xs.push(x);
    ys.push(y);
  };
  for (const g of line.segs) {
    if (!g.c) { to(g.x, g.y); continue; }
    const x0 = x;
    const y0 = y;
    const [x1, y1, x2, y2] = g.c;
    for (let k = 1; k <= CURVE_PIECES; k++) {
      const u = k / CURVE_PIECES;
      const v = 1 - u;
      to(v * v * v * x0 + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u * g.x,
        v * v * v * y0 + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * g.y);
    }
  }
  return { len, xs, ys, total: run };
}

export function pointAt(tr: Track, s: number): { x: number; y: number } {
  const { len, xs, ys } = tr;
  const n = len.length;
  if (s <= 0 || n < 2) return { x: xs[0], y: ys[0] };
  if (s >= len[n - 1]) return { x: xs[n - 1], y: ys[n - 1] };
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (len[mid] <= s) lo = mid; else hi = mid; }
  const span = len[hi] - len[lo];
  const f = span > 0 ? (s - len[lo]) / span : 0;
  return { x: xs[lo] + (xs[hi] - xs[lo]) * f, y: ys[lo] + (ys[hi] - ys[lo]) * f };
}

function clampUnit(v: number): number {
  return Math.max(-1, Math.min(1, v));
}
