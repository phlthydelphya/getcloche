import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLayoutStore } from './layoutStore';
import type { LayoutMode, LayoutParticipantTile, PresentationMode, ViewMode } from './types';

const VIEW_PATHS: Record<LayoutMode, ReactNode> = {
  gallery: <path d="M3.5 3.5h5v5h-5zM11.5 3.5h5v5h-5zM3.5 11.5h5v5h-5zM11.5 11.5h5v5h-5z" />,
  speaker: <path d="M3 3.5h14v9H3zM3.5 15.5h3.5M8.25 15.5h3.5M13 15.5h3.5" />,
  'multi-speaker': <path d="M3 3.5h5.5v9H3zM11.5 3.5H17v9h-5.5zM3.5 15.5h3.5M8.25 15.5h3.5M13 15.5h3.5" />,
  dynamic: <path d="M3.5 3.5h8v5h-8zM14.5 3.5h2v5h-2zM3.5 11.5h4v5h-4zM10.5 11.5h6v5h-6z" />,
  content: <path d="M3 3.5h14v10H3zM7 17h6M10 13.5V17M7.5 9 10 6.5 12.5 9M10 6.5v4.5" />,
};

const VIEWS: { mode: ViewMode; label: string; text: string }[] = [
  { mode: 'gallery', label: 'Gallery view', text: 'Gallery' },
  { mode: 'speaker', label: 'Speaker view', text: 'Speaker' },
  { mode: 'multi-speaker', label: 'Multi-speaker view', text: 'Multi-speaker' },
  { mode: 'dynamic', label: 'Dynamic view', text: 'Dynamic' },
];

const PRESENTATIONS: { mode: PresentationMode; text: string }[] = [
  { mode: 'side-by-side', text: 'Side by side' },
  { mode: 'over-below', text: 'Over and below' },
  { mode: 'pip', text: 'Picture in picture' },
  { mode: 'content-only', text: 'Screen only' },
];

// COPY: owner
const FLOAT_LABEL = 'Float the room';
// COPY: owner
const FLOAT_BLOCKED = 'The floating window couldn’t open.';

/** How long the pointer may be away before a hover-opened menu closes. */
const HOVER_CLOSE_MS = 250;

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="cloche-layout-menu-section">
      <p className="cloche-layout-menu-heading" aria-hidden="true">{label}</p>
      <div className="cloche-layout-menu-options">{children}</div>
    </div>
  );
}

function Option({ pressed, onClick, label, disabled, icon, check, children }: {
  pressed?: boolean; onClick: () => void; label?: string; disabled?: boolean; icon?: ReactNode; check?: boolean; children: ReactNode;
}) {
  return (
    <button type="button" className="cloche-layout-menu-option" aria-pressed={pressed} aria-label={label}
      disabled={disabled} onClick={onClick}>
      {icon ? (
        <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          {icon}
        </svg>
      ) : null}
      <span>{children}</span>
      {check ? (
        <svg className="cloche-layout-menu-check" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
          <path d="m3 8 3.5 3.5L13 5" />
        </svg>
      ) : null}
    </button>
  );
}

/** Every layout choice in one place, a ⋯ menu in the room header that opens on hover (and on a
    click, a tap or the keyboard): the view, gallery order, tile visibility, and fullscreen.
    While a screen is shared, choose the share view, Swap stage, and which screens to show.
    Local to this device; nothing here is sent. `shares` are the shares on show now. */
export function LayoutMenu({ shares = [], float }: {
  shares?: readonly { id: string; name: string }[];
  /** The float window (MW-1), only where the browser can float one: open or close it. */
  float?: { open: boolean; blocked: boolean; onToggle: () => void };
}) {
  const mode = useLayoutStore((state) => state.mode);
  const setLayoutMode = useLayoutStore((state) => state.setLayoutMode);
  const screenShareOwnerId = useLayoutStore((state) => state.screenShareOwnerId);
  const presentationMode = useLayoutStore((state) => state.presentationMode);
  const setPresentationMode = useLayoutStore((state) => state.setPresentationMode);
  const stageFocus = useLayoutStore((state) => state.stageFocus);
  const toggleStageFocus = useLayoutStore((state) => state.toggleStageFocus);
  const hideSelfView = useLayoutStore((state) => state.hideSelfView);
  const hideNonVideo = useLayoutStore((state) => state.hideNonVideo);
  const toggleHideSelfView = useLayoutStore((state) => state.toggleHideSelfView);
  const toggleHideNonVideo = useLayoutStore((state) => state.toggleHideNonVideo);
  const galleryOrder = useLayoutStore((state) => state.galleryOrder);
  const setGalleryOrder = useLayoutStore((state) => state.setGalleryOrder);
  const hasCustomOrder = useLayoutStore((state) => state.customOrder.length > 0);
  const resetGalleryOrder = useLayoutStore((state) => state.resetGalleryOrder);
  const shareChoice = useLayoutStore((state) => state.shareChoice);
  const setShareChoice = useLayoutStore((state) => state.setShareChoice);
  const [open, setOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(() => Boolean(document.fullscreenElement));
  const [fullscreenError, setFullscreenError] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const orderOptions = useRef<HTMLDivElement>(null);
  const openedByHover = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clearTimer, []);
  useEffect(() => {
    const sync = () => {
      setFullscreen(Boolean(document.fullscreenElement));
      setFullscreenError(false);
    };
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    const outside = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const owner = wrap.current?.ownerDocument ?? document;
    owner.addEventListener('pointerdown', outside);
    return () => owner.removeEventListener('pointerdown', outside);
  }, [open]);

  const sharing = Boolean(screenShareOwnerId);
  const inShareView = mode === 'content' && sharing;
  const dual = shares.length === 2;
  const choice = dual && (shareChoice === 'both' || shares.some((share) => share.id === shareChoice)) ? shareChoice : null;
  const toggleFullscreen = async () => {
    setFullscreenError(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      setFullscreenError(true);
    }
  };

  return (
    <div
      ref={wrap}
      className="cloche-layout-menu"
      onPointerEnter={(event) => {
        if (event.pointerType !== 'mouse') return;
        clearTimer();
        if (!open) openedByHover.current = true;
        setOpen(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse') return;
        clearTimer();
        timer.current = setTimeout(() => setOpen(false), HOVER_CLOSE_MS);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false);
      }}
    >
      <button
        ref={button}
        type="button"
        className="cloche-layout-menu-button"
        aria-label="Layout"
        aria-expanded={open}
        aria-controls={open ? 'cloche-layout-menu' : undefined}
        title="Layout"
        onClick={() => {
          clearTimer();
          setOpen(!open || openedByHover.current);
          openedByHover.current = false;
        }}
      >
        <svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor" aria-hidden="true" focusable="false">
          <circle cx="4.5" cy="10" r="1.7" /><circle cx="10" cy="10" r="1.7" /><circle cx="15.5" cy="10" r="1.7" />
        </svg>
      </button>
      {open ? (
        <div id="cloche-layout-menu" role="group" aria-label="Layout" className="cloche-layout-menu-panel">
          <Section label="View">
            <div className="cloche-layout-view-grid">
              {VIEWS.map((view) => (
                <Option key={view.mode} pressed={mode === view.mode} label={view.label} icon={VIEW_PATHS[view.mode]}
                  onClick={() => setLayoutMode(view.mode)}>
                  {view.text}
                </Option>
              ))}
            </div>
            {sharing ? (
              <>
                <Option pressed={inShareView} icon={VIEW_PATHS.content} onClick={() => setLayoutMode('content')}>
                  Screen share view
                </Option>
                {inShareView ? <Option pressed={stageFocus === 'gallery'} onClick={toggleStageFocus}>Swap stage</Option> : null}
              </>
            ) : null}
          </Section>
          <Section label="Gallery order">
            <div ref={orderOptions} className="cloche-layout-order-options">
              <Option pressed={galleryOrder === 'active-speaker'} onClick={() => setGalleryOrder('active-speaker')}>Active speaker</Option>
              <Option pressed={galleryOrder === 'alphabetical'} onClick={() => setGalleryOrder('alphabetical')}>Alphabetical</Option>
              {hasCustomOrder ? (
                <Option onClick={() => {
                  orderOptions.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
                  resetGalleryOrder();
                }}>
                  Reset order
                </Option>
              ) : null}
            </div>
          </Section>
          <Section label="Tile visibility">
            <Option pressed={hideSelfView} check onClick={toggleHideSelfView}>Hide self</Option>
            <Option pressed={hideNonVideo} check onClick={toggleHideNonVideo}>Hide audio-only</Option>
          </Section>
          {inShareView ? (
            <>
              <Section label="Presentation mode">
                {PRESENTATIONS.map((option) => (
                  <Option key={option.mode} pressed={presentationMode === option.mode} onClick={() => setPresentationMode(option.mode)}>
                    {option.text}
                  </Option>
                ))}
              </Section>
              {dual ? (
                <Section label="Shared screens">
                  {shares.map((share) => (
                    <Option key={share.id} pressed={choice === share.id} onClick={() => setShareChoice(share.id)}>{share.name}</Option>
                  ))}
                  <Option pressed={choice === 'both'} onClick={() => setShareChoice('both')}>Both</Option>
                </Section>
              ) : null}
            </>
          ) : null}
          <div className="cloche-layout-fullscreen">
            {float ? <Option pressed={float.open} check onClick={float.onToggle}>{FLOAT_LABEL}</Option> : null}
            {float?.blocked && !float.open ? <span role="status">{FLOAT_BLOCKED}</span> : null}
            <Option pressed={fullscreen} check disabled={fullscreen ? !document.exitFullscreen
              : document.fullscreenEnabled === false || !document.documentElement.requestFullscreen}
              onClick={toggleFullscreen}>
              Fullscreen
            </Option>
            {fullscreenError ? <span role="status">Fullscreen is unavailable.</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface LayoutControlsProps {
  isHost: boolean;
  tiles?: readonly LayoutParticipantTile[];
  onClearSpotlight?: () => void;
}

/** Who the host spotlit, and only while someone is: no band otherwise (room redesign R7). The
    layout choices live in the header's Layout menu (LayoutMenu). A pin shows on the pinned
    person's own placemat (VideoTile), never here. */
export function LayoutControls({ isHost, tiles = [], onClearSpotlight }: LayoutControlsProps) {
  const spotlightIds = useLayoutStore((state) => state.spotlightIds);

  const nameFor = (id: string) => tiles.find((tile) => tile.id === id)?.name ?? 'Participant';
  const spotlightNames = spotlightIds.map(nameFor).join(', ');
  if (!spotlightNames) return null;

  return (
    <div role="toolbar" aria-label="Pins and spotlight" className="cloche-layout-bar">
      {spotlightNames ? (
        <div
          data-testid="spotlight-chip"
          className="cloche-layout-chip"
        >
          <span>{spotlightNames}</span>
          {isHost && onClearSpotlight ? (
            <button
              type="button"
              onClick={onClearSpotlight}
              title="Clear spotlight for all"
              aria-label="Clear spotlight"
              className="cloche-layout-chip-clear"
            >
              ×
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface PinSettingsProps {
  isHost: boolean;
  tiles?: readonly LayoutParticipantTile[];
  onMultiPinAll?: (enabled: boolean) => void;
  grants?: readonly string[];
  onGrantMultiPin?: (id: string, enabled: boolean) => void;
}

/** The host's pin setting (C2 RT4, RT5): everyone may pin up to nine, or only the people the
    host names. It lives with the host's tools, never over the video (room redesign R7). */
export function PinSettings({ isHost, tiles = [], onMultiPinAll, grants = [], onGrantMultiPin }: PinSettingsProps) {
  const [grantsOpen, setGrantsOpen] = useState(false);
  const multiPin = useLayoutStore((state) => state.multiPin);
  if (!isHost || (!onMultiPinAll && !onGrantMultiPin)) return null;
  return (
    <div className="cloche-pin-settings">
      {onMultiPinAll ? (
        <label className="cloche-layout-check">
          <input type="checkbox" checked={multiPin.all} onChange={(event) => onMultiPinAll(event.target.checked)} />
          Everyone can pin up to 9
        </label>
      ) : null}

      {onGrantMultiPin && !multiPin.all ? (
        <div>
          <button type="button" className="cloche-layout-link" aria-expanded={grantsOpen} onClick={() => setGrantsOpen((open) => !open)}>
            Who can pin up to 9
          </button>
          {grantsOpen
            ? tiles
                .filter((tile) => !tile.isLocal && !tile.isScreen)
                .map((tile) => (
                  <label key={tile.id} className="cloche-layout-check">
                    <input
                      type="checkbox"
                      checked={grants.includes(tile.id)}
                      onChange={(event) => onGrantMultiPin(tile.id, event.target.checked)}
                    />
                    {`${tile.name} can pin up to 9`}
                  </label>
                ))
            : null}
        </div>
      ) : null}
    </div>
  );
}
