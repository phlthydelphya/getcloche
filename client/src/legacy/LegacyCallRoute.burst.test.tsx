import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

// Slice 8 Finding 6 (React #185, "Maximum update depth exceeded", seen in a tab let into a
// room of 30-45 at the 60-person rung). A guest is let into a full pooled room and 15 more
// people follow at once. The call here plays app.js: one publish per message, a page-map
// held 120 ms (scaled down), and setVisibleTiles publishing at once when the ask changes,
// which happens inside React's passive effects. React's development build is patched
// (scripts/slice8/burst/nested-patch.mjs) so the test reads React's own nested-update
// count; React throws #185 past 50.

vi.mock('../admission/switch', () => ({ GUEST_FLOW_ENABLED: true }));
vi.mock('./fragment', () => ({ consumeInviteFragment: () => (globalThis as { __fragment?: string }).__fragment ?? null }));
vi.mock('./PreJoin', async () => {
  const { useEffect } = await import('react');
  return {
    PreJoin({ onReady }: { onReady: (media: { stream: MediaStream; name: string }) => void }) {
      useEffect(() => onReady({ stream: { getTracks: () => [] } as unknown as MediaStream, name: 'Ada' }), [onReady]);
      return null;
    },
  };
});

const sim = vi.hoisted(() => {
  const VIDEO_MIDS = 9;
  const AUDIO_MIDS = 8;
  const PAGE_MAP_PUBLISH_MS = 10; // app.js waits 100 ms
  const SERVER_HOLD_MS = 12; // page_fifty.go holds 120 ms
  const media = (id: string) => ({ id, getTracks: () => [], getAudioTracks: () => [], getVideoTracks: () => [] });
  const videoMids = Array.from({ length: VIDEO_MIDS }, (_, i) => `r${i}v`);
  const audioMids = Array.from({ length: AUDIO_MIDS }, (_, i) => `r${i}a`);
  const streams = new Map([...videoMids, ...audioMids].map(mid => [mid, media(mid)]));
  const local = media('local');
  const at = (ms: number, run: () => void) => setTimeout(run, ms);

  const app = {
    members: [] as string[], camera: new Set<string>(), epoch: 1, inGroup: false,
    pageMap: new Map<string, string>(), asked: null as Set<string> | null,
    publishTimer: null as ReturnType<typeof setTimeout> | null,
    view: null as ((view: unknown) => void) | null,
    publishes: 0, done: false,
  };
  function publish() {
    app.publishes += 1;
    const shown = (mid: string) => { const id = app.pageMap.get(mid); return id && (app.asked === null || app.asked.has(id)) ? id : null; };
    app.view?.({
      role: 'guest', canInvite: app.inGroup, security: app.inGroup ? 'verified' : 'securing',
      epoch: app.inGroup ? app.epoch : null, ended: null, mic: true, camera: true,
      people: [{ id: 'me', name: 'Ada', isYou: true },
        ...(app.inGroup ? app.members : []).map(id => ({ id, name: id, isYou: false, ...(app.camera.has(id) ? { camera: true } : {}) }))],
      waiting: [], share: null, localStream: local, remoteShareIds: [], localShare: null,
      tiles: app.inGroup ? videoMids.flatMap(mid => (shown(mid) ? [{ id: shown(mid), stream: streams.get(mid) }] : [])) : [],
      audioTiles: app.inGroup ? audioMids.flatMap(mid => (app.pageMap.has(mid) ? [{ id: app.pageMap.get(mid), stream: streams.get(mid) }] : [])) : [],
      spotlight: { ids: [], seq: 1 }, multiPin: { all: true, granted: false },
      knock: app.inGroup ? null : { note: 'Waiting for the host' },
    });
  }
  // app.js handles signaling messages one at a time on a promise chain.
  let messages = Promise.resolve();
  const message = (handle: () => void | Promise<void>) => { messages = messages.then(handle); };

  // The server: this receiver's slots follow its ask; a new map goes out at once, then at
  // most once per hold window with the latest state.
  const server = { ask: [] as string[], talkers: [] as string[], slots: new Map<string, string>(), open: false, again: false };
  function assign(mids: readonly string[], wanted: readonly string[]) {
    const keep = new Set(wanted);
    for (const mid of mids) if (!keep.has(server.slots.get(mid) ?? '')) server.slots.delete(mid);
    const placed = new Set(mids.map(mid => server.slots.get(mid)));
    const free = mids.filter(mid => !server.slots.has(mid));
    for (const id of wanted) if (!placed.has(id) && free.length) server.slots.set(free.shift()!, id);
  }
  function dirty() {
    if (server.open) { server.again = true; return; }
    server.open = true;
    const present = new Set(app.members);
    assign(videoMids, server.ask.filter(id => present.has(id)));
    assign(audioMids, server.talkers.filter(id => present.has(id)).slice(0, AUDIO_MIDS));
    const map = new Map(server.slots);
    at(2, () => message(() => {
      app.pageMap = map;
      if (!app.publishTimer) app.publishTimer = setTimeout(() => { app.publishTimer = null; publish(); }, PAGE_MAP_PUBLISH_MS);
    }));
    at(SERVER_HOLD_MS, () => { server.open = false; if (server.again) { server.again = false; dirty(); } });
  }
  // app.js setVisibleTiles: the first nine cameras are the ask, and a changed ask publishes now.
  function setVisibleTiles(ids: readonly string[]) {
    const cameras = ids.filter(id => !id.endsWith('.share') && id !== 'me').slice(0, VIDEO_MIDS);
    const before = app.asked;
    app.asked = new Set(cameras);
    server.ask = cameras;
    dirty();
    if (!before || before.size !== cameras.length || cameras.some(id => !before.has(id))) publish();
  }
  const name = (n: number) => `P${String(n).padStart(2, '0')}`;
  function join(n: number) {
    message(() => { app.members.push(name(n)); publish(); dirty(); });
    message(() => { app.epoch += 1; publish(); });
    at(5, () => message(() => { app.camera.add(name(n)); publish(); }));
  }
  function start(present: number, later: number) {
    for (let n = 1; n <= present; n += 1) app.members.push(name(n));
    server.talkers = app.members.slice(0, 3);
    publish(); // the knock
    at(20, () => {
      // The Welcome's MLS work holds the chain while the room's messages queue behind it.
      message(async () => { await new Promise(resolve => setTimeout(resolve, 15)); app.inGroup = true; app.epoch += 1; publish(); });
      for (const id of [...app.members]) message(() => { app.camera.add(id); publish(); });
      server.ask = app.members.slice(0, VIDEO_MIDS);
      dirty();
      for (let n = 1; n <= later; n += 1) at(40 + n * 4, () => join(present + n));
      at(40 + later * 4 + 150, () => { app.done = true; });
    });
  }
  const api = {
    join: async () => {}, leave() {}, bindControls() {}, setMic() {}, setCamera() {}, stepOut() {}, answerKnock() {},
    attachView(view: ((view: unknown) => void) | null) { app.view = view; },
    attachGuest() {},
    setVisibleTiles,
  };
  return { app, server, start, api };
});

vi.mock('../../app.js', () => {
  (globalThis as { __latchLegacy?: unknown }).__latchLegacy = sim.api;
  return {};
});

import { formatRoomSecret, generateRoomSecret } from '../admission';
import { useLayoutStore } from '../meeting/layout/layoutStore';
import { patchReactDom } from '../../../scripts/slice8/burst/nested-patch.mjs';
import LegacyCallRoute from './LegacyCallRoute';

/** react-dom's development client with React's nested-update count exposed (globalThis.__latchNested). */
function countingCreateRoot(): typeof import('react-dom/client').createRoot {
  const require = createRequire(import.meta.url);
  const file = join(dirname(require.resolve('react-dom/package.json')), 'cjs/react-dom-client.development.js');
  const module = { exports: {} as typeof import('react-dom/client') };
  new Function('module', 'exports', 'require', patchReactDom(readFileSync(file, 'utf8')))(module, module.exports, createRequire(file));
  return module.exports.createRoot;
}

const until = async (ok: () => boolean, ms = 10000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  useLayoutStore.getState().reset();
});

it('a guest let into 45 people, with 15 more right behind, stays far below React\'s nested-update limit', async () => {
  // Updates here come from timers and the call, as in a browser; nothing runs inside act().
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  (globalThis as { __fragment?: string }).__fragment = formatRoomSecret(generateRoomSecret());
  (globalThis as { __latchNested?: number }).__latchNested = 0;
  const errors: string[] = [];
  const consoleError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
  const container = document.body.appendChild(document.createElement('div'));
  const root = countingCreateRoot()(container, { onUncaughtError: error => errors.push(String(error)) });
  unmount = () => { root.unmount(); container.remove(); consoleError.mockRestore(); };
  root.render(<LegacyCallRoute roomId="burst" />);

  await until(() => sim.app.view !== null);
  sim.start(45, 15);
  // The talker moves every 20 ms, as the speaker feed would move it, and reorders the gallery.
  const talk = setInterval(() => {
    const members = sim.app.members;
    if (members.length) useLayoutStore.getState().setActiveSpeaker(members[Math.floor(Math.random() * members.length)], 1);
  }, 20);
  try {
    await until(() => sim.app.done);
    await new Promise(resolve => setTimeout(resolve, 200));
  } finally {
    clearInterval(talk);
  }

  // React throws at 51. A view published from inside an effect counted toward it; now each
  // publish waits for the frame, outside React's commit.
  expect((globalThis as { __latchNested?: number }).__latchNested).toBeLessThanOrEqual(1);
  expect(errors.filter(line => /Maximum update depth|#185/.test(line))).toEqual([]);
  // Ada and all 60 are in, nine to a page.
  expect(container.textContent).toContain('61 people here');
  expect(container.textContent).toContain('Page 1 of 7');
  // At least one publish per message: the knock, the Welcome, 45 camera states, and a
  // roster, an epoch and a camera state for each of the 15 who follow.
  expect(sim.app.publishes).toBeGreaterThanOrEqual(92);
}, 20000);
