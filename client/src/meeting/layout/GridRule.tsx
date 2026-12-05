import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useRoomKey } from './roomKey';

/** How long the seats must stay put before the ribs draw again. */
const SETTLE_MS = 300;
/** A rib runs this far under its row: the middle of the 32px row gutter (--cl-gutter-row). */
const RIB_DROP = 16;
/** Seat lines stand 4px out from the picture (--cl-gutter-seat), so a stem stops there. */
const SEAT_LINE_OUT = 4;
/** How long the key-change pulse runs (--cl-dur-pulse) before it is taken away. */
const PULSE_MS = 1600;

type Seat = { cx: number; bottom: number; row: number; col: number };
type Rib = { y: number; end: number; row: number };
type Geometry = {
  spine: number;
  door: { top: number; width: number; height: number };
  ribs: Rib[];
  seats: Seat[];
};

/** Where the seats are now, measured from the page: the gallery's own grid or Dynamic's packed rows,
    whichever is showing. Seats in one row share a top edge. */
function measure(region: HTMLElement): Geometry | null {
  const grid = region.querySelector<HTMLElement>('[data-testid="gallery-grid"]');
  if (!grid) return null;
  const box = region.getBoundingClientRect();
  const side = Number.parseFloat(getComputedStyle(grid).paddingLeft) || 0;
  const placed = [...grid.querySelectorAll<HTMLElement>('.cloche-gallery-cell > .cloche-video-tile')]
    .map((tile) => tile.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.height > 0)
    .map((r) => ({ x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height }))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (!placed.length) return null;

  const seats: Seat[] = [];
  const ribs: Rib[] = [];
  let rowTop = Number.NaN;
  for (const r of placed) {
    if (!(Math.abs(r.y - rowTop) < 2)) {
      rowTop = r.y;
      ribs.push({ y: 0, end: 0, row: ribs.length });
    }
    const rib = ribs[ribs.length - 1]!;
    const cx = r.x + r.w / 2;
    rib.y = Math.max(rib.y, r.y + r.h + RIB_DROP);
    rib.end = Math.max(rib.end, cx);
    seats.push({ cx, bottom: r.y + r.h, row: rib.row, col: seats.filter((s) => s.row === rib.row).length });
  }
  // The board's door: 24 x 44 on the 56px door side, 16 x 24 on a phone's 28px one.
  const wide = side >= 48;
  return {
    spine: side / 2,
    door: wide ? { top: 8, width: 24, height: 44 } : { top: 6, width: 16, height: 24 },
    ribs,
    seats,
  };
}

const doorPath = (spine: number, { top, width, height }: Geometry['door']) => {
  const r = width / 2;
  return `M ${spine - r} ${top + height} V ${top + r} A ${r} ${r} 0 0 1 ${spine + r} ${top + r} V ${top + height}`;
};

/** The grid rule (owner-approved, 2026-12-04; cloche-ds guidelines/grid.html): in a call the line
    lives in the gutters. A spine comes down the door side from the door mark, one rib runs in the
    gutter under each row as far as its last seat, and a short stem rises to each seat. Ribs let go
    while seats move and draw again once they settle. A key change sends one pulse down the spine
    and along every rib at once; someone at the door draws a short line out of it. Still motion and
    reduced motion show the lines drawn and skip the movement (room-lines.css). */
export function GridRule({ region, seatsKey }: { region: RefObject<HTMLElement | null>; seatsKey: string }) {
  const { epoch, knocking } = useRoomKey();
  const [drawing, setDrawing] = useState<{ key: string; geometry: Geometry | null; drawn: boolean }>({
    key: '',
    geometry: null,
    drawn: false,
  });
  const [pulse, setPulse] = useState<string | null>(null);
  const seenEpoch = useRef<string | null>(null);

  // seatsKey changes whenever a seat moves (who sits where, or the room's size): the ribs let go at
  // once, since `drawn` belongs to the old key, and draw again once the seats have settled. Every
  // state change waits for a timer or a frame, never runs inside React's commit.
  useEffect(() => {
    const el = region.current;
    if (!el) return undefined;
    let frame = 0;
    const timer = setTimeout(() => {
      setDrawing({ key: seatsKey, geometry: measure(el), drawn: false });
      // Two frames, so the new paths are on the page undrawn before they draw.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() =>
          setDrawing((now) => (now.key === seatsKey ? { ...now, drawn: true } : now)));
      });
    }, SETTLE_MS);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [region, seatsKey]);

  // The first key the room shows is not a change; every one after it sends one pulse.
  useEffect(() => {
    if (!epoch || seenEpoch.current === epoch) return undefined;
    const first = seenEpoch.current === null;
    const show = setTimeout(() => {
      seenEpoch.current = epoch;
      if (!first) setPulse(epoch);
    }, 0);
    return () => clearTimeout(show);
  }, [epoch]);
  useEffect(() => {
    if (!pulse) return undefined;
    const done = setTimeout(() => setPulse(null), PULSE_MS);
    return () => clearTimeout(done);
  }, [pulse]);

  const { geometry } = drawing;
  const drawn = drawing.drawn && drawing.key === seatsKey;
  if (!geometry) return null;
  const { spine, door, ribs, seats } = geometry;
  const doorFoot = door.top + door.height;
  const spineEnd = ribs.length ? ribs[ribs.length - 1]!.y : doorFoot;
  const spineD = `M ${spine} ${doorFoot} V ${spineEnd}`;
  const ribD = (rib: Rib) => `M ${spine} ${rib.y} H ${rib.end}`;
  const ribY = (row: number) => ribs[row]?.y ?? 0;

  return (
    <svg className="cloche-grid-rule" data-drawn={drawn || undefined} aria-hidden="true" focusable="false">
      <path className="cloche-grid-door" d={doorPath(spine, door)} />
      {knocking ? (
        <path className="cloche-grid-knock" d={`M ${spine} ${door.top} H ${Math.max(2, spine - door.width)}`} />
      ) : null}
      <path className="cloche-grid-spine" d={spineD} pathLength={1} />
      {ribs.map((rib) => (
        <path key={`rib-${rib.row}`} className="cloche-grid-rib" d={ribD(rib)} pathLength={1}
          style={{ '--row': rib.row } as CSSProperties} />
      ))}
      {seats.map((seat, index) => (
        <path key={`stem-${index}`} className="cloche-grid-stem" d={`M ${seat.cx} ${ribY(seat.row)} V ${seat.bottom + SEAT_LINE_OUT}`}
          pathLength={1} style={{ '--row': seat.row, '--col': seat.col } as CSSProperties} />
      ))}
      {pulse && drawn ? (
        <g key={pulse} className="cloche-grid-pulse">
          <path className="cl-pulse" d={spineD} pathLength={1} />
          {ribs.map((rib) => <path key={rib.row} className="cl-pulse" d={ribD(rib)} pathLength={1} />)}
        </g>
      ) : null}
    </svg>
  );
}
