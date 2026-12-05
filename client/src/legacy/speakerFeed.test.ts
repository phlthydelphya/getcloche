import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLayoutStore } from '../meeting/layout/layoutStore';
import feedSource from './speakerFeed.ts?raw';
import { attachSpeakerFeed, TICK_MS, webAudioProbeFactory, type LevelProbe } from './speakerFeed';

const stream = (id: string) => ({ id }) as unknown as MediaStream;
const sA = stream('a');
const sB = stream('b');
const levels = new Map<MediaStream, number>();
const closed: MediaStream[] = [];
const probe = (s: MediaStream): LevelProbe => ({
  read: () => levels.get(s) ?? 0,
  close: () => closed.push(s),
});
const view = (tiles: { id: string; stream: MediaStream }[]) => ({
  mic: false,
  people: [{ id: 'me', isYou: true }, ...tiles.map((t) => ({ id: t.id, isYou: false }))],
  audioTiles: tiles,
});
let t = 0;
const run = (ms: number) => {
  for (let i = 0; i < ms / TICK_MS; i++) {
    t += TICK_MS;
    vi.advanceTimersByTime(TICK_MS);
  }
};

beforeEach(() => {
  vi.useFakeTimers();
  t = 0;
  levels.clear();
  closed.length = 0;
  useLayoutStore.getState().reset();
});
afterEach(() => vi.useRealTimers());

const make = () => attachSpeakerFeed({ probe, now: () => t });

it('a cough does not take the stage, but sustained speech does', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }, { id: 'b', stream: sB }]));
  levels.set(sA, 0.9);
  run(300);
  levels.set(sA, 0);
  run(1500);
  expect(useLayoutStore.getState().activeSpeakerId).toBeNull();
  levels.set(sB, 0.9);
  run(1200);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('b');
  feed.detach();
});

it('the speaker keeps the stage through a short pause (hysteresis)', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }]));
  levels.set(sA, 0.9);
  run(1200);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');
  levels.set(sA, 0);
  run(600);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');
  feed.detach();
});

it('requires sustained speech and holds a quiet speaker for about 2.5 seconds', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }, { id: 'b', stream: sB }]));
  levels.set(sA, 0.9);
  run(750);
  expect(useLayoutStore.getState().activeSpeakerId).toBeNull();
  run(150);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');

  levels.set(sA, 0);
  levels.set(sB, 0.9);
  run(2550);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');
  run(300);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('b');
  feed.detach();
});

it('your own level counts only while your mic is on', () => {
  const me = stream('me');
  levels.set(me, 0.9);
  const feed = make();
  feed.update({ mic: false, people: [{ id: 'me', isYou: true }], localStream: me });
  run(1500);
  expect(useLayoutStore.getState().activeSpeakerId).toBeNull();
  feed.update({ mic: true, people: [{ id: 'me', isYou: true }], localStream: me });
  run(1500);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('me');
  feed.detach();
});

it('someone who leaves is dropped and their probe closed', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }]));
  feed.update(view([]));
  expect(closed).toEqual([sA]);
  feed.detach();
});

it('keeps the active speaker when their audio moves to another receive slot', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }]));
  levels.set(sA, 0.9);
  run(900);
  feed.update(view([{ id: 'a', stream: sB }]));
  expect(closed).toEqual([sA]);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');
  feed.detach();
});

it('detach stops the ticker and clears the speaker', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }]));
  levels.set(sA, 0.9);
  run(1200);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');
  feed.detach();
  expect(useLayoutStore.getState().activeSpeakerId).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('R-UX03-1: detach closes the shared audio context once', () => {
  const dispose = vi.fn();
  const feed = attachSpeakerFeed({ probe: Object.assign(probe, { dispose }), now: () => t });
  feed.update(view([{ id: 'a', stream: sA }]));
  feed.detach();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('R-UX03-1: the real factory closes its AudioContext on dispose, and a second dispose is harmless', async () => {
  const { webAudioProbeFactory } = await import('./speakerFeed');
  const close = vi.fn(() => Promise.resolve());
  const node = { connect: vi.fn(), disconnect: vi.fn(), fftSize: 0, getByteTimeDomainData: vi.fn() };
  vi.stubGlobal('AudioContext', class {
    close = close;
    resume = vi.fn();
    createMediaStreamSource = () => node;
    createAnalyser = () => node;
  });
  const factory = webAudioProbeFactory();
  expect(factory({ getAudioTracks: () => [{}] } as unknown as MediaStream)).not.toBeNull();
  factory.dispose?.();
  factory.dispose?.();
  expect(close).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it('R-UX03-2: a stream that gains an audio track is probed again', () => {
  let tracks = 0;
  const late = { getAudioTracks: () => new Array(tracks) } as unknown as MediaStream;
  const made: MediaStream[] = [];
  const feed = attachSpeakerFeed({
    probe: (s) => { made.push(s); return tracks > 0 ? probe(s) : null; },
    now: () => t,
  });
  feed.update(view([{ id: 'a', stream: late }]));
  tracks = 1;
  levels.set(late, 0.9);
  feed.update(view([{ id: 'a', stream: late }]));
  run(1200);
  expect(made).toHaveLength(2);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');
  feed.detach();
});

it('N-UX03-3: the timer stops when nobody is left to probe', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }]));
  expect(vi.getTimerCount()).toBe(1);
  feed.update(view([]));
  expect(vi.getTimerCount()).toBe(0);
  feed.detach();
});

// Round after the sec rev T2 (F-G1-4, D-1, D-2, D-3).

/** A recording AudioContext stand-in: every node, every connection, every construction. */
function recordingAudio() {
  const log = { contexts: 0, sources: [] as { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[], destination: {} };
  const analyser = () => ({ connect: vi.fn(), disconnect: vi.fn(), fftSize: 0, getByteTimeDomainData: vi.fn() });
  const analysers: ReturnType<typeof analyser>[] = [];
  vi.stubGlobal('AudioContext', class {
    destination = log.destination;
    constructor() { log.contexts++; }
    close = vi.fn(() => Promise.resolve());
    resume = vi.fn();
    createMediaStreamSource = () => {
      const s = { connect: vi.fn(), disconnect: vi.fn() };
      log.sources.push(s);
      return s;
    };
    createAnalyser = () => {
      const a = analyser();
      analysers.push(a);
      return a;
    };
  });
  return { log, analysers };
}
const withAudio = () => ({ getAudioTracks: () => [{}] }) as unknown as MediaStream;

it('F-G1-4: the real probe connects the source only to its analyser, never to any output, and close() disconnects the source', () => {
  const { log, analysers } = recordingAudio();
  const p = webAudioProbeFactory()(withAudio());
  expect(p).not.toBeNull();
  expect(log.sources[0].connect).toHaveBeenCalledTimes(1);
  expect(log.sources[0].connect).toHaveBeenCalledWith(analysers[0]);
  expect(analysers[0].connect).not.toHaveBeenCalled();
  p?.close();
  expect(log.sources[0].disconnect).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it('F-G1-4: speakerFeed.ts has no way to send, log, record or persist (source scan, comments removed)', () => {
  const source = feedSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  for (const word of ['fetch', 'console', 'MediaRecorder', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie',
    'postMessage', 'WebSocket', 'sendBeacon', 'XMLHttpRequest', 'Worker', 'BroadcastChannel', 'destination']) {
    expect(source, word).not.toContain(word);
  }
});

it('D-1: one AudioContext serves every probe of a feed, and a new one opens only after dispose', () => {
  const { log } = recordingAudio();
  const factory = webAudioProbeFactory();
  factory(withAudio());
  factory(withAudio());
  factory(withAudio());
  expect(log.contexts).toBe(1);
  factory.dispose?.();
  factory(withAudio());
  expect(log.contexts).toBe(2);
  vi.unstubAllGlobals();
});

it('D-1: detach closes every probe and keeps no stream, so the same stream is probed afresh afterwards', () => {
  const made: MediaStream[] = [];
  const feed = attachSpeakerFeed({ probe: (s) => { made.push(s); return probe(s); }, now: () => t });
  feed.update(view([{ id: 'a', stream: sA }, { id: 'b', stream: sB }]));
  feed.detach();
  expect(closed.sort((x, y) => String(x).localeCompare(String(y)))).toHaveLength(2);
  expect(closed).toContain(sA);
  expect(closed).toContain(sB);
  feed.update(view([{ id: 'a', stream: sA }]));
  expect(made).toEqual([sA, sB, sA]);
  feed.detach();
});

it('D-2: a stream that already has a working probe is never probed again, so no probe is leaked', () => {
  const made: MediaStream[] = [];
  const feed = attachSpeakerFeed({ probe: (s) => { made.push(s); return probe(s); }, now: () => t });
  for (let i = 0; i < 4; i++) feed.update(view([{ id: 'a', stream: withAudioStream(sA) }]));
  expect(made).toHaveLength(1);
  expect(closed).toHaveLength(0);
  feed.detach();
});

function withAudioStream(s: MediaStream): MediaStream {
  (s as unknown as { getAudioTracks: () => unknown[] }).getAudioTracks = () => [{}];
  return s;
}

it('D-3: when the active speaker leaves, the store drops them at once, without waiting for a tick', () => {
  const feed = make();
  feed.update(view([{ id: 'a', stream: sA }]));
  levels.set(sA, 0.9);
  run(1200);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('a');
  feed.update(view([]));
  expect(useLayoutStore.getState().activeSpeakerId).toBeNull();
  feed.detach();
});
