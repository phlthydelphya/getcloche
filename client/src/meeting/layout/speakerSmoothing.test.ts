import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SMOOTHING_CONFIG,
  runBooleanEvaluationTick,
  SpeakerSmoothingEngine,
} from './speakerSmoothing';

const BASE_TIME = 100_000;

function tick(
  engine: SpeakerSmoothingEngine,
  speaking: ReadonlySet<string>,
  known: ReadonlySet<string>,
  now: number,
) {
  return runBooleanEvaluationTick(engine, speaking, known, now);
}

describe('Speaker smoothing and hysteresis', () => {
  let engine: SpeakerSmoothingEngine;

  beforeEach(() => {
    engine = new SpeakerSmoothingEngine();
  });

  it('keeps the approved smoothing thresholds', () => {
    expect(DEFAULT_SMOOTHING_CONFIG).toEqual({
      windowMs: 300,
      qualificationThresholdMs: 600,
      hysteresisHoldMs: 1500,
      energyThreshold: 0.15,
    });
  });

  it('smooths raw energy over the rolling 300 ms window', () => {
    engine.updateEnergy('alice', 0.8, BASE_TIME);
    engine.updateEnergy('alice', 0.2, BASE_TIME + 100);
    engine.updateEnergy('alice', 0.4, BASE_TIME + 400);

    expect(engine.resolveActiveSpeaker(BASE_TIME + 400)).toBeNull();
  });

  it('rejects a speech burst shorter than 600 ms', () => {
    for (let now = 0; now <= 400; now += 100) {
      engine.updateEnergy('alice', 0.85, BASE_TIME + now);
    }

    expect(engine.resolveActiveSpeaker(BASE_TIME + 400)).toBeNull();
  });

  it('promotes a speaker after 600 ms of continuous speech', () => {
    for (let now = 0; now <= 600; now += 100) {
      engine.updateEnergy('alice', 0.85, BASE_TIME + now);
    }

    expect(engine.resolveActiveSpeaker(BASE_TIME + 600)).toBe('alice');
    expect(engine.getActiveSpeakerId()).toBe('alice');
  });

  it('ranks qualified speakers by recent speech and drops departed or stale speakers', () => {
    const known = new Set(['alice', 'bob', 'brief']);
    for (let now = 0; now <= 1600; now += 100) {
      const speaking = now <= 600 ? ['alice'] : ['bob'];
      if (now === 1600) speaking.push('brief');
      tick(engine, new Set(speaking), known, BASE_TIME + now);
    }
    expect(engine.getRecentSpeakerIds(BASE_TIME + 1600)).toEqual(['bob', 'alice']);
    engine.removeSpeaker('bob');
    expect(engine.getRecentSpeakerIds(BASE_TIME + 1600)).toEqual(['alice']);
    expect(engine.getRecentSpeakerIds(BASE_TIME + 13_000)).toEqual([]);
  });

  it('holds the stage for a qualified challenger at the 1500 ms boundary', () => {
    const known = new Set(['alice', 'bob']);

    for (let now = 0; now <= 600; now += 100) {
      tick(engine, new Set(['alice']), known, BASE_TIME + now);
    }
    expect(engine.getActiveSpeakerId()).toBe('alice');

    for (let now = 700; now <= 2000; now += 100) {
      tick(engine, new Set(), known, BASE_TIME + now);
    }
    expect(engine.getActiveSpeakerId()).toBe('alice');

    for (let now = 2100; now <= 2700; now += 100) {
      tick(engine, new Set(['bob']), known, BASE_TIME + now);
    }
    expect(engine.resolveActiveSpeaker(BASE_TIME + 2700)).toBe('bob');
  });

  it('releases an active speaker after 3000 ms without a qualified challenger', () => {
    const known = new Set(['alice']);

    for (let now = 0; now <= 600; now += 100) {
      tick(engine, new Set(['alice']), known, BASE_TIME + now);
    }
    expect(engine.getActiveSpeakerId()).toBe('alice');

    for (let now = 700; now <= 3800; now += 100) {
      tick(engine, new Set(), known, BASE_TIME + now);
    }

    expect(engine.resolveActiveSpeaker(BASE_TIME + 3900)).toBeNull();
  });

  it('produces deterministic confidence within the normalized range', () => {
    for (let now = 0; now <= 800; now += 100) {
      engine.updateEnergy('alice', 0.9, BASE_TIME + now);
    }

    const confidence = engine.getConfidence('alice', BASE_TIME + 800);
    expect(confidence).toBeGreaterThan(0.5);
    expect(confidence).toBeLessThanOrEqual(1);
  });

  it('uses the injected clock when update and resolution timestamps are omitted', () => {
    let now = BASE_TIME;
    const clockedEngine = new SpeakerSmoothingEngine({}, () => now);

    for (let elapsed = 0; elapsed <= 600; elapsed += 100) {
      now = BASE_TIME + elapsed;
      clockedEngine.updateEnergy('alice', 0.85);
    }

    expect(clockedEngine.resolveActiveSpeaker()).toBe('alice');
    expect(clockedEngine.getConfidence('alice')).toBeGreaterThan(0);
  });

  it('feeds 0.85 and 0.00 to every known participant on every tick', () => {
    const updateEnergy = vi.spyOn(engine, 'updateEnergy');
    const known = new Set(['alice', 'bob']);

    tick(engine, new Set(['alice']), known, BASE_TIME);
    tick(engine, new Set(['alice']), known, BASE_TIME + 150);

    expect(updateEnergy.mock.calls).toEqual([
      ['alice', 0.85, BASE_TIME],
      ['bob', 0, BASE_TIME],
      ['alice', 0.85, BASE_TIME + 150],
      ['bob', 0, BASE_TIME + 150],
    ]);
  });

  it('qualifies uninterrupted boolean speech sampled every 100 ms', () => {
    const known = new Set(['alice']);
    const speaking = new Set(['alice']);
    let result = tick(engine, speaking, known, 0);

    for (let now = 100; now <= 600; now += 100) {
      result = tick(engine, speaking, known, now);
    }

    expect(result.activeSpeakerId).toBe('alice');
    expect(result.speakerConfidence).toBeGreaterThan(0);
  });

  it('clears stale qualification when a speaking participant goes silent', () => {
    const known = new Set(['alice']);
    let result = tick(engine, new Set(['alice']), known, 0);

    for (let now = 100; now <= 600; now += 100) {
      result = tick(engine, new Set(['alice']), known, now);
    }
    expect(result.activeSpeakerId).toBe('alice');

    for (let now = 700; now <= 3900; now += 100) {
      result = tick(engine, new Set(), known, now);
    }

    expect(result.speakerConfidence).toBe(0);
    expect(result.activeSpeakerId).toBeNull();
  });
});
