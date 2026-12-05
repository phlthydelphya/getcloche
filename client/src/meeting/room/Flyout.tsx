import { useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { useMediaQuery } from './useMediaQuery';
import { createPortal } from 'react-dom';
import { usePanelPopout } from './usePanelPopout';

export type FlyoutProps = {
  /** Matches the dock's aria-controls, so the button and the card are tied together. */
  id: string;
  title: string;
  count?: number;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  onClose?: () => void;
  content: ReactNode;
  tools?: ReactNode;
  footer?: ReactNode;
  /** The stack sets this on the one panel that takes the space the others leave. */
  className?: string;
  style?: CSSProperties;
};

function Chevron({ up }: { up: boolean }) {
  return (
    <svg
      className="latch-icon latch-flyout-chevron"
      viewBox="0 0 20 20"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={up ? 'M5 12l5-5 5 5' : 'M5 8l5 5 5-5'} />
    </svg>
  );
}

/** A panel beside the cameras, or below them on phones. A stable portal target lets it
    move to a separate window without remounting its contents. */
export function Flyout({ id, title, count, collapsed = false, onToggleCollapsed, onClose, content, tools, footer, className, style }: FlyoutProps) {
  const sheet = !useMediaQuery('(min-width: 720px)');
  const root = useRef<HTMLElement>(null);
  const popout = usePanelPopout(title, onClose);
  const titleId = `latch-flyout-${id}-title`;
  // A panel in its own window is always open: collapsing it there left an empty window (owner,
  // 2026-11-22), so the window drops the collapse button and shows the body.
  const folded = collapsed && !popout.detached;

  const keepFocusInside = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || !sheet || popout.detached || !root.current) return;
    const focusable = [...root.current.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(
      el => !el.hasAttribute('disabled') && !el.closest('[hidden]') && el.tabIndex >= 0,
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const header = (
    <div className="latch-flyout-header">
      <h2 className="latch-flyout-title" id={titleId}>
        {title}
      </h2>
      {typeof count === 'number' ? <span className="latch-flyout-count">{count}</span> : null}
      <div className="latch-flyout-header-buttons">
        <button type="button" data-panel-popout className="latch-flyout-header-button" aria-label={`${popout.detached ? 'Dock' : 'Pop out'} ${title}`} title={popout.detached ? 'Return to room' : 'Open in a separate window'} onClick={popout.toggle}>
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={popout.detached ? 'M8 3H3v14h14v-5M17 3l-7 7M10 5v5h5' : 'M8 3H3v14h14v-5M10 3h7v7M17 3l-7 7'} />
          </svg>
        </button>
        {onToggleCollapsed && !popout.detached ? (
          <button
            type="button"
            className="latch-flyout-header-button"
            aria-label={`${folded ? 'Expand' : 'Collapse'} ${title}`}
            aria-expanded={!folded}
            onClick={onToggleCollapsed}
          >
            <Chevron up={!folded} />
          </button>
        ) : null}
        {onClose ? (
          <button type="button" className="latch-flyout-header-button" aria-label={`Close ${title}`} onClick={onClose}>
            <span aria-hidden="true">✕</span>
          </button>
        ) : null}
      </div>
    </div>
  );

  const body = folded ? null : (
    <div className="latch-flyout-body" tabIndex={0}>
      {popout.blocked ? <p role="status" className="cloche-popout-blocked">Allow popups for this site to open a separate window.</p> : null}
      {content}
    </div>
  );

  const rootClass = `latch-flyout${sheet ? ' latch-flyout--sheet' : ''}${className ? ` ${className}` : ''}`;

  const card = sheet ? (
      <dialog
        open
        id={`latch-flyout-${id}`}
        className={rootClass}
        data-panel-id={id}
        data-collapsed={folded}
        aria-labelledby={titleId}
        style={style}
        onKeyDown={keepFocusInside}
        ref={node => {
          root.current = node;
        }}
      >
        {/* A panel is a surface card on the ground (room-lines.css). */}
        {header}
        {!folded ? tools : null}
        {body}
        {!folded ? footer : null}
      </dialog>
    ) : (
    <aside
      id={`latch-flyout-${id}`}
      className={rootClass}
      data-panel-id={id}
      data-collapsed={folded}
      aria-labelledby={titleId}
      style={style}
      ref={node => {
        root.current = node;
      }}
    >
      {header}
      {!folded ? tools : null}
      {body}
      {!folded ? footer : null}
    </aside>
  );
  return <div className="cloche-flyout-anchor" data-detached={popout.detached} ref={popout.attach}>{createPortal(card, popout.mount)}</div>;
}
