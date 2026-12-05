import { useEffect, useRef } from 'react';

import { DoorAccent, DoorDisc, DoorwayFrame, type DoorMarkName, type DoorTone } from '../../doorways/DoorwayFrame';

export type RecoveryKind = 'lostLine' | 'left' | 'permission' | 'full' | 'mediaFailed' | 'keyLimit' | 'incompatible' | 'removed' | 'meetingEnded' | 'hostHere' | 'roomGone';

export type RecoveryCardProps = {
  kind: RecoveryKind;
  onComeBack?: () => void;
  onHome: () => void;
};

/** `onward` is the body when there is no way back in (a host's seat ends when it leaves),
    so the card never promises a button it doesn't show. */
type Row = { title: React.ReactNode; body: string; onward: string; comeBack: boolean; chip: string; note?: string };

/** Fixed copy. The card takes no reason, error or id, so nothing technical can reach it. */
const ROWS: Record<RecoveryKind, Row> = {
  lostLine: {
    title: 'We lost the private line.',
    body: 'Come back in whenever you’re ready.',
    onward: 'Open a new room when you’re ready.',
    comeBack: true,
    chip: 'Line dropped',
  },
  left: {
    // The goodbye card: the one serif accent the room allows (design/BRAND.md, Type).
    title: (
      <>
        The room’s quiet <DoorAccent>now.</DoorAccent>
      </>
    ),
    body: 'Thanks for being here. Come back in whenever you like.',
    onward: 'Thanks for being here. Open a new room whenever you like.',
    comeBack: true,
    chip: 'Lights still on',
  },
  permission: {
    title: 'We can’t reach your camera or mic.',
    body: 'Allow them in your browser settings, then come back in.',
    onward: 'Allow them in your browser settings, then open a new room.',
    comeBack: true,
    chip: 'Waiting on your browser',
  },
  full: {
    title: 'This room is full right now.',
    body: 'Try again in a little while, or open a room of your own.',
    onward: 'Try again in a little while, or open a room of your own.',
    comeBack: false,
    chip: 'Every seat taken',
  },
  mediaFailed: {
    title: 'We couldn’t start your camera or mic.',
    body: 'Come back in to try again.',
    onward: 'Open a new room when you’re ready.',
    comeBack: true,
    chip: 'Camera and mic didn’t start',
  },
  // P-0a M4. The card wording is the contract's user-visible text (media v2 contract section 2);
  // the technical reason stays in logs and worker messages. There is no automatic reset, refresh
  // or new prefix, so the way on is a fresh admission.
  keyLimit: {
    title: 'This call needs a fresh start.',
    body: 'We changed the locks, just to be safe. Come on back in, it’s getting interesting.',
    onward: 'We changed the locks, just to be safe. Open a new room whenever you’re ready.',
    comeBack: true,
    chip: 'Needs a fresh start',
  },
  // Mixed builds: one side runs media v2 and the other does not. Coming back with the same
  // build fails the same way, so no Come back in button.
  incompatible: {
    title: 'This room is on a different version.',
    body: 'We did some minor renovations while you were away. Reload the page, or ask the host for the keys to a new room.',
    onward: 'We did some minor renovations while you were away. Reload the page, or ask the host for the keys to a new room.',
    comeBack: false,
    chip: 'Mixed versions',
  },
  // Slice 4: a moderator's endings. Neither offers Come back in: the host decided.
  removed: {
    title: 'The host removed you from the room.',
    body: 'Your keys for this room are gone from this device.',
    onward: 'Your keys for this room are gone from this device.',
    comeBack: false,
    chip: 'Removed by host',
  },
  meetingEnded: {
    title: 'The host ended the meeting.',
    body: 'Thanks for being here. Your keys for this room are gone from this device.',
    onward: 'Thanks for being here. Your keys for this room are gone from this device.',
    comeBack: false,
    chip: 'Meeting ended',
  },
  // Host reclaim: the host link was opened while the host is in the room on another tab or
  // device, or after the room closed. Neither has a way back in from here.
  hostHere: {
    title: 'You’re already hosting this room.',
    body: 'Your host link is open in another tab or on another device. Carry on there.',
    onward: 'Your host link is open in another tab or on another device. Carry on there.',
    comeBack: false,
    chip: 'Host already here',
  },
  roomGone: {
    title: 'This room has closed.',
    body: 'Everyone left, and the room went with them. Open a new room whenever you like.',
    onward: 'Everyone left, and the room went with them. Open a new room whenever you like.',
    comeBack: false,
    chip: 'Room closed',
  },
};

type Art = { mark: DoorMarkName; tone: DoorTone; label: string };
const REST: Art = { mark: 'rest', tone: 'cream', label: 'A line at rest' };
const COVER: Art = { mark: 'cloche', tone: 'limoncello', label: 'The Cloche cover, set down on its plate' };
/** Each card's disc, from the doorway boards: a line at rest while something can be fixed, the
    cover on its plate when the room is over, a closed door when there is no seat. */
const ART: Partial<Record<RecoveryKind, Art>> = {
  left: { mark: 'leave', tone: 'pistachio', label: 'A line going out the other side of the door' },
  full: { mark: 'door', tone: 'limoncello', label: 'A door, every seat behind it taken' },
  removed: { mark: 'door', tone: 'chocolate', label: 'A door, closed behind you' },
  meetingEnded: COVER,
  roomGone: COVER,
  hostHere: { mark: 'key', tone: 'mousse', label: 'A small key, cut for this room only' },
};

/** The ways a call ends, on the doorway page in Lines (the beta mockups' Recovery board). The title
    takes the focus when the card arrives, so a screen reader lands on the sentence rather than on
    the first button. */
export function RecoveryCard({ kind, onComeBack, onHome }: RecoveryCardProps) {
  const row = ROWS[kind] ?? ROWS.lostLine;
  const back = row.comeBack && onComeBack;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, [kind]);
  return (
    <DoorwayFrame
      as="div"
      kind={`recovery-${kind}`}
      chip={row.chip}
      title={row.title}
      titleRef={title}
      lede={<span className="latch-recovery-body">{back ? row.body : row.onward}</span>}
      art={<DoorDisc {...(ART[kind] ?? REST)} />}
      panel={
        <>
          <div className="door-actions">
            {back ? (
              <button type="button" className="cl-btn cl-btn--primary door-cta" onClick={onComeBack}>
                Come back in
              </button>
            ) : null}
            <button type="button" className={`cl-btn ${back ? 'cl-btn--quiet' : 'cl-btn--primary'} door-cta`} onClick={onHome}>
              Home
            </button>
          </div>
          {row.note ? <p className="door-note">{row.note}</p> : null}
        </>
      }
    />
  );
}
