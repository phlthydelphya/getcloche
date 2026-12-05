import { useEffect, useState } from 'react';

/** One media query, as a boolean. The room's layout is CSS; the behaviour that goes with a
    breakpoint (stack, overlay, or a sheet showing one panel) reads this so a test can mock it.
    The query is read on every render, not only when it changes, so a resize or a mocked width
    is picked up as soon as the room draws again. */
export function useMediaQuery(query: string): boolean {
  const [, redraw] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = () => redraw(n => n + 1);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}
