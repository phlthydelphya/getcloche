import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import cameraOnMark from '@latch/cloche-ds/marks/camera-on.svg?raw';
import cameraOffMark from '@latch/cloche-ds/marks/camera-off.svg?raw';
import micOnMark from '@latch/cloche-ds/marks/speaking.svg?raw';
import micOffMark from '@latch/cloche-ds/marks/mute.svg?raw';
import { Mark } from '../ds/Mark';
import { transitionAllowed } from '../motion';
import { DoorAccent, DoorwayFrame } from './DoorwayFrame';

export type WaitingDoorProps = {
  /** The name the guest knocked with; empty when they gave none. */
  name: string;
  /** The status line the call keeps (waiting, still waiting, or a host's "Not now"). */
  note: string;
  /** The guest's own camera, from the pre-join; null when there is none. */
  stream: MediaStream | null;
  /** The call's mic and camera state; null while there is nothing to toggle. */
  mic: boolean | null;
  camera: boolean | null;
  onMic?(on: boolean): void;
  onCamera?(on: boolean): void;
  /** Leaves the door: the call steps out and the quiet-room card follows. */
  onStepAway(): void;
};

/** "m:ss" since the knock went out. */
export function formatWait(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function hasLiveVideo(stream: MediaStream | null): boolean {
  return !!stream?.getVideoTracks?.().some(track => track.readyState === 'live' && track.enabled);
}

/** Only the live room renders this component. A refusal, an ending or stepping out removes
    the entire doorway. Keeping the lift state here lets the mounted room carry on untouched. */
export function WaitingDoorTransition({ note, onAdmitted, ...props }: Omit<WaitingDoorProps, 'note'> & {
  note: string | null;
  onAdmitted(): void;
}) {
  const [lastNote, setLastNote] = useState(note);
  const lifting = note === null && lastNote !== null && transitionAllowed();
  useLayoutEffect(() => {
    if (note !== null) {
      setLastNote(note);
      return;
    }
    if (lastNote === null) return;
    onAdmitted();
    if (!lifting) {
      setLastNote(null);
      return;
    }
    // The 320 ms lift starts at paint. Allow time for the room's first paint before
    // this backstop releases a sheet whose animationend never arrives.
    const timer = window.setTimeout(() => setLastNote(null), 1000);
    return () => window.clearTimeout(timer);
  }, [note, lastNote, lifting, onAdmitted]);

  if (note !== null) return <WaitingDoor {...props} note={note} />;
  if (lifting) return <WaitingDoor {...props} note={lastNote} onLiftEnd={() => setLastNote(null)} />;
  return null;
}

/** Doorway 1d (UI Pass 2): what a guest sees from the knock until the host answers. It covers
    the mounted room, which stays inert behind it, so the call keeps its socket and status line
    while the guest waits. The title takes the focus when the screen arrives. */
export function WaitingDoor({ name, note, stream, mic, camera, onMic, onCamera, onStepAway, onLiftEnd }: WaitingDoorProps & { onLiftEnd?: () => void }) {
  const overlay = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [elapsed, setElapsed] = useState(0);
  const showVideo = camera !== false && hasLiveVideo(stream);

  const lifting = !!onLiftEnd;
  useLayoutEffect(() => {
    if (lifting) return;
    title.current?.focus();
    if (!transitionAllowed()) return;
    // The knock taps the wait box twice, where the banner it once tapped stood.
    const banner = overlay.current?.querySelector<HTMLElement>('.door-wait');
    if (!banner?.animate) return;
    // StrictMode can replay a mount before paint. Only the committed knock reaches this frame.
    let taps: Animation | undefined;
    const frame = requestAnimationFrame(() => {
      taps = banner.animate(
        [{ transform: 'translateY(0)' }, { transform: 'translateY(2px)' }, { transform: 'translateY(0)' }],
        { duration: 90, iterations: 2, easing: 'cubic-bezier(.2,.7,.2,1)' },
      );
    });
    return () => { cancelAnimationFrame(frame); taps?.cancel(); };
  }, [lifting]);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setElapsed((Date.now() - started) / 1000), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const el = video.current;
    if (!el || !showVideo) return;
    el.srcObject = stream;
    return () => { el.srcObject = null; };
  }, [stream, showVideo]);

  const shown = name.trim();
  return (
    <div className="door-overlay" ref={overlay} role="dialog" aria-modal={!lifting || undefined} aria-labelledby="door-waiting-title"
      inert={lifting || undefined} aria-hidden={lifting || undefined}
      onAnimationEnd={event => {
        if (event.target === event.currentTarget && event.animationName === 'waiting-sheet-lift') onLiftEnd?.();
      }}>
      <DoorwayFrame
        as="div"
        guide
        onHome={onStepAway}
        kind="waiting"
        chip="At the door"
        title={<>You’ve knocked. <DoorAccent>Pull up a chair.</DoorAccent></>}
        titleId="door-waiting-title"
        titleRef={title}
        lede={<>One knock is plenty.<br />The host will hear it.</>}
        art={
          <>
            <figure className="cl-seat door-seat" aria-label="You, while you wait" data-stop="box" data-in="top" data-out="right">
              {showVideo ? (
                <video ref={video} autoPlay muted playsInline aria-label="Your camera" />
              ) : (
                <div className="door-rest">
                  <Mark svg={cameraOffMark} size={72} />
                  <span>Camera is resting</span>
                </div>
              )}
              <figcaption className="cl-seat__name">{shown || 'You'}</figcaption>
            </figure>
            {mic !== null || camera !== null ? (
              <>
                <p className="door-preview-note">You can adjust these while you wait.</p>
                <div className="door-controls" role="group" aria-label="Camera and mic">
                  {camera !== null ? (
                    <span className="door-control-cell">
                      <button type="button" className="cl-callbtn door-control" aria-label="Camera" aria-pressed={camera} data-look={camera ? undefined : 'pressed'} onClick={() => onCamera?.(!camera)}>
                        <Mark svg={camera ? cameraOnMark : cameraOffMark} size={24} />
                      </button>
                      <span className="door-control-caption" aria-hidden="true">{camera ? 'Camera on' : 'Camera resting'}</span>
                    </span>
                  ) : null}
                  {mic !== null ? (
                    <span className="door-control-cell">
                      <button type="button" className="cl-callbtn door-control" aria-label="Mic" aria-pressed={mic} data-look={mic ? undefined : 'pressed'} onClick={() => onMic?.(!mic)}>
                        <Mark svg={mic ? micOnMark : micOffMark} size={24} />
                      </button>
                      <span className="door-control-caption" aria-hidden="true">{mic ? 'Mic on' : 'Mic resting'}</span>
                    </span>
                  ) : null}
                </div>
              </>
            ) : null}
          </>
        }
        panel={
          <>
            <div className="door-wait" data-stop="end" data-in="left">
              <div className="door-wait-row">
                <span className="door-pulse" aria-hidden="true" />
                <span>Waiting at the door</span>
                <span className="door-timer" role="timer" aria-live="off">{formatWait(elapsed)}</span>
              </div>
              <p className="door-wait-note" role="status">{note}</p>
              {shown ? (
                <p className="door-seen">
                  <span className="door-seen-label">The host sees you as</span>
                  <strong className="door-seen-name">{shown}</strong>
                </p>
              ) : null}
            </div>
            <div className="door-actions">
              <button type="button" className="cl-btn cl-btn--quiet" onClick={onStepAway}>Step away from the door</button>
            </div>
          </>
        }
      />
    </div>
  );
}
