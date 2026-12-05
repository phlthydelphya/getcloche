import { useCallback, useEffect, useRef, useState } from 'react';

/** Document Picture-in-Picture (Chrome 116+), not yet in TypeScript's DOM types. */
interface DocumentPictureInPicture {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
}

/** The browser's Document Picture-in-Picture, or null where it has none (Firefox, Safari, phones). */
export function pictureInPictureApi(): DocumentPictureInPicture | null {
  if (typeof window === 'undefined' || !('documentPictureInPicture' in window)) return null;
  return (window as Window & { documentPictureInPicture: DocumentPictureInPicture }).documentPictureInPicture;
}

/** A copy of one of the room's stylesheets for another document. A link keeps its absolute
    address, so the copy needs no <base>: production's CSP (base-uri 'none') refuses one, and a
    window opened by the room already resolves against the room's address. */
function copyStyle(node: Element): Node {
  const copy = node.cloneNode(true);
  if (node instanceof HTMLLinkElement) (copy as HTMLLinkElement).href = node.href;
  return copy;
}

export type RoomWindowOptions = {
  /** The window's title, before " · Cloche". */
  title: string;
  /** The class of the stable node the content renders into. */
  mountClass: string;
  /** More classes for the window's room shell, after `latch-room cloche-popout-window`. */
  shellClass?: string;
  /** Escape pressed in the window. Without it, Escape brings the content home. */
  onEscape?: () => void;
  /** Where focus goes once the content is home. Without it, focus goes back to where it was
      when the window opened. */
  returnFocus?: (mount: HTMLElement) => void;
};

/**
 * The one way the room shows something in a window of its own: a panel in a `window.open` popup,
 * or the float window in a Document Picture-in-Picture window. It moves one stable node between
 * documents, so whatever renders into it keeps its state. The window gets the room's stylesheets
 * and theme (kept in step), the paper-cutout filters, and Escape. It closes with the room: on
 * unmount and on the room tab's pagehide. A window the person closes brings the content home.
 */
export function useRoomWindow({ title, mountClass, shellClass, onEscape, returnFocus }: RoomWindowOptions) {
  const [mount] = useState(() => {
    const node = document.createElement('div');
    node.className = mountClass;
    return node;
  });
  const anchor = useRef<HTMLDivElement>(null);
  const win = useRef<Window | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const alive = useRef(true);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  const focusBack = useRef(returnFocus);
  focusBack.current = returnFocus;
  const lastFocus = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const attach = useCallback((node: HTMLDivElement | null) => {
    anchor.current = node;
    if (node && !win.current && mount.parentNode !== node) node.append(mount);
  }, [mount]);

  const close = () => {
    cleanup.current?.();
    cleanup.current = null;
    anchor.current?.append(mount);
    const current = win.current;
    win.current = null;
    setOpen(false);
    current?.close();
    if (focusBack.current) focusBack.current(mount);
    else if (lastFocus.current?.isConnected) lastFocus.current.focus();
    lastFocus.current = null;
  };

  const adopt = (opened: Window) => {
    const source = mount.ownerDocument;
    const focused = source.activeElement;
    lastFocus.current = focused instanceof HTMLElement && focused !== source.body ? focused : null;
    const room = anchor.current?.closest<HTMLElement>('.latch-room');
    const target = opened.document;
    target.title = `${title} · Cloche`;
    const styles = target.createElement('div');
    target.head.append(styles);
    const sync = () => {
      styles.replaceChildren(...[...source.head.querySelectorAll('style, link[rel="stylesheet"]')].map(copyStyle));
      target.documentElement.lang = source.documentElement.lang || 'en';
      target.documentElement.dataset.latchTheme = room?.dataset.latchTheme || 'consumer';
      for (const key of ['theme', 'motion']) {
        const value = room?.dataset[key] ?? source.documentElement.dataset[key];
        if (value) target.documentElement.dataset[key] = value;
        else delete target.documentElement.dataset[key];
      }
    };
    sync();
    const styleObserver = new MutationObserver(sync);
    styleObserver.observe(source.head, { childList: true, subtree: true, characterData: true });
    const themeObserver = new MutationObserver(sync);
    themeObserver.observe(source.documentElement, { attributes: true });
    if (room) themeObserver.observe(room, { attributes: true });
    const shell = target.createElement('div');
    shell.className = `latch-room cloche-popout-window${shellClass ? ` ${shellClass}` : ''}`;
    shell.dataset.latchTheme = room?.dataset.latchTheme || 'consumer';
    target.body.append(shell);
    shell.append(mount);
    win.current = opened;
    setOpen(true);
    setBlocked(false);
    // A popup says it is going with beforeunload, a Picture-in-Picture window with pagehide.
    const returnOnClose = () => { if (win.current === opened) close(); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (escape.current) escape.current();
      else close();
    };
    opened.addEventListener('beforeunload', returnOnClose);
    opened.addEventListener('pagehide', returnOnClose);
    opened.addEventListener('keydown', onKeyDown);
    const closedCheck = window.setInterval(() => { if (opened.closed) returnOnClose(); }, 250);
    cleanup.current = () => {
      window.clearInterval(closedCheck);
      styleObserver.disconnect();
      themeObserver.disconnect();
      opened.removeEventListener('beforeunload', returnOnClose);
      opened.removeEventListener('pagehide', returnOnClose);
      opened.removeEventListener('keydown', onKeyDown);
    };
    opened.focus();
  };

  /** Opens a popup; a browser that blocks it leaves the content where it is and sets `blocked`. */
  const openPopup = (features: string) => {
    const opened = window.open('', '_blank', features);
    if (!opened) { setBlocked(true); return; }
    adopt(opened);
  };

  /** Opens a Picture-in-Picture window. Call it straight from a click: the browser asks for one. */
  const openPictureInPicture = async (size: { width: number; height: number }) => {
    const api = pictureInPictureApi();
    if (!api) return;
    let opened: Window;
    try {
      opened = await api.requestWindow(size);
    } catch {
      setBlocked(true);
      return;
    }
    // The room went while the window was opening.
    if (!alive.current) { opened.close(); return; }
    adopt(opened);
  };

  useEffect(() => {
    alive.current = true;
    const closeWithRoom = () => { cleanup.current?.(); win.current?.close(); };
    window.addEventListener('pagehide', closeWithRoom);
    return () => {
      alive.current = false;
      window.removeEventListener('pagehide', closeWithRoom);
      cleanup.current?.();
      anchor.current?.append(mount);
      win.current?.close();
    };
  }, [mount]);

  return { mount, anchor, attach, open, blocked, isOpen: () => win.current !== null, openPopup, openPictureInPicture, close };
}
