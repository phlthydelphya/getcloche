import { handleLegacyChatEvent } from '../meeting/chat/chatBridge';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import * as admission from '../admission';
import type { Bytes } from '../admission/encoding';
import { validatePasswordGate } from '../admission/guest';
import { formatRoomSecret } from '../admission/secret';
import { GUEST_FLOW_ENABLED } from '../admission/switch';
import '../brand/brand.css';
import '../meeting/room/room.css';
import { OfflineLayout } from '../layouts/OfflineLayout';
import { RecoveryCard, useRoomPanels } from '../meeting/room';
import { takeCreatorToken } from '../routes/createRoom';
import {
  mountLegacyCall,
  type CallView,
  type GuestInvite,
  type GuestStateUpdate,
  type HostInvite,
  type LegacyHandle,
  type PreJoinMedia,
} from './adapter';
import { PasswordDoor } from '../doorways/PasswordDoor';
import { WaitingDoorTransition } from '../doorways/WaitingDoor';
import { HostPassDoor } from '../doorways/HostPassDoor';
import { EndingDoor, type Ending } from '../doorways/EndingDoor';
import { consumeInviteFragment } from './fragment';
import { cleanRoomName, hostLinkFor, splitFragment } from './roomName';
import { LegacyRoom } from './LegacyRoom';
import { PreJoin } from './PreJoin';

type GatePhase = 'reading' | 'prompt' | 'error' | 'ready' | 'notice';

const QUIET: CallView = {
  role: null, security: 'securing', epoch: null, ended: null, mic: null, camera: null, people: [], waiting: [], canInvite: false,
};

/**
 * Switch off: exactly the `83322af` path — consume the fragment so S leaves
 * the URL, discard it, mount the legacy call. Switch on: the 2.3 gate runs
 * first, S is held in memory and handed to the legacy client through
 * `mountLegacyCall`, and a guest sent back to the gate (1.6, 3.4) lands here
 * again with the outcome string. The creating tab is recognized by the
 * remembered creator token and mounts as host (3.1); everyone else knocks.
 */
const ENDINGS: Partial<Record<NonNullable<CallView['ended']>, Ending>> = { left: 'left', removed: 'removed', meetingEnded: 'ended' };

export default function LegacyCallRoute({ roomId }: { roomId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const focusRoom = useCallback(() => {
    ref.current?.closest('.latch-room')?.querySelector<HTMLElement>('.latch-room-heading')?.focus({ preventScroll: true });
  }, []);
  const [failed, setFailed] = useState(false);
  const secretRef = useRef<Bytes | null>(null);
  const inviteCredentialRef = useRef<{ inviteId: string; inviteSecret: string } | null>(null);
  const [phase, setPhase] = useState<GatePhase>('reading');
  const [notice, setNotice] = useState<GuestStateUpdate | null>(null);
  const [attempt, setAttempt] = useState('');
  const [secretText, setSecretText] = useState<string | null>(null);
  // Room redesign R2: the room's name, from the link's fragment or typed by the host. Memory only.
  const [roomName, setRoomName] = useState('');
  // The single-use creator take, resolved once per room. The ref survives
  // StrictMode's mount-unmount-mount on the same fiber, so the first mount's
  // teardown cannot make the token look absent to the mount that follows it.
  const hostRef = useRef<{ roomId: string; token: string | null } | null>(null);
  // Host reclaim: the host pass from a host link's #fragment, held in memory only, like S.
  const linkHostRef = useRef<string | null>(null);
  const [role, setRole] = useState<'host' | 'guest' | null>(null);
  // What the pre-join handed over at Start or Knock; the call mounts only with it.
  const [ready, setReady] = useState<PreJoinMedia | null>(null);
  const [view, setView] = useState<CallView>(QUIET);
  const handleRef = useRef<LegacyHandle | null>(null);
  const panels = useRoomPanels();
  // An ending takes the call down; the card replaces the room.
  const live = phase === 'ready' && view.ended === null && ready !== null;

  // The creator take happens once, when the gate passes, so the pre-join knows
  // host from guest (E22). Leaving 'ready' drops the hand-off: the way back in
  // shows the pre-join again and asks for fresh media (E32).
  useLayoutEffect(() => {
    if (phase !== 'ready') {
      setReady(null);
      return;
    }
    if (hostRef.current === null || hostRef.current.roomId !== roomId) {
      hostRef.current = { roomId, token: takeCreatorToken(roomId) ?? linkHostRef.current };
    }
    setRole(hostRef.current.token !== null ? 'host' : 'guest');
  }, [phase, roomId]);

  useEffect(() => {
    const { gate, name, host } = splitFragment(consumeInviteFragment());
    setRoomName(name);
    linkHostRef.current = host;
    const verdict = validatePasswordGate(gate);
    if (verdict.type === 'proceed') {
      secretRef.current = verdict.secret;
      inviteCredentialRef.current = verdict.invite ?? null;
      setSecretText(formatRoomSecret(verdict.secret));
      setPhase('ready');
    } else {
      secretRef.current = null;
      inviteCredentialRef.current = null;
      setSecretText(null);
      setPhase(verdict.type === 'error' ? 'error' : 'prompt');
    }
  }, [roomId]);

  useEffect(() => {
    if (!live || !secretRef.current || !hostRef.current || !ready) return;
    const token = hostRef.current.token;
    const invite: GuestInvite | HostInvite =
      token !== null
        ? { secret: secretRef.current, admission, creatorToken: token }
        : {
            secret: secretRef.current,
            admission,
            ...(inviteCredentialRef.current ? { invite: inviteCredentialRef.current } : {}),
            onState: update => {
              if (update.phase === 'gate') {
                setNotice(update);
                setView(QUIET);
                setPhase('notice');
              }
            },
          };
    const handle = mountLegacyCall(ref.current!, {
      roomId,
      invite,
      onView: setView,
      onChat: handleLegacyChatEvent,
      media: ready,
    });
    handleRef.current = handle;
    handle.ready.catch(() => setFailed(true));
    return () => {
      handleRef.current = null;
      handle.unmount();
    };
  }, [roomId, live, ready]);

  const comeBack = useCallback(() => {
    setView(QUIET);
    setNotice(null);
    setAttempt('');
    setPhase('prompt');
  }, []);

  const submit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const verdict = validatePasswordGate(attempt);
      if (verdict.type === 'proceed') {
        secretRef.current = verdict.secret;
        inviteCredentialRef.current = verdict.invite ?? null;
        setSecretText(formatRoomSecret(verdict.secret));
        setNotice(null);
        setPhase('ready');
      } else {
        setPhase('error');
      }
    },
    [attempt],
  );

  if (failed) {
    return (
      <OfflineLayout
        kind="call-not-started"
        chip="Not started"
        title="The call couldn't start"
        lede="Reload to try again."
        onRetry={() => location.reload()}
      />
    );
  }

  if (phase !== 'ready') {
    // Doorways 1b and 1c (UI Pass 2). A notice without a message reads as the plain prompt.
    const door = phase === 'notice' ? (notice?.message ? 'notice' : 'prompt') : phase === 'error' ? 'error' : 'prompt';
    return <PasswordDoor phase={door} notice={notice} value={attempt} onChange={setAttempt} onSubmit={submit} />;
  }
  if (view.ended !== null) {
    // A host's seat ends when it leaves, so only a guest is offered the way back in. The three
    // endings of a call have their own doorway page (1f); the faults keep the recovery card.
    const ending = ENDINGS[view.ended];
    if (ending) return <EndingDoor ending={ending} roomId={roomId} host={view.role === 'host'} onComeBack={view.role === 'guest' ? comeBack : undefined} />;
    return (
      <RecoveryCard
        kind={view.ended}
        onComeBack={view.role === 'guest' ? comeBack : undefined}
        onHome={() => location.assign('/')}
      />
    );
  }

  if (ready === null) {
    return role && secretText !== null ? <PreJoin
        role={role}
        roomId={roomId}
        secretText={secretText}
        onReady={(media, extras) => {
          if (role === 'host' && extras?.roomName !== undefined) setRoomName(cleanRoomName(extras.roomName));
          setReady(media);
        }}
      /> : null;
  }

  // Doorway 1d (UI Pass 2): while a guest's knock is unanswered the waiting screen covers the
  // room, which stays mounted (its socket carries the knock) but inert behind it.
  const knock = view.knock ?? null;
  // Host reclaim: the host's own link, built on demand from what this tab already holds in memory.
  const hostPass = role === 'host' ? hostRef.current?.token ?? null : null;
  const hostLink = hostPass && secretText !== null ? hostLinkFor(location.origin, roomId, secretText, hostPass, roomName) : null;
  const passOnly = view.hostPass === true;
  return (
    <>
      <div className="door-behind" inert={knock !== null || passOnly || undefined}>
        <LegacyRoom roomId={roomId} view={view} secretText={secretText} roomName={roomName} panels={panels} callRef={ref} call={handleRef} selfName={ready.name} speakerId={ready.speakerId} media={ready} hostLink={hostLink} />
      </div>
      {passOnly ? (
        <HostPassDoor onEndMeeting={() => handleRef.current?.endMeeting?.()} onLeave={() => handleRef.current?.stepOut()} />
      ) : null}
      {!passOnly ? (
        <WaitingDoorTransition
          name={ready.name}
          note={knock?.note ?? null}
          onAdmitted={focusRoom}
          stream={view.localStream ?? ready.stream}
          mic={view.mic}
          camera={view.camera}
          onMic={on => handleRef.current?.setMic(on)}
          onCamera={on => handleRef.current?.setCamera(on)}
          onStepAway={() => handleRef.current?.stepOut()}
        />
      ) : null}
    </>
  );
}
