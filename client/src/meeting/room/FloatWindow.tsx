import { createPortal } from 'react-dom';
import { DockIcon, Well } from './CallDock';
import { pictureInPictureApi, useRoomWindow } from './roomWindow';
import { VideoTile } from '../layout/VideoTile';
import type { LayoutFeed } from '../layout/MeetingLayoutBridge';
import type { LayoutParticipantTile } from '../layout/types';

// COPY: owner
const FLOAT_TITLE = 'Room';
// COPY: owner
const BACK_LABEL = 'Back to the room';

/** The float window's size when it opens, in CSS pixels: three placemats and the controls. */
const FLOAT_SIZE = { width: 360, height: 240 };
/** The most placemats the float window shows at once. */
export const FLOAT_MAX_TILES = 3;

/** True where the browser can float a window over other apps (Document Picture-in-Picture). */
export const canFloat = () => pictureInPictureApi() !== null;

/**
 * The tiles the float window takes from the room (owner, 2026-12-03: what floats is not shown in
 * the room as well). While someone else shares, their share (the one the room would stage) and
 * the person speaking beside it; otherwise the people, the active speaker first, then the room's
 * order. With nobody else here, your own picture. Your own share never floats.
 */
export function floatTiles(
  feed: LayoutFeed,
  activeSpeakerId: string | null,
  shareChoice: string | null = null,
  max = FLOAT_MAX_TILES,
): LayoutParticipantTile[] {
  const others = feed.tiles.filter(tile => !tile.isLocal);
  const share = others.find(tile => tile.isScreen && tile.id === shareChoice)
    ?? feed.screens.find(tile => !tile.isLocal)
    ?? others.find(tile => tile.isScreen);
  const people = others.filter(tile => !tile.isScreen);
  const speaker = people.findIndex(tile => tile.id === activeSpeakerId);
  if (speaker > 0) people.unshift(...people.splice(speaker, 1));
  if (share) return [share, ...people.slice(0, 1)];
  if (people.length > 0) return people.slice(0, max);
  const self = feed.tiles.find(tile => tile.isLocal && !tile.isScreen);
  return self ? [self] : [];
}

/** The room's feed without what the float window took. A floated stage share gives the stage to
    the next share, if there is one. */
export function withoutFloated(feed: LayoutFeed, floated: readonly LayoutParticipantTile[]): LayoutFeed {
  if (floated.length === 0) return feed;
  const away = new Set(floated.map(tile => tile.id));
  const tiles = feed.tiles.filter(tile => !away.has(tile.id));
  const kept = feed.screens.filter(tile => !away.has(tile.id));
  const screens = kept.length > 0 ? kept : tiles.filter(tile => tile.isScreen).slice(0, 1);
  return { tiles, screens, screen: screens[0] ?? null };
}

/** What the room tells the bridge to send while tiles float: the floated ones first, so they
    always get video within the pooled budget, then the room's own on-show list. */
export function withFloatedFirst(shownIds: readonly string[], floated: readonly LayoutParticipantTile[]): readonly string[] {
  if (floated.length === 0) return shownIds;
  const away = floated.map(tile => tile.id);
  return [...away, ...shownIds.filter(id => !away.includes(id))];
}

/** The float window (MW-1): one at a time, opened only from a click. */
export function useFloatWindow() {
  const host = useRoomWindow({ title: FLOAT_TITLE, mountClass: 'cloche-float-mount', shellClass: 'cloche-float-window' });
  const toggle = () => {
    if (host.isOpen()) host.close();
    else void host.openPictureInPicture(FLOAT_SIZE);
  };
  return { ...host, toggle };
}

export type FloatWindowProps = {
  host: ReturnType<typeof useFloatWindow>;
  /** The tiles the window shows (floatTiles); the room leaves them out of its own stage. */
  tiles: readonly LayoutParticipantTile[];
  mic: boolean;
  camera: boolean;
  micDisabled?: boolean;
  cameraDisabled?: boolean;
  onToggleMic: () => void;
  onToggleCamera: () => void;
};

/**
 * A small window over other apps that takes part of the stage with it: the people (or a share
 * and its speaker) on their placemats, the gold foil on whoever is speaking, and Mic, Camera and
 * Back to the room. It renders from the room's own React tree into the window, so it follows the
 * layout store with nothing to sync. Its videos are the tiles' own video-only streams; the
 * call's audio stays in the room tab.
 */
export function FloatWindow({ host, tiles, mic, camera, micDisabled, cameraDisabled, onToggleMic, onToggleCamera }: FloatWindowProps) {
  const people = host.open ? tiles : [];
  const back = () => {
    window.focus();
    host.close();
  };
  const toggle = (key: 'mic' | 'camera', label: string, on: boolean, disabled: boolean | undefined, onToggle: () => void) => (
    <button
      type="button"
      className={`latch-dock-button latch-dock-button--${key}${on ? '' : ' latch-dock-button--resting'}`}
      aria-pressed={on}
      disabled={disabled}
      aria-label={label}
      data-tip={label}
      onClick={onToggle}
    >
      <Well><DockIcon name={on ? key : `${key}-slashed`} /></Well>
    </button>
  );
  return (
    <div className="cloche-float-anchor" hidden ref={host.attach}>
      {host.open ? createPortal(
        <div className="cloche-float">
          <div className="cloche-float-mat" data-count={people.length} data-share={people[0]?.isScreen || undefined}>
            {people.map(tile => (
              <div key={tile.id} className="cloche-gallery-cell" data-screen={tile.isScreen || undefined}>
                <VideoTile {...tile} plain />
              </div>
            ))}
          </div>
          <div className="latch-dock cloche-float-dock" data-icons="true">
            <div className="latch-dock-bar" role="group" aria-label="Call controls">
              {toggle('mic', 'Mic', mic, micDisabled, onToggleMic)}
              {toggle('camera', 'Camera', camera, cameraDisabled, onToggleCamera)}
              <button type="button" className="latch-dock-button latch-dock-button--back" aria-label={BACK_LABEL} data-tip={BACK_LABEL} onClick={back}>
                <Well>
                  {/* Back to the room: the let-in mark, the line coming back through the door. */}
                  <DockIcon name="back" />
                </Well>
              </button>
            </div>
          </div>
        </div>,
        host.mount,
      ) : null}
    </div>
  );
}
