export interface SpeakerSmoothingConfig {
  windowMs: number;
  qualificationThresholdMs: number;
  hysteresisHoldMs: number;
  energyThreshold: number;
}

export const DEFAULT_SMOOTHING_CONFIG: SpeakerSmoothingConfig = {
  windowMs: 300,
  qualificationThresholdMs: 600,
  hysteresisHoldMs: 1500,
  energyThreshold: 0.15,
};

const RECENT_SPEECH_MS = 12_000;

interface SpeakerEnergySample {
  timestamp: number;
  energy: number;
}

export interface SpeakerState {
  id: string;
  samples: SpeakerEnergySample[];
  speechStartTime: number | null;
  lastAudibleTime: number;
  lastQualifiedAt: number | null;
  currentSmoothedEnergy: number;
  isQualified: boolean;
}

export interface BooleanEvaluationResult {
  activeSpeakerId: string | null;
  speakerConfidence: number;
}

export type SpeakerSmoothingClock = () => number;

export class SpeakerSmoothingEngine {
  private config: SpeakerSmoothingConfig;
  private clock: SpeakerSmoothingClock;
  private speakers = new Map<string, SpeakerState>();
  private activeSpeakerId: string | null = null;
  private activeSpeakerPromotedAt = 0;
  private activeSpeakerLastSpokeAt = 0;

  constructor(
    config: Partial<SpeakerSmoothingConfig> = {},
    clock: SpeakerSmoothingClock = () => globalThis.performance.now(),
  ) {
    this.config = { ...DEFAULT_SMOOTHING_CONFIG, ...config };
    this.clock = clock;
  }

  public updateEnergy(id: string, energy: number, now: number = this.clock()): void {
    let state = this.speakers.get(id);
    if (!state) {
      state = {
        id,
        samples: [],
        speechStartTime: null,
        lastAudibleTime: 0,
        lastQualifiedAt: null,
        currentSmoothedEnergy: 0,
        isQualified: false,
      };
      this.speakers.set(id, state);
    }

    state.samples.push({ timestamp: now, energy });
    const cutoff = now - this.config.windowMs;
    state.samples = state.samples.filter((sample) => sample.timestamp >= cutoff);

    const totalEnergy = state.samples.reduce((total, sample) => total + sample.energy, 0);
    state.currentSmoothedEnergy = state.samples.length > 0 ? totalEnergy / state.samples.length : 0;

    const isAudible = state.currentSmoothedEnergy >= this.config.energyThreshold;
    if (isAudible) {
      if (state.speechStartTime === null) {
        state.speechStartTime = now;
      }
      state.lastAudibleTime = now;
      state.isQualified = now - state.speechStartTime >= this.config.qualificationThresholdMs;
      if (state.isQualified) state.lastQualifiedAt = now;
    } else {
      state.speechStartTime = null;
      state.isQualified = false;
    }

    if (this.activeSpeakerId === id && isAudible) {
      this.activeSpeakerLastSpokeAt = now;
    }
  }

  public getConfidence(id: string, now: number = this.clock()): number {
    const state = this.speakers.get(id);
    if (!state || !state.isQualified) {
      return 0;
    }

    const duration = state.speechStartTime
      ? Math.min(now - state.speechStartTime, 5000) / 5000
      : 0;
    const recency = Math.max(0, 1 - (now - state.lastAudibleTime) / 2000);

    return state.currentSmoothedEnergy * 0.5 + duration * 0.3 + recency * 0.2;
  }

  public resolveActiveSpeaker(now: number = this.clock()): string | null {
    if (this.activeSpeakerId !== null) {
      const timeSinceLastSpoke = now - this.activeSpeakerLastSpokeAt;
      if (timeSinceLastSpoke < this.config.hysteresisHoldMs) {
        return this.activeSpeakerId;
      }
    }

    let bestCandidate: string | null = null;
    let highestConfidence = 0;

    for (const [id, state] of this.speakers.entries()) {
      if (!state.isQualified) {
        continue;
      }
      const confidence = this.getConfidence(id, now);
      if (confidence > highestConfidence) {
        highestConfidence = confidence;
        bestCandidate = id;
      }
    }

    if (bestCandidate && bestCandidate !== this.activeSpeakerId) {
      this.activeSpeakerId = bestCandidate;
      this.activeSpeakerPromotedAt = now;
      this.activeSpeakerLastSpokeAt = now;
    } else if (!bestCandidate && this.activeSpeakerId !== null) {
      const timeSinceLastSpoke = now - this.activeSpeakerLastSpokeAt;
      if (timeSinceLastSpoke >= this.config.hysteresisHoldMs * 2) {
        this.activeSpeakerId = null;
      }
    }

    return this.activeSpeakerId;
  }

  public removeSpeaker(id: string): void {
    this.speakers.delete(id);
    if (this.activeSpeakerId === id) {
      this.activeSpeakerId = null;
    }
  }

  public getRecentSpeakerIds(now: number = this.clock()): string[] {
    const recent: { id: string; at: number }[] = [];
    for (const { id, lastQualifiedAt } of this.speakers.values()) {
      if (lastQualifiedAt !== null && now - lastQualifiedAt < RECENT_SPEECH_MS) {
        recent.push({ id, at: lastQualifiedAt });
      }
    }
    return recent.sort((a, b) => b.at - a.at).map(({ id }) => id);
  }

  public reset(): void {
    this.speakers.clear();
    this.activeSpeakerId = null;
    this.activeSpeakerPromotedAt = 0;
    this.activeSpeakerLastSpokeAt = 0;
  }

  public getActiveSpeakerId(): string | null {
    return this.activeSpeakerId;
  }
}

export function runBooleanEvaluationTick(
  engine: SpeakerSmoothingEngine,
  speakingParticipantIds: ReadonlySet<string>,
  knownParticipantIds: ReadonlySet<string>,
  now: number,
): BooleanEvaluationResult {
  for (const id of knownParticipantIds) {
    engine.updateEnergy(id, speakingParticipantIds.has(id) ? 0.85 : 0, now);
  }

  const activeSpeakerId = engine.resolveActiveSpeaker(now);
  return {
    activeSpeakerId,
    speakerConfidence: activeSpeakerId ? engine.getConfidence(activeSpeakerId, now) : 0,
  };
}
