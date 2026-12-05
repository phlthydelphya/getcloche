import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/styles/shell.css';
import '../src/styles/cloche.css';
import { formatRoomSecret, generateRoomSecret } from '../src/admission';
import { LEGACY_MARKUP, setActiveInvite, type CallView, type LegacyHandle } from '../src/legacy/adapter';
import { LegacyRoom } from '../src/legacy/LegacyRoom';
import { PreJoin } from '../src/legacy/PreJoin';
import { useRoomPanels } from '../src/meeting/room';
import { PaperDefs } from '../src/ds';
import { useLayoutStore } from '../src/meeting/layout/layoutStore';

const q = new URLSearchParams(location.search);
const state = q.get('state') ?? 'host';
const tiles = Number(q.get('tiles') ?? '1');
document.documentElement.dataset.latchTheme = q.get('edition') ?? 'consumer';

// `waiting=N` puts N guests in the host's waiting room, for looking at the waiting list (UI Pass 4).
const WAITING = Number(q.get('waiting') ?? '0');
// `tiles=N` puts N people in the room, you first; the third has their camera off, so the still-life
// shows (room redesign R5). `speaker=<id>` marks the active speaker (R4). Ids: h, g, p3, p4, ...
const GUESTS = ['Grace', 'Ines', 'Rafa', 'June', 'Theo', 'Sam', 'Ada', 'Hal'];
const PEOPLE: CallView['people'] = [
  { id: 'h', name: 'Host', isYou: true, role: 'host' },
  ...Array.from({ length: Math.max(1, tiles) - 1 }, (_, i) => ({
    id: i === 0 ? 'g' : `p${i + 2}`, name: GUESTS[i % GUESTS.length], isYou: false, role: 'guest' as const,
  })),
];

// A 1280x720 camera stand-in that keeps producing frames.
function camera(): MediaStream {
  const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
  const g = canvas.getContext('2d')!;
  setInterval(() => { g.fillStyle = '#556b5f'; g.fillRect(0, 0, 1280, 720); }, 200);
  return canvas.captureStream(5);
}
// Where canvas.captureStream is missing (webkit 26.0 on Windows, A5b probe-a5b-webkit-media.out), or with
// camera=poster, each video shows a 1280x720 poster of the same colour instead of a live stream
// (latch pm ruling A5b-WEBKIT-MEDIA). The browser check names the mode it measured.
const POSTER = q.get('camera') === 'poster' || typeof HTMLCanvasElement.prototype.captureStream !== 'function';
document.documentElement.dataset.roomFitCamera = POSTER ? 'poster' : 'stream';
function posterUrl(): string {
  const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#556b5f'; g.fillRect(0, 0, 1280, 720);
  return canvas.toDataURL();
}
const POSTER_URL = POSTER ? posterUrl() : '';
// Where captureStream is missing there is no stream to hand the layout, so every camera rests.
const STREAMS = new Map(POSTER ? [] : PEOPLE.filter((_, i) => i !== 2).map(person => [person.id, camera()]));
// `share=N` (1 or 2): the first N guests share a screen, so the screen share view opens; `focus=gallery`
// opens it swapped, the people on the stage and the share in its corner card.
const SHARES = POSTER ? [] : PEOPLE.filter(person => !person.isYou).slice(0, Number(q.get('share') ?? '0'))
  .map(person => ({ id: `${person.id}.share`, stream: camera() }));
const HOST: CallView = {
  // With `speaker=` your mic is off, so the call's own level meter never takes the stage back.
  role: 'host', security: 'verified', epoch: 3, ended: null, mic: !q.get('speaker'), camera: STREAMS.has('h'),
  people: PEOPLE,
  waiting: Array.from({ length: WAITING }, (_, i) => ({ key: `w${i}`, name: `Guest ${i + 1}`, busy: false })),
  canInvite: true,
  // The app offers Share screen wherever it can share (app.js shareView), so the dock is at its widest.
  share: { pending: false, notes: [], sharing: false, withoutSound: null, windowLine: null, notice: null, refused: null },
  localStream: STREAMS.get('h') ?? null,
  tiles: [
    ...PEOPLE.filter(person => !person.isYou && STREAMS.has(person.id)).map(person => ({ id: person.id, stream: STREAMS.get(person.id)! })),
    ...SHARES,
  ],
};
function button(label: string, className = 'btn'): HTMLButtonElement {
  return Object.assign(document.createElement('button'), { type: 'button', className, textContent: label });
}

function Fixture() {
  const panels = useRoomPanels();
  const callRef = useRef<HTMLDivElement>(null);
  const call = useRef<LegacyHandle | null>(null);
  useEffect(() => {
    const el = callRef.current!;
    el.innerHTML = LEGACY_MARKUP;
    el.querySelector('#log')!.textContent = 'media key installed (epoch 3)\n'.repeat(200);
    // The videos are the layout's (HOST.localStream, HOST.tiles), as in the app; #grid stays empty.
    const speaker = q.get('speaker');
    if (speaker) useLayoutStore.getState().setActiveSpeaker(speaker, 0);
    if (q.get('focus') === 'gallery') useLayoutStore.getState().setStageFocus('gallery');
    if (state === 'knocks') {
      for (let i = 0; i < 6; i++) {
        const row = document.createElement('div');
        row.className = 'host-knock';
        const label = Object.assign(document.createElement('span'), { textContent: `Guest ${i + 1} is waiting` });
        row.append(label, button('Let in'), button('Not now', 'btn btn-quiet'), button('Deny', 'btn btn-quiet'));
        document.getElementById('notices')!.append(row);
      }
    }
    const panel = q.get('panel');
    if (panel === 'invite' || panel === 'people') panels.open(panel);
    const videos = [...document.querySelectorAll('video')];
    // A video with only a poster never loads metadata; wait for the poster image instead.
    Promise.all(POSTER ? [Object.assign(new Image(), { src: POSTER_URL }).decode()]
      : videos.map(v => new Promise(r => (v.readyState >= 1 ? r(null) : v.addEventListener('loadedmetadata', r, { once: true })))))
      .then(() => { (window as unknown as { __roomFitReady: boolean }).__roomFitReady = true; });
  }, []);
  return (
    <LegacyRoom
      roomId="fit-check"
      view={HOST}
      secretText={formatRoomSecret(generateRoomSecret())}
      roomName={q.get('name') ?? ''}
      selfName={q.get('self') ?? undefined}
      panels={panels}
      callRef={callRef}
      call={call}
    />
  );
}

// The guest state is the real pre-join (C1); `prejoin-host` shows the host's (room redesign R2, looked at only). Chromium's camera and mic come from the fake-media flags the
// check launches with; the page is ready once the preview has a frame size or the fix steps show.
function GuestPreJoin() {
  useEffect(() => {
    const ready = () => { (window as unknown as { __roomFitReady: boolean }).__roomFitReady = true; };
    const preview = document.querySelector<HTMLVideoElement>('.latch-prejoin-preview')!;
    if (preview.readyState >= 1) ready();
    else preview.addEventListener('loadedmetadata', ready, { once: true });
    const fix = new MutationObserver(() => { if (document.querySelector('[data-prejoin]')) ready(); });
    fix.observe(document.body, { subtree: true, childList: true });
    return () => fix.disconnect();
  }, []);
  return <PreJoin role={state === 'prejoin-host' ? 'host' : 'guest'} roomId="fit-check" secretText={formatRoomSecret(generateRoomSecret())} onReady={() => {}} />;
}

setActiveInvite({ inviteId: 'fit-check', inviteSecret: 'x'.repeat(43) });
// The paper-cutout filters, as main.tsx mounts them for the app (UI Pass 4), so the fixture shows torn edges.
createRoot(document.getElementById('root')!).render(<><PaperDefs />{state === 'guest' || state === 'prejoin-host' ? <GuestPreJoin /> : <Fixture />}</>);
