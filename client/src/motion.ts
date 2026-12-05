import './styles/motion.css';

/** Whether the page may move: the system allows motion and the Still motion switch (PreJoin sets
    data-motion="still" on <html>) is off. Every animation asks this first; when it says no, the
    change still happens, instantly. */
export function motionAllowed(): boolean {
  if (document.documentElement.dataset.motion === 'still') return false;
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: no-preference)').matches;
}

/** The in-room doorway can use a native view transition if the browser provides one. */
export function transitionAllowed(): boolean {
  return motionAllowed() && typeof document.startViewTransition === 'function';
}
