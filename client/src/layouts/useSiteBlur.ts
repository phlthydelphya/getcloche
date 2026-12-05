import { useLayoutEffect, useRef, type MouseEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { motionAllowed } from '../motion';
import { isPublicPage } from '../routes/registry';

const CLEAR = { filter: 'blur(0px)', opacity: 1 };
const BLURRED = { filter: 'blur(8px)', opacity: 0.16 };
const EASE = 'cubic-bezier(.2,.7,.2,1)';

function isSiteDestination(pathname: string, hash: string): boolean {
  if (hash) return pathname === '/' && hash === '#uses';
  return isPublicPage(pathname);
}

/** Blur the public site out before a link navigates, and sharpen the destination once laid. */
export function useSiteBlur() {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const address = pathname + search + hash;
  const site = useRef<HTMLDivElement>(null);
  const previous = useRef(address);
  const animation = useRef<Animation | null>(null);
  const destination = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (previous.current === address) return;
    previous.current = address;
    animation.current?.cancel();
    animation.current = null;
    if (destination.current === address) {
      if (hash === '#uses') {
        const uses = document.getElementById('uses');
        uses?.scrollIntoView({ block: 'start', behavior: 'instant' });
        uses?.focus({ preventScroll: true });
      } else {
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
    }
    destination.current = null;
    const node = site.current;
    if (node?.animate && isSiteDestination(pathname, hash) && motionAllowed()) {
      animation.current = node.animate([BLURRED, CLEAR], { duration: 240, easing: EASE });
    }
  }, [address, hash, pathname]);

  useLayoutEffect(() => () => animation.current?.cancel(), []);

  function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    const node = site.current;
    if (!node?.animate || !motionAllowed() || event.defaultPrevented || event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
    if (link.origin !== window.location.origin || !isSiteDestination(link.pathname, link.hash)) return;
    const to = link.pathname + link.search + link.hash;
    if (to === address) return;
    event.preventDefault();
    const { filter, opacity } = getComputedStyle(node);
    animation.current?.cancel();
    const outgoing = node.animate([{ filter, opacity }, BLURRED], { duration: 140, easing: EASE, fill: 'forwards' });
    animation.current = outgoing;
    void outgoing.finished.then(() => {
      if (animation.current !== outgoing) return;
      destination.current = to;
      navigate(to);
    }, () => {});
  }

  return { ref: site, onClickCapture };
}
