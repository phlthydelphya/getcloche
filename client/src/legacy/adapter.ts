import type { Bytes } from '../admission/encoding';
import type { RecoveryKind, Security } from '../meeting/room';
import type { Effects, Pipeline } from './cameraEffects';

/** What the guest flow reports back to the React shell (Slice C, spec 1.6, 3.4). */
export interface GuestStateUpdate {
  phase: 'gate' | 'flow';
  reason?: string;
  message?: string;
  label?: string;
}

/**
 * S in memory, the admission module, and the way back to the gate. The module
 * travels as a value so `app.js` never imports TypeScript at runtime; this is
 * the only channel by which the legacy client learns any admission logic.
 */
export interface GuestInvite {
  secret: Bytes;
  admission: typeof import('../admission');
  onState?: (update: GuestStateUpdate) => void;
  invite?: { inviteId: string; inviteSecret: string };
}

/**
 * What the creating tab hands down on its first mount: S, the admission
 * module, and the creator token it presents on its first `/ws` to become
 * host (3.1). The creator never knocks, so there is no gate to return to.
 */
export interface HostInvite {
  secret: Bytes;
  admission: typeof import('../admission');
  creatorToken: string;
}

export type Invite = GuestInvite | HostInvite;

export type KnockAnswer = 'letIn' | 'notNow' | 'deny';

/** Active invite credentials issued by signaling server. */
export interface ActiveInvite {
  inviteId: string;
  inviteSecret: string;
}

export type InviteStatus = 'idle' | 'active' | 'rotating' | 'revoking' | 'revoked' | 'error';

export type InviteListener = (
  invite: ActiveInvite | null,
  status: InviteStatus,
  error: string | null,
) => void;

/**
 * What the call publishes to the room (CALL-01). States and the names guests
 * knocked with only: no reason, key or address ever travels in it.
 */
export interface CallView {
  role: 'host' | 'guest' | null;
  /** The host, or a guest in the group (F-a). */
  canInvite: boolean;
  security: Security;
  epoch: number | null;
  /** Visible encryption v1: this epoch's room code; null until keys are in place, or with no code. */
  verify?: { epoch: number; code: string } | null;
  /** The host's latest ask to compare codes; `fromHost` is false on the host's own ask. */
  verifyAsk?: { seq: number; fromHost: boolean } | null;
  ended: RecoveryKind | null;
  /** null until there is a local track to toggle. */
  mic: boolean | null;
  camera: boolean | null;
  /** Slice 4: `role` is who may moderate, as the server last said; absent in older views. */
  /** `camera` and `mic` are what another member said of them (absent until it has said); never set on your own row. */
  people: { id: string; name?: string; isYou: boolean; role?: 'host' | 'cohost' | 'guest'; camera?: boolean; mic?: boolean }[];
  /** The host's (or a co-host's, Slice 5) waiting room; always empty for a guest. */
  waiting: { key: string; name: string; busy: boolean; retry?: string; returning?: boolean }[];
  /** The share control's state; null while this member can't share. Absent before the first publish. */
  share?: {
    pending: boolean;
    notes: string[];
    sharing: boolean;
    withoutSound: string | null;
    windowLine: string | null;
    notice: string | null;
    refused: string | null;
    /** The input the share's sound comes from; '' (or absent) for the shared tab's or window's own. */
    soundId?: string;
    /** Slice 6: a moderator turned guest screen share off and this member is a guest. */
    blocked?: boolean;
  } | null;
  /**
   * UX-03: remote video that is showing, one entry per stream. `id` is the
   * member's clientId, or `<clientId>.share` for a screen share.
   */
  tiles?: { id: string; stream: MediaStream }[];
  /** Active remote shares in a pooled call, even when no video slot is assigned. */
  remoteShareIds?: readonly string[];
  /** UX-03: remote audio of each occupied member, same ids as `tiles`; read only to find who is speaking. */
  audioTiles?: { id: string; stream: MediaStream }[];
  localStream?: MediaStream | null;
  /** This member's own screen share, video only and muted, while it shares; null otherwise. */
  localShare?: MediaStream | null;
  /** UX-01 §2: the spotlight set the server holds, with its seq; null until the server has said. */
  spotlight?: { ids: string[]; seq: number } | null;
  /** UX-01 §3: the room-wide toggle and this member's own grant; null until the server has said. */
  multiPin?: { all: boolean; granted: boolean } | null;
  /** UX-01 §3 (6b): the host's grant list, as the server told it; null unless this client is host. */
  grants?: string[] | null;
  /** Slice 4: this member is a co-host (never true for the host itself). */
  cohost?: boolean;
  /** Host reclaim: this tab opened the host link while people were in the group without the
      host, so it stays outside the group and may only end the meeting or leave it running. */
  hostPass?: boolean;
  /** Slice 4: the host locked the room to new knocks. */
  locked?: boolean;
  /** Slice 6: a moderator turned guest screen share off for the room. */
  guestShareDisabled?: boolean;
  /** Slice 6: a moderator turned guest chat off for the room; hands and reactions still go. */
  guestChatDisabled?: boolean;
  /** Slice 4: a brief notice such as "Muted by host"; null when none. */
  notice?: string | null;
  /** UI Pass 2: a guest's knock is out and unanswered, with the status line the guest sees
      (waiting, still waiting, or a host's "Not now"); null otherwise. */
  knock?: { note: string } | null;
}

/** UX-04: what the legacy session tells the chat bridge. `data` is MLS-opened plaintext. The sender
    comes from MLS (identity and signature key), never from the server's envelope. */
export type LegacyChatEvent =
  | {
      type: 'received';
      data: Uint8Array;
      /** Slice 6: `textOff` is a guest sender while guest chat is off; their text is dropped. */
      from: { clientId: string; signatureKey: Uint8Array; rosterName?: string; isHost: boolean; textOff?: boolean };
    }
  | { type: 'delivered'; ref: number; crossed: boolean }
  | { type: 'refused'; ref: number; reason: 'size' | 'rate'; retryAfterMs: number }
  /** Direct chats: one message opened in the pair group with `from.clientId`; the sender is the MLS one. */
  | {
      type: 'direct-received';
      data: Uint8Array;
      from: { clientId: string; signatureKey: Uint8Array; rosterName?: string; isHost: boolean; textOff?: boolean };
    }
  /** Direct chats: one of our direct sends did not go out, named by its ref. */
  | { type: 'direct-refused'; ref: number; reason: 'size' | 'rate' | 'gone' | 'off' | 'offline' }
  | { type: 'reset' };

export type LegacyChatSend = (bytes: Uint8Array) => { ok: true; ref: number } | { ok: false; reason: string };
/** Direct chats: seal bytes for one member only, making the pair first if need be. */
export type LegacyDirectSend = (peerId: string, bytes: Uint8Array) => { ok: true; ref: number } | { ok: false; reason: string };

/** What the pre-join hands the call: its live stream, the name typed there (a guest's goes in
    the knock) and the speaker chosen there ('' for the system default). Slice 1: also the camera
    and mic in use, the camera effects chosen there, and the camera itself, which with an effect
    on sits behind the stream's processed track (its pipeline rides along, so the call goes on
    updating it); the call's device switching and effects start from these. */
export interface PreJoinMedia {
  stream: MediaStream;
  name: string;
  speakerId?: string;
  cameraId?: string;
  micId?: string;
  effects?: Effects;
  pipeline?: Pipeline | null;
  cameraTrack?: MediaStreamTrack | null;
}

export interface LegacyApi {
  join(roomId: string): Promise<void>;
  leave(): void;
  bindControls(): void;
  attachView(view: ((view: CallView) => void) | null): void;
  setMic(on: boolean): void;
  setCamera(on: boolean): void;
  replaceLocalTrack?: (kind: 'audio' | 'video', track: MediaStreamTrack) => Promise<boolean>;
  stepOut(): void;
  answerKnock(key: string, answer: KnockAnswer): void;
  attachGuest?: (invite: GuestInvite) => void;
  attachHost?: (invite: HostInvite) => void;
  attachMedia?: (media: PreJoinMedia | null) => void;
  rotateInvite?: () => void;
  revokeAllInvites?: () => void;
  spotlight?: (clientId: string, on: boolean) => void;
  clearSpotlight?: () => void;
  setMultiPinAll?: (enabled: boolean) => void;
  grantMultiPin?: (clientId: string, enabled: boolean) => void;
  activeInvite?: ActiveInvite | null;
  getActiveInvite?: () => ActiveInvite | null;
  setActiveInvite?: (invite: ActiveInvite | null) => void;
  attachChat?: (listener: ((event: LegacyChatEvent) => void) | null) => void;
  sendChat?: LegacyChatSend;
  sendDirect?: LegacyDirectSend;
  muteParticipant?: (clientId: string) => void;
  muteAll?: () => void;
  removeParticipant?: (clientId: string) => void;
  sendToWaiting?: (clientId: string) => void;
  setCohost?: (clientId: string, on: boolean) => void;
  lockRoom?: (on: boolean) => void;
  endMeeting?: () => void;
  askVerify?: () => unknown;
  admitAll?: () => void;
  shareScreen?: () => Promise<void> | void;
  stopSharing?: () => void;
  setShareSound?: (deviceId: string) => unknown;
  setGuestShareDisabled?: (on: boolean) => void;
  setGuestChatDisabled?: (on: boolean) => void;
  setVisibleTiles?: (ids: readonly string[], hints?: VisibleTileHints) => void;
}

/** A pooled bridge height per featured tile id and one for every other visible tile. */
export interface VisibleTileHints {
  heights: Record<string, number>;
  other: number;
}

export interface LegacyHandle {
  ready: Promise<void>;
  unmount(): void;
  setMic(on: boolean): void;
  setCamera(on: boolean): void;
  /** Slice 1: puts a new camera or mic track on the call's sender; false when it could not. */
  replaceLocalTrack?(kind: 'audio' | 'video', track: MediaStreamTrack): Promise<boolean>;
  stepOut(): void;
  answerKnock(key: string, answer: KnockAnswer): void;
  rotateInvite?(): void;
  revokeAllInvites?(): void;
  spotlight?(clientId: string, on: boolean): void;
  clearSpotlight?(): void;
  setMultiPinAll?(enabled: boolean): void;
  grantMultiPin?(clientId: string, enabled: boolean): void;
  sendChat?: LegacyChatSend;
  sendDirect?: LegacyDirectSend;
  /** Slice 4 moderation; the server refuses anyone without the role. */
  muteParticipant?(clientId: string): void;
  muteAll?(): void;
  removeParticipant?(clientId: string): void;
  /** Send to waiting room: the guest leaves and knocks again, for a moderator to let back in. */
  sendToWaiting?(clientId: string): void;
  setCohost?(clientId: string, on: boolean): void;
  lockRoom?(on: boolean): void;
  endMeeting?(): void;
  /** Visible encryption v1: the host asks everyone to compare the room code. */
  askVerify?(): void;
  /** Slice 5: the host lets everyone listed in; a co-host asks the host to. */
  admitAll?(): void;
  /** Slice 6: screen share from the dock; the click must call shareScreen directly (the picker needs the gesture). */
  shareScreen?(): void;
  stopSharing?(): void;
  /** Where the share's sound comes from: an input's deviceId, or '' for the shared tab's own. */
  setShareSound?(deviceId: string): void;
  /** Slice 6: the host and co-hosts turn guest screen share and guest chat off (true) or back on. */
  setGuestShareDisabled?(on: boolean): void;
  setGuestChatDisabled?(on: boolean): void;
  /** Slice 7: the remote tiles on show (stage first); a pooled call asks the bridge for these. */
  setVisibleTiles?(ids: readonly string[], hints?: VisibleTileHints): void;
}

let activeInviteState: ActiveInvite | null = null;
let inviteStatusState: InviteStatus = 'idle';
let inviteErrorState: string | null = null;
const listeners = new Set<InviteListener>();

function notifyListeners() {
  for (const listener of listeners) {
    try {
      listener(activeInviteState, inviteStatusState, inviteErrorState);
    } catch {}
  }
}

export function getActiveInvite(): ActiveInvite | null {
  const legacy = (globalThis as { __latchLegacy?: LegacyApi }).__latchLegacy;
  if (legacy && legacy.activeInvite !== undefined) return legacy.activeInvite;
  return activeInviteState;
}

export function setActiveInvite(invite: ActiveInvite | null): void {
  activeInviteState = invite;
  inviteStatusState = invite ? 'active' : 'revoked';
  inviteErrorState = null;
  const legacy = (globalThis as { __latchLegacy?: LegacyApi }).__latchLegacy;
  if (legacy) legacy.activeInvite = invite;
  notifyListeners();
}

export function getInviteStatus(): InviteStatus {
  return inviteStatusState;
}

export function getInviteError(): string | null {
  return inviteErrorState;
}

export function setInviteStatus(status: InviteStatus, error: string | null = null): void {
  inviteStatusState = status;
  inviteErrorState = error;
  notifyListeners();
}

export function subscribeInvite(listener: InviteListener): () => void {
  listeners.add(listener);
  try {
    listener(getActiveInvite(), inviteStatusState, inviteErrorState);
  } catch {}
  return () => {
    listeners.delete(listener);
  };
}

export function rotateInvite(): void {
  setInviteStatus('rotating', null);
  const api = (globalThis as { __latchLegacy?: LegacyApi }).__latchLegacy;
  try {
    if (api?.rotateInvite) {
      api.rotateInvite();
    } else {
      throw new Error('rotateInvite not available on legacy client');
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    setInviteStatus('error', message);
  }
}

export function revokeAllInvites(): void {
  setInviteStatus('revoking', null);
  const api = (globalThis as { __latchLegacy?: LegacyApi }).__latchLegacy;
  try {
    if (api?.revokeAllInvites) {
      api.revokeAllInvites();
    } else {
      throw new Error('revokeAllInvites not available on legacy client');
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    setInviteStatus('error', message);
  }
}

// Expose on globalThis so SharePanel can locate them even if adapter is partially mocked
if (typeof globalThis !== 'undefined') {
  (globalThis as any).__latchInvite = {
    getActiveInvite,
    setActiveInvite,
    getInviteStatus,
    getInviteError,
    setInviteStatus,
    subscribeInvite,
    rotateInvite,
    revokeAllInvites,
  };
}

export function isSignalingWebSocketUrl(url: string | URL): boolean {
  try {
    const raw = typeof url === 'string' ? url : url.toString();
    const base = typeof window !== 'undefined' && window.location ? window.location.href : 'http://localhost';
    const parsed = new URL(raw, base);
    if (parsed.pathname !== '/ws') return false;
    if (typeof window !== 'undefined' && window.location && window.location.host) {
      if (parsed.host && parsed.host !== window.location.host) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

let wsInstalled = false;

export function installWebSocketInterceptor(): void {
  if (typeof window === 'undefined' || !window.WebSocket || wsInstalled) return;
  wsInstalled = true;

  const NativeWebSocket = window.WebSocket;

  class InterceptedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);

      if (!isSignalingWebSocketUrl(url)) {
        return;
      }

      this.addEventListener('message', (event: MessageEvent) => {
        if (typeof event.data !== 'string') return;
        let msg: { type?: string; invite?: { inviteId?: string; inviteSecret?: string } };
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        // invite-rotated: a removal minted a fresh invite on the server, for the
        // host and the co-hosts. Inside the host's own Rotate, that one still
        // finishes the rotation.
        const rotated = msg.type === 'invite-rotated';
        if ((msg.type === 'invite-created' || rotated) && msg.invite && msg.invite.inviteId && msg.invite.inviteSecret) {
          activeInviteState = {
            inviteId: msg.invite.inviteId,
            inviteSecret: msg.invite.inviteSecret,
          };
          if (!rotated || inviteStatusState !== 'rotating') inviteStatusState = 'active';
          inviteErrorState = null;
          const legacy = (globalThis as { __latchLegacy?: LegacyApi }).__latchLegacy;
          if (legacy) legacy.activeInvite = activeInviteState;
          notifyListeners();
        } else if (msg.type === 'invite-revoked') {
          if (inviteStatusState !== 'rotating') {
            activeInviteState = null;
            inviteStatusState = 'revoked';
            inviteErrorState = null;
            const legacy = (globalThis as { __latchLegacy?: LegacyApi }).__latchLegacy;
            if (legacy) legacy.activeInvite = null;
            notifyListeners();
          }
        }
      });
    }
  }

  Object.defineProperty(InterceptedWebSocket, 'CONNECTING', { value: NativeWebSocket.CONNECTING });
  Object.defineProperty(InterceptedWebSocket, 'OPEN', { value: NativeWebSocket.OPEN });
  Object.defineProperty(InterceptedWebSocket, 'CLOSING', { value: NativeWebSocket.CLOSING });
  Object.defineProperty(InterceptedWebSocket, 'CLOSED', { value: NativeWebSocket.CLOSED });

  window.WebSocket = InterceptedWebSocket as unknown as typeof WebSocket;
}

if (typeof window !== 'undefined' && window.WebSocket) {
  installWebSocketInterceptor();
}

async function defaultLoad(): Promise<LegacyApi> {
  // @ts-expect-error legacy vanilla module ships without types
  await import('../../app.js');
  const api = (globalThis as { __latchLegacy?: LegacyApi }).__latchLegacy;
  if (!api) throw new Error('legacy call client failed to initialise');
  return api;
}

// The pill and Step out (#leave) belong to the room around this markup; the
// hidden bar only carries what app.js still reads and toggles. #log is app.js's
// raw connection log: kept for smoke diagnostics, never shown or announced.
export const LEGACY_MARKUP = `
<div id="bar" hidden>
  <input id="room" readonly autocomplete="off" aria-label="Room">
  <button id="join" class="btn" type="button">Join</button>
</div>
<div id="status" role="status" aria-live="polite"></div>
<div id="grid"></div>
<pre id="log" hidden></pre>`;

/** How long a view waits for a frame before a timer delivers it: a hidden page gets no frames. */
export const VIEW_BACKSTOP_MS = 100;

/**
 * Slice 8 Finding 6: hands the shell only the latest view, at most once a frame. app.js
 * publishes on every signaling message, track and first frame, so a full room letting
 * someone in publishes dozens of views at once. Some publishes come from inside React's
 * own effects (the layout's setVisibleTiles), and each update scheduled there counts
 * toward React's nested-update limit (error #185). Waiting for the frame takes every
 * publish out of React's commit.
 */
function frameViews(deliver: (view: CallView) => void) {
  let pending: CallView | null = null;
  let frame: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
    frame = null;
    timer = null;
  };
  const flush = () => {
    stop();
    const view = pending;
    pending = null;
    if (view) deliver(view);
  };
  return {
    push(view: CallView) {
      const waiting = pending !== null;
      pending = view;
      if (waiting) return;
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(flush);
      timer = setTimeout(flush, VIEW_BACKSTOP_MS);
    },
    /** Drops a view not yet delivered; nothing reaches the shell after unmount. */
    cancel() {
      stop();
      pending = null;
    },
  };
}

/**
 * Owns the legacy call client's lifecycle: it renders the controls the client
 * expects, wires them once the module is loaded, and on unmount or pagehide
 * ends the session (which stops tracks, closes sockets, terminates the worker
 * and wipes keys inside app.js).
 */
export function mountLegacyCall(
  container: HTMLElement,
  opts: {
    roomId: string;
    invite?: Invite;
    onView?: (view: CallView) => void;
    /** Slice 3: chat, hands and reactions from the session; detached and reset on unmount. */
    onChat?: (event: LegacyChatEvent) => void;
    media?: PreJoinMedia;
    load?: () => Promise<LegacyApi>;
    win?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  },
): LegacyHandle {
  installWebSocketInterceptor();
  const win = opts.win ?? window;
  let disposed = false;
  let api: LegacyApi | null = null;

  container.innerHTML = LEGACY_MARKUP;
  (container.querySelector('#room') as HTMLInputElement).value = opts.roomId;

  const onPageHide = () => api?.leave();
  win.addEventListener('pagehide', onPageHide);
  const views = opts.onView ? frameViews(opts.onView) : null;

  const ready = (opts.load ?? defaultLoad)().then(loaded => {
    if (disposed) return;
    api = loaded;
    api.attachView(views ? views.push : null);
    // A host invite presents the creator token; a guest invite knocks. One
    // mount carries exactly one of them.
    if (opts.invite && 'creatorToken' in opts.invite) api.attachHost?.(opts.invite);
    else if (opts.invite && api.attachGuest) api.attachGuest(opts.invite);
    // The pre-join's stream and name (C1); each mount replaces the last one's.
    api.attachMedia?.(opts.media ?? null);
    // Before bindControls: the session's own reset at its start reaches this listener.
    api.attachChat?.(opts.onChat ?? null);
    api.bindControls();
  });

  return {
    ready,
    setMic: on => api?.setMic(on),
    setCamera: on => api?.setCamera(on),
    replaceLocalTrack: async (kind, track) => {
      if (api?.replaceLocalTrack) return api.replaceLocalTrack(kind, track);
      track.stop();
      return false;
    },
    stepOut: () => api?.stepOut(),
    answerKnock: (key, answer) => api?.answerKnock(key, answer),
    rotateInvite: () => rotateInvite(),
    revokeAllInvites: () => revokeAllInvites(),
    spotlight: (clientId, on) => api?.spotlight?.(clientId, on),
    clearSpotlight: () => api?.clearSpotlight?.(),
    setMultiPinAll: (enabled) => api?.setMultiPinAll?.(enabled),
    grantMultiPin: (clientId, enabled) => api?.grantMultiPin?.(clientId, enabled),
    sendChat: bytes => api?.sendChat?.(bytes) ?? { ok: false, reason: 'not-ready' },
    sendDirect: (peerId, bytes) => api?.sendDirect?.(peerId, bytes) ?? { ok: false, reason: 'not-ready' },
    muteParticipant: clientId => api?.muteParticipant?.(clientId),
    muteAll: () => api?.muteAll?.(),
    removeParticipant: clientId => api?.removeParticipant?.(clientId),
    sendToWaiting: clientId => api?.sendToWaiting?.(clientId),
    setCohost: (clientId, on) => api?.setCohost?.(clientId, on),
    lockRoom: on => api?.lockRoom?.(on),
    endMeeting: () => api?.endMeeting?.(),
    askVerify: () => void api?.askVerify?.(),
    admitAll: () => api?.admitAll?.(),
    shareScreen: () => void api?.shareScreen?.(),
    stopSharing: () => api?.stopSharing?.(),
    setShareSound: deviceId => void api?.setShareSound?.(deviceId),
    setGuestShareDisabled: on => api?.setGuestShareDisabled?.(on),
    setGuestChatDisabled: on => api?.setGuestChatDisabled?.(on),
    setVisibleTiles: (ids, hints) => api?.setVisibleTiles?.(ids, hints),
    unmount() {
      if (disposed) return;
      disposed = true;
      win.removeEventListener('pagehide', onPageHide);
      api?.attachView(null);
      views?.cancel();
      api?.attachChat?.(null);
      opts.onChat?.({ type: 'reset' }); // this call's chat dies with the mount
      api?.leave();
      api = null;
      container.replaceChildren();
    },
  };
}
