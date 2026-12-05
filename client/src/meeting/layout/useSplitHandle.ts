import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';

/** One draggable divider between two parts of a room view: the share and the people, the speaker
    and the strip, the gallery and the share cards. */
export interface SplitHandleOptions {
  /** The view the divider splits; the value is written to it as a CSS variable. */
  rootRef: RefObject<HTMLElement | null>;
  /** The divider itself (role="separator"); it carries aria-valuenow, -valuemin and -valuemax. */
  handleRef: RefObject<HTMLElement | null>;
  /** The current value. Its owner keeps it, so it outlives a remount of the view. */
  value: RefObject<number>;
  /** The CSS custom property the value is written to, with `unit` appended. */
  cssVar: string;
  unit: '%' | 'px';
  /** 'x' when the parts sit side by side, 'y' when stacked. */
  axis: 'x' | 'y';
  /** The value for a divider `offset` px into a root `size` px long. */
  fromOffset: (offset: number, size: number) => number;
  /** Keeps a value within what fits; `size` is the root's length along the axis, 0 while unknown.
      ±Infinity gives the two ends. */
  clamp: (value: number, size: number) => number;
  /** How far an arrow key moves the value. */
  step: number;
  /** True when moving the divider toward the end makes the value smaller (the second part's size). */
  reverse?: boolean;
  /** Re-clamp and rewrite the value when these change (orientation, whether the divider shows). */
  deps: readonly unknown[];
}

/** The divider's pointer and keyboard handlers. The value lives in a CSS variable written straight
    to the root, frame by frame while dragging, so no video is re-rendered or remounted by a drag.
    This device, this call only: nothing is stored. */
export function useSplitHandle({
  rootRef, handleRef, value, cssVar, unit, axis, fromOffset, clamp, step, reverse = false, deps,
}: SplitHandleOptions) {
  const pending = useRef<number | null>(null);
  const frame = useRef(0);
  const drag = useRef<DOMRect | null>(null);
  const size = () => {
    const root = rootRef.current;
    return root ? (axis === 'x' ? root.clientWidth : root.clientHeight) : 0;
  };
  const apply = () => {
    frame.current = 0;
    if (pending.current !== null) value.current = pending.current;
    pending.current = null;
    rootRef.current?.style.setProperty(cssVar, `${value.current}${unit}`);
    const handle = handleRef.current;
    if (!handle) return;
    const room = size();
    handle.setAttribute('aria-valuenow', String(Math.round(value.current)));
    handle.setAttribute('aria-valuemin', String(Math.round(clamp(Number.NEGATIVE_INFINITY, room))));
    handle.setAttribute('aria-valuemax', String(Math.round(clamp(Number.POSITIVE_INFINITY, room))));
  };
  const queue = (next: number) => {
    pending.current = clamp(next, size());
    if (!frame.current) frame.current = requestAnimationFrame(apply);
  };

  useLayoutEffect(() => {
    // A new orientation or size may leave the value past what now fits.
    if (frame.current) cancelAnimationFrame(frame.current);
    pending.current = null;
    value.current = clamp(value.current, size());
    apply();
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      if (frame.current) return;
      const next = clamp(value.current, size());
      if (next === value.current) return;
      value.current = next;
      apply();
    });
    observer.observe(root);
    return () => observer.disconnect();
    // The caller names what should re-clamp; the closures above are rebuilt with them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => () => {
    if (frame.current) cancelAnimationFrame(frame.current);
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = rootRef.current?.getBoundingClientRect() ?? null;
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const box = drag.current;
    if (!box || box.width <= 0 || box.height <= 0) return;
    queue(axis === 'x'
      ? fromOffset(event.clientX - box.left, box.width)
      : fromOffset(event.clientY - box.top, box.height));
  };
  const onPointerEnd = () => {
    drag.current = null;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const toEnd = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    const toStart = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const sign = reverse ? -1 : 1;
    const base = pending.current ?? value.current;
    let next: number | null = null;
    if (event.key === toEnd) next = base + sign * step;
    else if (event.key === toStart) next = base - sign * step;
    else if (event.key === 'Home') next = reverse ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    else if (event.key === 'End') next = reverse ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    if (next === null) return;
    event.preventDefault();
    queue(next);
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: onPointerEnd,
    onPointerCancel: onPointerEnd,
    onLostPointerCapture: onPointerEnd,
    onKeyDown,
  };
}
