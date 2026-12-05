import { useEffect, useState } from 'react';

/** Elapsed time as m:ss, or h:mm:ss from the first hour. */
export function formatCallTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The header's call timer (room redesign R2): time since this member's room opened on this
    device. It knows nothing about when anyone else arrived, and nothing leaves the page. */
export function useCallClock(now: () => number = Date.now): string {
  const [start] = useState(now);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const tick = () => setElapsed(now() - start);
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [now, start]);
  return formatCallTime(elapsed);
}

/** A room code read aloud in groups of four (the mockup's `kq7f · 2mxw · 9t3e`). The groups are
    for reading only: the code itself is unchanged. */
export function groupRoomCode(code: string): string {
  return code.match(/.{1,4}/g)?.join(' · ') ?? code;
}
