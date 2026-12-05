// Slice 8 Finding 6 probe: one guest's room tab on React's development build, fed the
// way app.js feeds it in a pooled call while 45-60 people are let in. A fake call plays
// app.js (publish, setVisibleTiles, onPageMap) and the server (per-member page-maps
// held 120 ms, slot moves, rotating talkers). Nothing here touches the network.
import { Component, StrictMode, createRef, useEffect, useLayoutEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '../../../client/src/styles/shell.css';
import '../../../client/src/styles/cloche.css';
import { mountLegacyCall, type CallView, type LegacyApi, type LegacyHandle } from '../../../client/src/legacy/adapter';
import { WaitingDoorTransition } from '../../../client/src/doorways/WaitingDoor';
import { LegacyRoom } from '../../../client/src/legacy/LegacyRoom';
import { useRoomPanels } from '../../../client/src/meeting/room';

const q = new URLSearchParams(location.search);
const num = (key: string, fallback: number) => (q.has(key) ? Number(q.get(key)) : fallback);
const PEOPLE = num('people', 60); // remote members admitted, one by one
const JOIN_MS = num('join', 150); // one admission every JOIN_MS
const TALK_MS = num('talk', 900); // the talkers change every TALK_MS
const HOLD_MS = num('hold', 15000); // churn on after the last admission
const NET_MS = num('net', 40); // one-way signaling delay, jittered 0.5x-2x
const STRICT = q.get('strict') === '1';
// grow: the probe is in from the start and PEOPLE are let in after it.
// newcomer: PEOPLE are already in; the probe knocks, is let in, and gets the whole room at once.
const MODE = q.get('mode') ?? 'grow';
const LATER = num('later', 10); // newcomer: people let in after the probe
const LOUD = num('loud', 2); // how many of the latest talkers are audible (the harness has everyone talk)
const VIDEO_MIDS = 9; // POOL_CAMERA_SOURCES; the bridge forwards one page of cameras
const AUDIO_MIDS = 8; // pooled audio talkers
const PAGE_MAP_PUBLISH_MS = 100; // app.js
const SERVER_HOLD_MS = 120; // page_fifty.go: leading map, then the latest at the window's end

type Stats = {
  publishes: number; pageMaps: number; asks: number; joins: number; commits: number;
  done: boolean; errors: string[]; nested: () => number;
};
const stats: Stats = {
  publishes: 0, pageMaps: 0, asks: 0, joins: 0, commits: 0, done: false, errors: [],
  nested: () => (globalThis as { __latchNested?: number }).__latchNested ?? 0,
};
(globalThis as { __burst?: Stats }).__burst = stats;
if (q.has('trace')) (globalThis as { __latchTraceFrom?: number }).__latchTraceFrom = Number(q.get('trace'));

const jitter = (ms: number) => ms * (0.5 + Math.random() * 1.5);
const pick = <T,>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];

// One canvas stream per pooled video mid, as the bridge's rewritten SSRCs keep one track per mid.
function canvasStream(label: string): MediaStream {
  const canvas = Object.assign(document.createElement('canvas'), { width: 64, height: 48 });
  const ctx = canvas.getContext('2d')!;
  const paint = () => { ctx.fillStyle = `hsl(${(performance.now() / 20) % 360} 60% 50%)`; ctx.fillRect(0, 0, 64, 48); ctx.fillText(label, 4, 24); };
  paint(); setInterval(paint, 200);
  return canvas.captureStream(5);
}

const audio = new AudioContext();
function toneStream(): { stream: MediaStream; gain: GainNode } {
  const osc = audio.createOscillator(); const gain = audio.createGain(); const out = audio.createMediaStreamDestination();
  osc.frequency.value = 180 + Math.random() * 200; gain.gain.value = 0; osc.connect(gain).connect(out); osc.start();
  return { stream: out.stream, gain };
}

const videoMids = Array.from({ length: VIDEO_MIDS }, (_, i) => `r${i}v`);
const audioMids = Array.from({ length: AUDIO_MIDS }, (_, i) => `r${i}a`);
const videoStreams = new Map(videoMids.map(mid => [mid, canvasStream(mid)]));
const audioStreams = new Map(audioMids.map(mid => [mid, toneStream()]));
const localStream = canvasStream('me');

// --- app.js's side ---------------------------------------------------------------------
const app = {
  members: [] as string[],
  camera: new Map<string, boolean>(),
  epoch: 1,
  pageMap: new Map<string, string>(), // mid -> clientId, as the last page-map said
  asked: null as Set<string> | null,
  publishTimer: null as ReturnType<typeof setTimeout> | null,
  onView: null as ((view: CallView) => void) | null,
  inGroup: MODE !== 'newcomer',
  // app.js state.remoteTiles + shownVideo: a mid's tile counts once its track arrived, and a
  // video mid once its element showed a frame.
  tracks: new Set<string>(MODE === 'newcomer' ? [] : [...videoMids, ...audioMids]),
  framed: new Set<string>(MODE === 'newcomer' ? [] : videoMids),
};

function publish() {
  stats.publishes += 1;
  const tiles = videoMids
    .filter(mid => app.tracks.has(mid) && app.framed.has(mid))
    .map(mid => ({ mid, id: app.pageMap.get(mid) }))
    .filter((t): t is { mid: string; id: string } => !!t.id && (app.asked === null || app.asked.has(t.id)))
    .map(t => ({ id: t.id, stream: videoStreams.get(t.mid)! }));
  const audioTiles = audioMids
    .filter(mid => app.tracks.has(mid))
    .map(mid => ({ id: app.pageMap.get(mid), stream: audioStreams.get(mid)!.stream }))
    .filter((t): t is { id: string; stream: MediaStream } => !!t.id);
  const members = app.inGroup ? app.members : [];
  app.onView?.({
    role: 'guest', canInvite: app.inGroup, security: app.inGroup ? 'verified' : 'securing', epoch: app.inGroup ? app.epoch : null, ended: null,
    mic: true, camera: true,
    people: [{ id: 'me', name: 'Probe', isYou: true },
      ...members.map(id => ({ id, name: id, isYou: false, role: 'guest' as const, ...(app.camera.has(id) ? { camera: app.camera.get(id) } : {}) }))],
    waiting: [], share: null, tiles: app.inGroup ? tiles : [], audioTiles: app.inGroup ? audioTiles : [], localStream,
    remoteShareIds: [], localShare: null,
    spotlight: { ids: [], seq: 1 }, multiPin: { all: true, granted: false }, grants: null,
    cohost: false, locked: false, guestShareDisabled: false, guestChatDisabled: false, notice: null,
    knock: app.inGroup ? null : { note: 'Waiting for the host' }, hostPass: false,
  });
}

function onPageMap(map: Map<string, string>) {
  stats.pageMaps += 1;
  app.pageMap = map;
  if (app.publishTimer) return;
  app.publishTimer = setTimeout(() => { app.publishTimer = null; publish(); }, PAGE_MAP_PUBLISH_MS);
}

// app.js setVisibleTiles: the first nine cameras become the ask; a changed ask publishes at once.
function setVisibleTiles(ids: readonly string[]) {
  stats.asks += 1;
  const cameras: string[] = [];
  for (const id of ids) if (!id.endsWith('.share') && id !== 'me' && !cameras.includes(id)) cameras.push(id);
  const asked = new Set(cameras.slice(0, VIDEO_MIDS));
  const before = app.asked;
  app.asked = asked;
  server.ask = [...asked];
  server.dirty();
  if (!before || before.size !== asked.size || [...asked].some(id => !before.has(id))) publish();
}

// --- the server's side -----------------------------------------------------------------
const server = {
  ask: [] as string[],
  talkers: [] as string[], // most recent first; the audio pool holds the last AUDIO_MIDS
  slots: new Map<string, string>(), // mid -> clientId for this receiver
  windowOpen: false,
  trailing: false,
  dirty() {
    if (this.windowOpen) { this.trailing = true; return; }
    this.windowOpen = true;
    this.send();
    setTimeout(() => { this.windowOpen = false; if (this.trailing) { this.trailing = false; this.dirty(); } }, SERVER_HOLD_MS);
  },
  // Keeps a member on its mid while it stays wanted; frees the rest for newcomers.
  assign(mids: readonly string[], wanted: readonly string[]) {
    const keep = new Set(wanted);
    for (const mid of mids) if (!keep.has(this.slots.get(mid) ?? '')) this.slots.delete(mid);
    const placed = new Set(mids.map(mid => this.slots.get(mid)).filter(Boolean));
    const free = mids.filter(mid => !this.slots.has(mid));
    for (const id of wanted) if (!placed.has(id) && free.length) this.slots.set(free.shift()!, id);
  },
  send() {
    const present = new Set(app.members);
    this.assign(videoMids, this.ask.filter(id => present.has(id)));
    this.assign(audioMids, this.talkers.filter(id => present.has(id)).slice(0, AUDIO_MIDS));
    const map = new Map(this.slots);
    for (const [mid, tone] of audioStreams) tone.gain.gain.value = this.talkers.slice(0, LOUD).includes(map.get(mid) ?? '') ? 0.6 : 0;
    setTimeout(() => wsMessage(() => onPageMap(map)), jitter(NET_MS));
  },
};

// Admission: the member joins the roster, the MLS commit moves the epoch, and its camera
// state arrives a little later. Each is its own message, as on the wire.
function admit(n: number) {
  const id = `P${String(n).padStart(2, '0')}`;
  setTimeout(() => wsMessage(() => { app.members.push(id); stats.joins += 1; publish(); server.dirty(); }), jitter(NET_MS));
  setTimeout(() => wsMessage(() => { app.epoch += 1; publish(); }), jitter(NET_MS) + 30);
  setTimeout(() => wsMessage(() => { app.camera.set(id, true); publish(); }), jitter(NET_MS) + 250 + Math.random() * 500);
}

function rotateTalkers() {
  if (app.members.length === 0) return;
  const next = pick(app.members);
  server.talkers = [next, ...server.talkers.filter(id => id !== next)];
  server.dirty();
}

// The probe is let in to a full room: the Welcome brings the roster, then each member's
// camera state, the pooled tracks, the first page-map and the first frames, as separate
// messages and events in quick succession.
// app.js handles signaling messages one at a time on a promise chain. While one awaits (the
// Welcome's MLS work), the next ones queue; once it resolves they run back to back in microtasks.
const WELCOME_MS = num('welcome', 300);
let messages = Promise.resolve();
const wsMessage = (handle: () => void | Promise<void>) => { messages = messages.then(handle); };

function letProbeIn() {
  wsMessage(async () => { await new Promise(r => setTimeout(r, WELCOME_MS)); app.inGroup = true; app.epoch += 1; stats.joins += 1; publish(); });
  let at = 0;
  for (const id of app.members) { at += Math.random() * 3; setTimeout(() => wsMessage(() => { app.camera.set(id, true); publish(); }), at); }
  // Track events and first frames come from the peer connection and the video elements, not the chain.
  for (const mid of [...videoMids, ...audioMids]) { at += Math.random() * 6; setTimeout(() => { app.tracks.add(mid); publish(); }, at); }
  server.ask = app.members.slice(0, VIDEO_MIDS);
  server.dirty();
  for (const mid of videoMids) setTimeout(() => { app.framed.add(mid); publish(); }, 150 + Math.random() * 500);
}

function start() {
  const talk = setInterval(rotateTalkers, TALK_MS);
  if (MODE === 'newcomer') {
    for (let n = 1; n <= PEOPLE; n += 1) app.members.push(`P${String(n).padStart(2, '0')}`);
    server.talkers = app.members.slice(0, 3);
    setTimeout(letProbeIn, 1500);
    for (let n = 1; n <= LATER; n += 1) setTimeout(() => admit(PEOPLE + n), 1500 + n * JOIN_MS * 4);
    setTimeout(() => { clearInterval(talk); stats.done = true; }, 1500 + LATER * JOIN_MS * 4 + HOLD_MS);
    return;
  }
  for (let n = 1; n <= PEOPLE; n += 1) setTimeout(() => admit(n), n * JOIN_MS);
  setTimeout(() => { clearInterval(talk); stats.done = true; }, PEOPLE * JOIN_MS + HOLD_MS);
}

// --- the page --------------------------------------------------------------------------
// The fake app.js behind the real adapter, so views reach React the way mountLegacyCall
// hands them over. direct=1 skips the adapter: every publish calls setView at once.
const DIRECT = q.get('direct') === '1';
const fakeApi = {
  join: async () => {}, leave() {}, bindControls() {}, setMic() {}, setCamera() {}, stepOut() {}, answerKnock() {},
  attachView(view: ((v: CallView) => void) | null) { app.onView = view; },
  setVisibleTiles,
} as unknown as LegacyApi;

const noop = () => {};
const QUIET: CallView = { role: null, security: 'securing', epoch: null, ended: null, mic: null, camera: null, people: [], waiting: [], canInvite: false };

function Room() {
  const [view, setView] = useState<CallView>(QUIET);
  const panels = useRoomPanels();
  const [callRef] = useState(() => createRef<HTMLDivElement>());
  const [call] = useState(() => ({ current: null as LegacyHandle | null }));
  useEffect(() => {
    if (DIRECT) {
      call.current = { ...fakeApi, ready: Promise.resolve(), unmount() {} } as unknown as LegacyHandle;
      app.onView = setView;
      publish(); start();
      return () => { app.onView = null; };
    }
    const handle = mountLegacyCall(callRef.current!, { roomId: 'burst', onView: setView, load: async () => fakeApi });
    call.current = handle;
    void handle.ready.then(() => { publish(); start(); });
    return () => handle.unmount();
  }, [call, callRef]);
  useEffect(() => { stats.commits += 1; });
  const knock = view.knock ?? null;
  // As LegacyCallRoute renders a live call: the room stays mounted behind the waiting screen.
  return (
    <>
      <div ref={callRef} hidden />
      <div className="door-behind" inert={knock !== null || undefined}>
        <LegacyRoom roomId="burst" view={view} secretText={null} panels={panels} callRef={callRef} call={call} selfName="Probe" />
      </div>
      <WaitingDoorTransition name="Probe" note={knock?.note ?? null} onAdmitted={noop} stream={view.localStream ?? null}
        mic={view.mic} camera={view.camera} onMic={noop} onCamera={noop} onStepAway={noop} />
    </>
  );
}

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    stats.errors.push(`${error.message}\n${error.stack ?? ''}\ncomponentStack:${info.componentStack ?? ''}`);
  }
  render() { return this.state.error ? <p id="burst-crashed">crashed: {this.state.error.message}</p> : this.props.children; }
}

// selftest=1: a deliberate layout-effect loop, to prove the counter and the trace see one.
function Loop() {
  const [n, setN] = useState(0);
  useLayoutEffect(() => { if (n < 60) setN(n + 1); else stats.done = true; }, [n]);
  return <p>{n}</p>;
}

const tree = <Boundary>{q.get('selftest') === '1' ? <Loop /> : <Room />}</Boundary>;
createRoot(document.getElementById('root')!, {
  onUncaughtError: (error, info) => stats.errors.push(`uncaught ${String(error)}\n${(error as Error)?.stack ?? ''}\ncomponentStack:${info.componentStack ?? ''}`),
}).render(STRICT ? <StrictMode>{tree}</StrictMode> : tree);
