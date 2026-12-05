import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, KeyboardEvent, ReactNode } from 'react';
import cameraOnMark from '@latch/cloche-ds/marks/camera-on.svg?raw';
import cameraOffMark from '@latch/cloche-ds/marks/camera-off.svg?raw';
import micOnMark from '@latch/cloche-ds/marks/speaking.svg?raw';
import micOffMark from '@latch/cloche-ds/marks/mute.svg?raw';
import knockMark from '@latch/cloche-ds/marks/knock.svg?raw';
import letInMark from '@latch/cloche-ds/marks/let-in.svg?raw';
import { Mark } from '../ds/Mark';
import type { PreJoinMedia } from './adapter';
import { usePreJoinMedia } from './preJoinMedia';
import { ROOM_NAME_MAX } from './roomName';
import { canPickSpeaker, playChime } from './preJoinSound';
import { DeviceList } from './DeviceList';
import { EffectsList, Switch } from './EffectsList';
import { HomeMark } from '../brand/HomeMark';
import { Wordmark } from '../ds/Wordmark';
import { SharePanel } from './SharePanel';
import { startGuideLine } from '../pages/guideLine';
import './legacyCall.css';
import './prejoin.css';

export interface PreJoinProps {
  role: 'host' | 'guest';
  roomId: string;
  secretText: string;
  /** The host's room name (room redesign R2) comes as `extras`, apart from the media, so it never
      reaches the call. */
  onReady: (media: PreJoinMedia, extras?: { roomName: string }) => void;
}

type Panel = 'devices' | 'effects' | null;

/** The two controls the marks folder has no file for, drawn as on the Getting ready board. */
const EFFECTS_MARK = (
  <span className="cl-mark" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" strokeWidth="2" strokeLinecap="round">
      <path d="M 21 12 A 9 9 0 1 1 3 12 A 9 9 0 1 1 21 12" stroke="currentColor" />
      <path d="M 12 3 A 9 9 0 0 0 12 21 Z" fill="currentColor" fillOpacity="0.35" stroke="none" />
      <path d="M 12 3 V 21" style={{ stroke: 'var(--cl-mark-accent, currentColor)' }} />
    </svg>
  </span>
);
const SETTINGS_MARK = (
  <span className="cl-mark" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" strokeWidth="2" strokeLinecap="round">
      <path d="M 3 12 H 21" stroke="currentColor" />
      <path d="M 17 12 A 3 3 0 1 1 11 12 A 3 3 0 1 1 17 12 Z" style={{ fill: 'var(--pj-control-bg)', stroke: 'var(--cl-mark-accent, currentColor)' }} />
    </svg>
  </span>
);

/** A round control with its caption under it. The caption repeats the state the button already
    says, so screen readers skip it. */
function Control({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="pj-control-cell">
      {children}
      <span className="pj-caption" aria-hidden="true">{caption}</span>
    </div>
  );
}

/**
 * One pre-join for host and guest (P1, P2), drawn in Cloche Lines from the "Getting ready" board
 * of the beta mockups canvas. A seat holds the preview (or, while the camera rests, the shutter
 * mark) and the name; under it four round controls: camera, mic, camera effects and settings, the
 * last two opening a panel. Beside it the words: the name field, the host's room name, then
 * Pull up a chair and Bring someone in for a host, Knock for a guest. Both give a name; either
 * way the preview's stream is handed to the call once, and nothing mounts until then. The seat's
 * outline is dashed: the line closes round a seat only once that person's key is ready, and on
 * Getting ready there is no key yet. Below 900px everything stacks in one column.
 */
export function PreJoin({ role, roomId, secretText, onReady }: PreJoinProps) {
  const media = usePreJoinMedia();
  const { status, stream, mic, camera, cameras, mics, speakers, cameraId, micId, speakerId, level, canEffects, effects, videoKey, noise } = media;
  const [name, setName] = useState('');
  const [roomName, setRoomName] = useState('');
  const [inviting, setInviting] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [chiming, setChiming] = useState(false);
  const [still, setStill] = useState(() => document.documentElement.dataset.motion === 'still');
  const pageRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const inviteRef = useRef<HTMLButtonElement>(null);
  const effectsRef = useRef<HTMLButtonElement>(null);
  const devicesRef = useRef<HTMLButtonElement>(null);
  const guest = role === 'guest';
  const ready = status === 'ready';
  const trimmed = name.trim();
  // Host and guest both give a name: a guest's goes to the host in the knock; a host's shows on
  // their own row in Who's here.
  const canGo = ready && trimmed !== '';
  const speakerChoice = canPickSpeaker();
  const steps = guest ? ['Getting ready', 'Knocking', 'The room', 'Stepped out'] : ['Getting ready', 'The room', 'Stepped out'];

  // Set again whenever the stream's video track changes (a camera switch, or the processed track
  // going in or out) so the preview picks up the new track.
  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream, videoKey]);

  const go = () => {
    if (!canGo) return;
    const handed = media.handOff();
    if (handed) {
      onReady({
        stream: handed, name: trimmed, speakerId: speakerChoice ? speakerId : '',
        cameraId, micId, effects: media.wantedEffects(), pipeline: media.livePipeline(), cameraTrack: media.liveCamera(),
      }, guest ? undefined : { roomName });
    }
  };
  const knock = (event: FormEvent) => {
    event.preventDefault();
    go();
  };
  const closeInvite = () => {
    setInviting(false);
    inviteRef.current?.focus();
  };
  const onInviteKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') closeInvite();
  };
  const togglePanel = (which: Exclude<Panel, null>) => setPanel(open => (open === which ? null : which));
  // Close hands focus back to the control that opened the panel.
  const closePanel = () => {
    (panel === 'effects' ? effectsRef : devicesRef).current?.focus();
    setPanel(null);
  };
  // Motion: the whole app's still mode (design/BRAND.md, Motion), for this visit only.
  const toggleMotion = () => {
    const next = !still;
    if (next) document.documentElement.dataset.motion = 'still';
    else delete document.documentElement.dataset.motion;
    setStill(next);
  };
  const testSound = () => {
    if (chiming) return;
    setChiming(true);
    void playChime(speakerChoice ? speakerId : '').finally(() => setChiming(false));
  };

  // The board's guide line: wordmark, seat, name, then the screen's one action (pages/guideLine.ts).
  useEffect(() => (pageRef.current ? startGuideLine(pageRef.current) : undefined), []);

  const closeButton = <button type="button" className="cl-btn cl-btn--quiet cl-btn--compact pj-close" onClick={closePanel}>Close</button>;

  return (
    // latch-prejoin is the hook the browser scripts find this screen by (scripts/*.cjs); no sheet styles it.
    <section ref={pageRef} className="pj-page latch-prejoin" data-role={role} aria-label="Before you come in">
      <header className="pj-head">
        <HomeMark className="pj-brand" aria-label="Cloche home" data-guide-start data-sx="0.134"><Wordmark /></HomeMark>
        <ol className="pj-steps" aria-label="Your way in">
          {steps.map((step, i) => (
            <li key={step} aria-current={i === 0 ? 'step' : undefined}>
              <span className="pj-step-dot" aria-hidden="true" />
              <span className="pj-step-label">{step}{i === 0 ? <span className="pj-step-of"> · step 1 of {steps.length}</span> : null}</span>
            </li>
          ))}
        </ol>
        <button type="button" className="cl-btn cl-btn--secondary cl-btn--compact pj-motion" aria-label="Motion" aria-pressed={!still} onClick={toggleMotion}>
          {still ? 'Motion off' : 'Motion on'}
        </button>
      </header>

      <form className="pj-main" data-panel={panel ?? undefined} onSubmit={knock}>
        <div className="pj-intro">
          <p className="cl-label pj-eyebrow">Getting ready</p>
          <h1 className="pj-title">A quick hello <span className="pj-accent">to your camera and mic.</span></h1>
        </div>

        <div className="pj-look">
          <figure className="cl-seat pj-seat pj-gfx pj-fx-mirror" aria-label="A small look at you" data-stop="box" data-in="top" data-out="right">
            <video
              ref={videoRef}
              className="pj-preview"
              hidden={!camera}
              autoPlay
              muted
              playsInline
              aria-label="Your camera"
            />
            {camera ? null : (
              <div className="pj-rest" role="img" aria-label="Camera resting">
                <Mark svg={cameraOffMark} size={72} />
                <span>Camera is resting</span>
              </div>
            )}
            {status === 'asking' ? <p className="pj-status" role="status">Asking for your camera and mic…</p> : null}
            <figcaption className="cl-seat__name pj-you">{trimmed || 'You'}</figcaption>
          </figure>
          <div className="pj-controls" role="group" aria-label="Camera and mic">
            <Control caption={camera ? 'Camera on' : 'Camera resting'}>
              <button type="button" className="cl-callbtn pj-control" aria-label="Camera" aria-pressed={camera} data-look={camera ? undefined : 'pressed'} disabled={!ready} onClick={() => media.setCamera(!camera)}>
                <Mark svg={camera ? cameraOnMark : cameraOffMark} />
              </button>
            </Control>
            <Control caption={mic ? 'Mic on' : 'Mic resting'}>
              <button type="button" className="cl-callbtn pj-control" aria-label="Mic" aria-pressed={mic} data-look={mic ? undefined : 'pressed'} disabled={!ready} onClick={() => media.setMic(!mic)}>
                <Mark svg={mic ? micOnMark : micOffMark} />
              </button>
            </Control>
            <Control caption="Effects">
              <button ref={effectsRef} type="button" className="cl-callbtn pj-control" aria-label="Camera effects" aria-expanded={panel === 'effects'} aria-controls="pj-effects" data-look={panel === 'effects' ? 'pressed' : undefined} onClick={() => togglePanel('effects')}>
                {EFFECTS_MARK}
              </button>
            </Control>
            <Control caption="Settings">
              <button ref={devicesRef} type="button" className="cl-callbtn pj-control" aria-label="Camera and mic settings" aria-expanded={panel === 'devices'} aria-controls="pj-devices" data-look={panel === 'devices' ? 'pressed' : undefined} onClick={() => togglePanel('devices')}>
                {SETTINGS_MARK}
              </button>
            </Control>
          </div>
        </div>

        {panel === 'devices' ? (
          <section id="pj-devices" className="pj-panel" aria-labelledby="pj-devices-title">
            <div className="pj-panel-head">
              <h2 id="pj-devices-title" className="cl-h3">Camera and mic</h2>
              {closeButton}
            </div>
            <DeviceList name="latch-prejoin-camera" label="Camera" devices={cameras} selected={cameraId} fallback="Default camera" disabled={!ready} onPick={id => media.pick('video', id).catch(() => {})} />
            <DeviceList name="latch-prejoin-mic" label="Microphone" devices={mics} selected={micId} fallback="Default microphone" disabled={!ready} onPick={id => media.pick('audio', id).catch(() => {})} />
            <div className="pj-meter" role="meter" aria-label="Mic level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}>
              <span className="pj-meter-label" aria-hidden="true">Mic level</span>
              <span className="pj-meter-line" style={{ '--pj-level': level } as CSSProperties} aria-hidden="true" />
            </div>
            <Switch label="Reduce background noise" on={noise} disabled={!ready} onToggle={() => void media.setNoise(!noise)} />
            <div className="pj-speaker">
              <DeviceList name="latch-prejoin-speaker" label="Speaker" devices={speakerChoice ? speakers : []} selected={speakerId} fallback="Default speaker" disabled={!speakerChoice} onPick={media.pickSpeaker} />
              <button type="button" className="cl-btn cl-btn--secondary cl-btn--compact pj-test" onClick={testSound}>
                <span aria-live="polite">{chiming ? 'Playing a soft chime…' : 'Test sound'}</span>
              </button>
            </div>
          </section>
        ) : null}
        {panel === 'effects' ? (
          <section id="pj-effects" className="pj-panel" aria-labelledby="pj-effects-title">
            <div className="pj-panel-head">
              <h2 id="pj-effects-title" className="cl-h3">Camera effects</h2>
              {closeButton}
            </div>
            <EffectsList effects={effects} disabled={!ready || !canEffects} onChange={next => void media.setEffects(next)} />
            <p className="pj-help">A little scene, soon.</p>
          </section>
        ) : null}

        <div className="pj-words">
          {status === 'blocked' || status === 'failed' ? (
            <div className="pj-fix" data-prejoin={status} role="alert">
              {status === 'blocked' ? (
                <>
                  <p>Your browser is blocking your camera and mic for this site.</p>
                  <p>Use the icon beside the address to allow Camera and Microphone for this site, then press Try again.</p>
                </>
              ) : (
                <p>We couldn't reach a camera or mic. Check that one is plugged in and not in use by another app.</p>
              )}
              <button type="button" className="cl-btn cl-btn--secondary cl-btn--compact" onClick={media.retry}>Try again</button>
            </div>
          ) : null}
          <div className="cl-field">
            <label className="cl-field__label" htmlFor="latch-prejoin-name">Your name</label>
            <input id="latch-prejoin-name" className="cl-input pj-gfx pj-fx-lift" data-stop="box" data-in="left" data-out="left" placeholder="Your name" autoComplete="nickname" aria-describedby="latch-prejoin-name-help" value={name} onChange={event => setName(event.target.value)} />
            <span className="cl-field__help" id="latch-prejoin-name-help">The name you actually like. It’s how the room sees you.</span>
          </div>
          {/* Room redesign R2: the host may name the room. The name rides in the invite link's
              fragment only, so the server never sees it. */}
          {guest ? null : (
            <div className="cl-field">
              <label className="cl-field__label" htmlFor="latch-prejoin-room-name">Name the room <span className="pj-optional">· optional</span></label>
              <input id="latch-prejoin-room-name" className="cl-input pj-gfx pj-fx-lift" data-stop="box" data-in="left" data-out="left" placeholder="Sunday supper" autoComplete="off" maxLength={ROOM_NAME_MAX} aria-describedby="latch-prejoin-room-name-note" value={roomName} onChange={event => setRoomName(event.target.value)} />
              <span className="cl-field__help" id="latch-prejoin-room-name-note">Only people with the link will see it.</span>
            </div>
          )}
          {guest ? (
            <div className="pj-go pj-go--guest">
              {/* The board says "Knock, knock"; the button's name stays "Knock", the word a guest acts on. */}
              <button type="submit" className="cl-btn cl-btn--primary pj-primary pj-gfx pj-fx-pop" disabled={!canGo} data-stop="end" data-in="left">
                <Mark svg={knockMark} size={22} />Knock<span aria-hidden="true">, knock</span>
              </button>
              <p className="pj-note">Once is usually enough, the host knows you’ve arrived.</p>
            </div>
          ) : (
            <div className="pj-go">
              {/* One filled button per screen: Pull up a chair. Inviting is a quiet link. */}
              <button type="submit" className="cl-btn cl-btn--primary pj-primary pj-gfx pj-fx-pop" disabled={!canGo} data-stop="end" data-in="left">Pull up a chair</button>
              <button ref={inviteRef} type="button" className="cl-btn cl-btn--quiet pj-invite" onClick={() => setInviting(true)}>
                <Mark svg={letInMark} size={20} />Bring someone in
              </button>
            </div>
          )}
          <p className="pj-later">Not quite ready? <a href="/">Come back whenever you like</a></p>
        </div>
      </form>

      {inviting ? (
        <div className="pj-invite-sheet" role="dialog" aria-label="Share this room" onKeyDown={onInviteKey}>
          <SharePanel roomId={roomId} secretText={secretText} form="prejoin" />
          <button type="button" className="cl-btn cl-btn--secondary cl-btn--compact pj-invite-close" autoFocus onClick={closeInvite}>Close</button>
        </div>
      ) : null}
      <svg className="pj-guide" data-guide-svg aria-hidden="true" width="1" height="1" fill="none">
        <path data-guide-path d="M 0 0" />
        <g data-guide-head transform="translate(-40 -40)" style={{ opacity: 0 }}>
          <circle className="pj-guide-halo" r="16" />
          <circle className="pj-guide-ring" r="8" />
          <circle className="pj-guide-dot" r="3" />
        </g>
      </svg>
    </section>
  );
}
