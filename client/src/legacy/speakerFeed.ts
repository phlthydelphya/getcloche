import { SpeakerSmoothingEngine } from '../meeting/layout/speakerSmoothing';
import { useLayoutStore } from '../meeting/layout/layoutStore';

/** One person's audio level, 0..1. */
export interface LevelProbe {
  read(): number;
  close(): void;
}
export type ProbeFactory = ((stream: MediaStream) => LevelProbe | null) & {
  /** Releases what the factory shares between probes (the AudioContext). Safe to call twice. */
  dispose?: () => void;
};

/** The spec's evaluation tick (UX-03 design §3.2): 150 ms. */
export const TICK_MS = 150;
/** Speech RMS sits near 0.05-0.3; the engine's threshold is 0.15. UNVERIFIED calibration. */
const RMS_GAIN = 3;

/** Reads levels off a stream's audio with the browser's analyser. No tracks are altered or sent. */
export function webAudioProbeFactory(): ProbeFactory {
  let ctx: AudioContext | null = null;
  const factory: ProbeFactory = (stream) => {
    try {
      if (stream.getAudioTracks().length === 0) return null;
      ctx ??= new AudioContext();
      void ctx.resume?.();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser); // not connected to the destination: no playback
      const data = new Uint8Array(analyser.fftSize);
      return {
        read() {
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (const v of data) sum += ((v - 128) / 128) ** 2;
          return Math.min(1, Math.sqrt(sum / data.length) * RMS_GAIN);
        },
        close() {
          source.disconnect();
        },
      };
    } catch {
      return null;
    }
  };
  factory.dispose = () => {
    const closing = ctx;
    ctx = null;
    void closing?.close?.().catch?.(() => {});
  };
  return factory;
}

export interface SpeakerFeedView {
  mic: boolean | null;
  people: readonly { id: string; isYou: boolean }[];
  audioTiles?: readonly { id: string; stream: MediaStream }[];
  localStream?: MediaStream | null;
}

export interface SpeakerFeed {
  update(view: SpeakerFeedView): void;
  detach(): void;
}

export interface SpeakerFeedOptions {
  store?: typeof useLayoutStore;
  engine?: SpeakerSmoothingEngine;
  probe?: ProbeFactory;
  now?: () => number;
}

/**
 * UX-03 G1: feeds the smoothing engine with each person's audio level and
 * writes the smoothed active speaker to the layout store. Nothing here touches
 * keys, frames or the network.
 */
export function attachSpeakerFeed(options: SpeakerFeedOptions = {}): SpeakerFeed {
  const store = options.store ?? useLayoutStore;
  const now = options.now ?? (() => globalThis.performance.now());
  const engine = options.engine ?? new SpeakerSmoothingEngine({
    qualificationThresholdMs: 700,
    hysteresisHoldMs: 2500,
  }, now);
  const makeProbe = options.probe ?? webAudioProbeFactory();
  const probes = new Map<string, { stream: MediaStream; probe: LevelProbe | null }>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const drop = (id: string) => {
    probes.get(id)?.probe?.close();
    probes.delete(id);
    engine.removeSpeaker(id);
    // D-3: someone who leaves can't stay on stage; the idle timer may be about to stop.
    const state = store.getState();
    if (state.activeSpeakerId === id) state.setActiveSpeaker(null);
    if (state.recentSpeakerIds.includes(id)) state.setRecentSpeakers(state.recentSpeakerIds.filter(speaker => speaker !== id));
  };

  const tick = () => {
    const t = now();
    for (const [id, entry] of probes) {
      engine.updateEnergy(id, entry.probe ? entry.probe.read() : 0, t);
    }
    const active = engine.resolveActiveSpeaker(t);
    const state = store.getState();
    const confidence = active ? engine.getConfidence(active, t) : 0;
    if (active !== state.activeSpeakerId) {
      state.setActiveSpeaker(active, confidence);
    } else if (active && Math.abs(confidence - state.speakerConfidence) > 0.05) {
      state.setSpeakerConfidence(confidence);
    }
    state.setRecentSpeakers(engine.getRecentSpeakerIds(t));
  };

  return {
    update(view) {
      const wanted = new Map<string, MediaStream>();
      for (const person of view.people) {
        // Your own level counts only while your mic is on.
        if (person.isYou && view.mic === true && view.localStream) wanted.set(person.id, view.localStream);
      }
      for (const tile of view.audioTiles ?? []) wanted.set(tile.id, tile.stream);
      for (const id of [...probes.keys()]) {
        if (!wanted.has(id)) drop(id);
      }
      for (const [id, stream] of wanted) {
        const entry = probes.get(id);
        if (entry?.stream !== stream) {
          // A pooled slot can change while its speaker is still in the room.
          entry?.probe?.close();
          probes.set(id, { stream, probe: makeProbe(stream) });
        }
        // R-UX03-2: a stream that had no audio track yet is probed again once it has one.
        else if (entry.probe === null && (stream.getAudioTracks?.().length ?? 0) > 0) entry.probe = makeProbe(stream);
      }
      if (probes.size === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
      } else if (timer === null && probes.size > 0) timer = setInterval(tick, TICK_MS);
    },
    detach() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      for (const id of [...probes.keys()]) drop(id);
      makeProbe.dispose?.();
      engine.reset();
      store.getState().setActiveSpeaker(null);
    },
  };
}
