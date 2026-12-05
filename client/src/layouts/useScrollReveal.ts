import { useLayoutEffect, type RefObject } from 'react';
import { useLocation } from 'react-router-dom';
import { motionAllowed } from '../motion';
import './scroll-motion.css';

/** The pieces of the site pages that arrive as they scroll into view. scroll-motion.css draws how
    each kind arrives; this list only says which elements take part. */
export const REVEAL_TARGETS = [
  '.landing-copy > *',
  '.landing-intro > *',
  '.landing-feature',
  '.landing-step',
  '.landing-use',
  '.landing-room-mat',
  '.landing-calm-list > li',
  '.landing-band',
  '.landing-foot',
  '.info-hero-words > *',
  '.info-hero-mat',
  '.info-part',
  '.info-stack-row',
  '.info-case > li',
  '.info-steps > li',
  '.info-list > li',
  '.info-never > li',
  '.info-text > p',
  '.info-more',
  '.info-close > *',
].join(', ');

/** Scroll choreography for the public site (BRAND.md §11, Scroll). Only when motion is allowed,
    mark the site data-reveal="on" so the pieces wait, then mark each one data-revealed the first
    time it enters the view. Pieces that enter together get --reveal-i in reading order, so a
    section arrives as one sequence. Without this hook everything simply stands. */
export function useScrollReveal(site: RefObject<HTMLElement | null>) {
  const { pathname } = useLocation();

  useLayoutEffect(() => {
    const root = site.current;
    if (!root || typeof IntersectionObserver !== 'function' || !motionAllowed()) return;
    const targets = Array.from(root.querySelectorAll<HTMLElement>(REVEAL_TARGETS));
    if (targets.length === 0) return;

    root.dataset.reveal = 'on';
    const watch = new IntersectionObserver(entries => {
      let order = 0;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const piece = entry.target as HTMLElement;
        piece.style.setProperty('--reveal-i', String(order++));
        piece.dataset.revealed = '';
        watch.unobserve(piece);
      }
    }, { rootMargin: '0px 0px -8% 0px' });
    for (const piece of targets) watch.observe(piece);

    return () => {
      watch.disconnect();
      delete root.dataset.reveal;
      for (const piece of targets) {
        delete piece.dataset.revealed;
        piece.style.removeProperty('--reveal-i');
      }
    };
  }, [pathname, site]);
}
