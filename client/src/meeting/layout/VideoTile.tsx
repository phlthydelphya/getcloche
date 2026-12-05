import { useEffect, useRef, useState, type CSSProperties, type RefObject, type SyntheticEvent } from 'react';
import { RoomMenu, type RoomMenuAction } from '../room/RoomMenu';
import { createPortal } from 'react-dom';
import type { LayoutParticipantTile } from './types';
import { DockIcon } from '../room/CallDock';
import { useSignalsStore } from '../signals/signalsStore';
import { useLayoutStore } from './layoutStore';
import { initialOf, seatToneFor } from './seatInitial';
import { aspectStyle, useVideoAspect } from './useVideoAspect';
import { useRoomKey } from './roomKey';

export interface VideoTileProps extends LayoutParticipantTile {
  /** Host tools past Spotlight (Mute, co-host, Remove), only those the caller may use. */
  menuActions?: RoomMenuAction[];
  onPin?: (id: string) => void;
  /** F9: `on` says which op a tile means, add or remove. A tile never clears the set. */
  onSpotlight?: (id: string, on: boolean) => void;
  /** Opens the room chat (private 1:1 chat is Slice 7). */
  onChat?: (id: string) => void;
  pinned?: boolean;
  spotlighted?: boolean;
  /** Room redesign R6: nobody else is here, so the tile offers no buttons at all. */
  alone?: boolean;
  /** A copy of the tile in another window (the float window, MW-1): the picture and the marks
      only, no buttons at all, and always muted (a tile's stream is video only anyway). */
  plain?: boolean;
}

const ROLE_WORD = { host: 'Host', cohost: 'Co-host', guest: 'Guest' } as const;

const stop = (event: SyntheticEvent) => event.stopPropagation();

/** The pin stamped beside a pinned person's name, drawn on the dock's 20px grid. */
const TOOL_PATHS = {
  pin: <path d="M7.5 3.5h5M8.5 3.5v5L5.5 12h9l-3-3.5v-5M10 12v4.5" />,
} as const;

function ToolIcon({ name }: { name: keyof typeof TOOL_PATHS }) {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {TOOL_PATHS[name]}
    </svg>
  );
}

/** The seat's line stands this far out from the picture (--cl-gutter-seat: 4px clear, then the
    stroke), so it never crosses a face. */
const SEAT_LINE_OUT = 5;
/** The picture's corner (--cl-radius-seat) plus the line's distance out. */
const SEAT_LINE_RADIUS = 12 + SEAT_LINE_OUT;

/** One half of the seat's line: from the middle of the bottom edge, where the stem arrives, round
    one side to the middle of the top. The two halves meet there when the seat closes. */
function seatHalf(w: number, h: number, side: 'left' | 'right') {
  const r = Math.min(SEAT_LINE_RADIUS, w / 2, h / 2);
  const cx = w / 2;
  return side === 'left'
    ? `M ${cx} ${h} H ${r} A ${r} ${r} 0 0 1 0 ${h - r} V ${r} A ${r} ${r} 0 0 1 ${r} 0 H ${cx}`
    : `M ${cx} ${h} H ${w - r} A ${r} ${r} 0 0 0 ${w} ${h - r} V ${r} A ${r} ${r} 0 0 0 ${w - r} 0 H ${cx}`;
}

/** The seat's line (cloche-ds Lines and motion, Connection and Presence): drawn as a path that
    runs up from the stem round both sides and closes at the top once the room's keys are in place
    (the privacy mark says verified, so this seat is in the call's key group), and opens again if
    they are lost. While the person speaks it warms to the accent and breathes (room-lines.css).
    Sized from the picture itself, so it holds in every view. */
function SeatLine({ picture }: { picture: RefObject<HTMLDivElement | null> }) {
  const { verified } = useRoomKey();
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const el = picture.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const w = Math.round(entry.contentRect.width * 2) / 2;
      const h = Math.round(entry.contentRect.height * 2) / 2;
      setSize((now) => (now && now.w === w && now.h === h ? now : w > 0 && h > 0 ? { w, h } : null));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [picture]);

  // The line is on the page open before it closes, so it draws closed rather than appearing so.
  const measured = size !== null;
  useEffect(() => {
    if (!measured) return undefined;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setReady(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [measured]);

  if (!size) return null;
  const w = size.w + SEAT_LINE_OUT * 2;
  const h = size.h + SEAT_LINE_OUT * 2;
  return (
    <svg className="cloche-seat-line" data-keyed={(ready && verified) || undefined} viewBox={`0 0 ${w} ${h}`}
      width={w} height={h} aria-hidden="true" focusable="false">
      <path className="cloche-seat-half" d={seatHalf(w, h, 'left')} pathLength={1} />
      <path className="cloche-seat-half" d={seatHalf(w, h, 'right')} pathLength={1} />
    </svg>
  );
}

/** One person on the stage (room redesign R4-R6, revised): a placemat with their name, role and
    mic and camera state across the top and their picture in a window torn in it below. A resting
    camera shows their still-life plate. One round "more" button holds every tool, for guests and
    the host alike (owner, 2026-11-21): Pin, Chat, Hide and, for the host, Spotlight and the host
    actions. It shows on hover or keyboard focus, or a tap on a touch screen, and never when you
    are alone. */
export function VideoTile({
  id,
  name,
  stream,
  isLocal,
  isScreen,
  role,
  videoEnabled,
  audioEnabled,
  speaking,
  menuActions,
  onPin,
  onSpotlight,
  onChat,
  pinned = false,
  spotlighted = false,
  alone = false,
  plain = false,
}: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const pictureRef = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState({ top: 0, right: 0, height: 240 });
  const [toolsOpen, setToolsOpen] = useState(false);
  // Slice 3: a raised hand and floating reactions belong to the person, so never to a share tile.
  const handRaised = useSignalsStore(s => !isScreen && (isLocal ? s.raised : s.hands[id] === true));
  const allReactions = useSignalsStore(s => s.reactions);
  const reactions = isScreen ? [] : allReactions.filter(r => r.from === id);
  const active = useLayoutStore(s => speaking || (s.activeSpeakerId === id && !isScreen));
  const hidden = useLayoutStore(s => s.hiddenIds.includes(id));
  const toggleHidden = useLayoutStore(s => s.toggleHidden);
  const showVideo = Boolean(stream) && videoEnabled && !hidden;

  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.srcObject = stream;
    }
  }, [stream, showVideo]);
  // A share's placemat follows the shared window's own shape (room-lines.css).
  const shareAspect = useVideoAspect(videoRef, Boolean(isScreen), stream, showVideo);

  const roleWord = role && !isScreen ? ROLE_WORD[role] : null;
  // A camera that is on but sends no picture is unavailable; one turned off is resting.
  const caption = hidden ? 'Hidden on your screen' : videoEnabled ? 'Camera unavailable' : 'Camera resting';
  // Each item keeps the accessible name its round button had (Pin Ada, Spotlight Ada, Hide Ada).
  const bare = alone || plain;
  const own: RoomMenuAction[] = bare
    ? []
    : ([
        onPin ? { id: 'pin', label: pinned ? 'Unpin' : 'Pin', ariaLabel: `Pin ${name}`, checked: pinned, onSelect: () => onPin(id) } : null,
        onChat && !isLocal && !isScreen ? { id: 'chat', label: 'Chat', ariaLabel: `Chat with ${name} privately`, onSelect: () => onChat(id) } : null,
        { id: 'hide', label: hidden ? 'Show on my screen' : 'Hide on my screen', ariaLabel: hidden ? `Show ${name}` : `Hide ${name}`, onSelect: () => toggleHidden(id) },
        onSpotlight ? { id: 'spotlight', label: spotlighted ? 'Remove spotlight' : 'Spotlight', ariaLabel: `Spotlight ${name}`, checked: spotlighted, onSelect: () => onSpotlight(id, !spotlighted) } : null,
      ] as (RoomMenuAction | null)[]).filter((action): action is RoomMenuAction => action !== null);
  const menu = bare ? [] : [...own, ...(menuActions ?? [])];

  return (
    <div
      className="cloche-video-tile"
      data-camera={showVideo ? 'on' : 'resting'}
      data-speaking={active || undefined}
      data-tools={toolsOpen || menuOpen || undefined}
      data-screen={isScreen || undefined}
      style={aspectStyle(shareAspect)}
      role="group"
      aria-label={`${name}${isLocal ? ', you' : ''} video tile`}
      data-testid={`video-tile-${id}`}
    >
      <div className="cloche-tile-label">
        {roleWord && roleWord !== name ? <span className="cloche-tile-role">{roleWord}</span> : null}
        <span className="cloche-tile-name">
          <span>{name}</span>
          {isLocal ? <span>{' (You)'}</span> : null}
        </span>
        {/* A pinned person carries a pin punched through the placemat beside their name, faint
            until pointed at; pressing it unpins them. No chip row above the stage (owner, 2026-11-21). */}
        {pinned && onPin && !bare && !isScreen ? (
          <button
            type="button"
            className="cloche-tile-pinned"
            aria-label={`Unpin ${name}`}
            title={`Unpin ${name}`}
            onKeyDown={stop}
            onClick={(event) => {
              event.stopPropagation();
              onPin(id);
            }}
          >
            <span className="cloche-tile-pinned-stamp"><ToolIcon name="pin" /></span>
          </button>
        ) : null}
        <span className="cloche-tile-marks">
          {handRaised ? (
            <span className="cloche-tile-hand" role="img" aria-label="Hand raised" title="Hand raised">
              <DockIcon name="hand" />
            </span>
          ) : null}
          {!isScreen && !videoEnabled ? (
            <span className="cloche-tile-cam" aria-hidden="true">
              <DockIcon name="camera-slashed" />
            </span>
          ) : null}
          {audioEnabled === null ? null : (
            <span className="cloche-tile-mic" role="img" aria-label={audioEnabled ? 'Unmuted' : 'Muted'}>
              <DockIcon name={audioEnabled ? 'mic' : 'mic-slashed'} />
            </span>
          )}
        </span>
        {active ? <span className="cloche-tile-sr">Speaking</span> : null}
      </div>

      <div
        ref={pictureRef}
        className="cloche-tile-picture"
        onClick={(event) => {
          // A touch screen has no hover: a tap on the picture shows the tools, a second hides them.
          if (menu.length) {
            const coarse = event.currentTarget.ownerDocument.defaultView?.matchMedia?.('(hover: none)').matches;
            if (coarse) setToolsOpen((open) => !open);
          }
        }}
      >
        {/* The picture fills the seat, its line out in the gutter. */}
        <SeatLine picture={pictureRef} />
        {/* Q4, M36: no <video> without a source, so no black tile. A hidden person has none either. */}
        {stream && !hidden ? (
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted={isLocal || plain}
            // The smokes find remote video as `video:not(.local)` and the self view as `video.local`.
            className={isLocal ? 'local' : undefined}
            hidden={!videoEnabled}
            aria-label={`${name} video`}
          />
        ) : null}
        {!showVideo ? (
          <div className="cloche-tile-still" aria-label={caption}>
            {isScreen ? null : (
              <span className="cloche-tile-initial" data-tone={seatToneFor(id, Boolean(isLocal))} aria-hidden="true">{initialOf(name)}</span>
            )}
            <span className="cloche-tile-caption">{caption}</span>
          </div>
        ) : null}

        {menu.length ? (
          // The speaker filmstrip wraps a tile in a "Select" control that pins on click and on Enter;
          // nothing done in the tools or their menu (a portal, so React still bubbles it) reaches it.
          <div className="cloche-tile-tools" role="group" aria-label={`Tools for ${name}`} onClick={stop} onKeyDown={stop}>
            <button ref={menuTrigger} type="button" className="cloche-tile-tool cloche-tile-menu-button" aria-label={`Options for ${name} camera`} title="More" aria-haspopup="menu" aria-expanded={menuOpen} aria-controls={menuOpen ? `tile-menu-${id}` : undefined} onClick={(event) => {
                  event.stopPropagation();
                  const rect = menuTrigger.current!.getBoundingClientRect();
                  const view = menuTrigger.current!.ownerDocument.defaultView!;
                  const height = Math.min(240, view.innerHeight - 32);
                  setMenuPosition({ top: Math.max(16, Math.min(rect.bottom + 4, view.innerHeight - height - 16)), right: Math.max(16, view.innerWidth - rect.right), height });
                  setMenuOpen(!menuOpen);
                }}>
                  <DockIcon name="more" />
                </button>
                {menuOpen ? createPortal(<div className="latch-room cloche-tile-menu-portal" onClick={stop} onKeyDown={stop} style={{ top: menuPosition.top, right: menuPosition.right, '--cloche-tile-menu-height': `${menuPosition.height}px` } as CSSProperties}><RoomMenu id={`tile-menu-${id}`} label={`Camera options for ${name}`} actions={menu} trigger={menuTrigger} onClose={() => setMenuOpen(false)} /></div>, menuTrigger.current!.ownerDocument.body) : null}
          </div>
        ) : null}

        {reactions.length ? (
          <div className="cloche-tile-reactions">
            {reactions.map(r => (
              <span key={r.key} className="cloche-tile-reaction" role="img" aria-label={`Reaction ${r.emoji}`}>
                {r.emoji}
              </span>
            ))}
          </div>
        ) : null}

        {isScreen ? <span className="cloche-tile-screen">Screen</span> : null}
      </div>
    </div>
  );
}
