import { CAMERA_ASPECT } from './gridOptimizer';
import type { GalleryOrder, LayoutMode, LayoutParticipantTile, LayoutScores, ViewMode } from './types';

export interface LayoutEngineInput {
  hasScreenShare: boolean;
  screenShareOwnerId: string | null;
  /** The room's spotlight set, in the host's order (design rev 2.2 §2). */
  spotlightIds: readonly string[];
  /** This member's local pins, in pin order (§3). */
  pinnedIds: readonly string[];
  activeSpeakerId: string | null;
  recentSpeakerIds?: readonly string[];
  speakerConfidence: number;
  userLockedMode: LayoutMode | null;
  viewMode?: ViewMode;
  layoutChosenDuringShare?: boolean;
  totalParticipants: number;
  remoteParticipantIds?: readonly string[];
}

export interface LayoutWeights {
  weightScreenShare: number;
  weightSpotlight: number;
  weightSpeaker: number;
  baseGalleryScore: number;
}

export const DEFAULT_LAYOUT_WEIGHTS: LayoutWeights = {
  weightScreenShare: 100,
  weightSpotlight: 60,
  weightSpeaker: 30,
  baseGalleryScore: 10,
};

export class LayoutEngine {
  private weights: LayoutWeights;

  constructor(weights: Partial<LayoutWeights> = {}) {
    this.weights = { ...DEFAULT_LAYOUT_WEIGHTS, ...weights };
  }

  public evaluate(input: LayoutEngineInput): LayoutScores {
    if (input.userLockedMode && (!input.hasScreenShare || input.userLockedMode === 'content' || input.layoutChosenDuringShare)) {
      return {
        presentationScore: input.hasScreenShare ? this.weights.weightScreenShare : 0,
        spotlightScore: hasFeatured(input) ? this.weights.weightSpotlight : 0,
        speakerScore: input.activeSpeakerId
          ? this.weights.weightSpeaker * input.speakerConfidence
          : 0,
        galleryScore: this.weights.baseGalleryScore,
        resolvedMode: input.userLockedMode,
      };
    }

    const presentationScore = input.hasScreenShare ? this.weights.weightScreenShare : 0;
    const spotlightScore = hasFeatured(input) ? this.weights.weightSpotlight : 0;
    const hasSpeaker = Boolean(input.activeSpeakerId);
    const speakerScore = hasSpeaker
      ? this.weights.weightSpeaker * Math.max(0.2, input.speakerConfidence)
      : 0;
    const galleryScore = this.weights.baseGalleryScore;

    let resolvedMode: LayoutMode = input.viewMode ?? 'gallery';
    if (presentationScore > 0) {
      resolvedMode = 'content';
    } else if (input.spotlightIds.length > 0) {
      resolvedMode = 'speaker';
    }

    return {
      presentationScore,
      spotlightScore,
      speakerScore,
      galleryScore,
      resolvedMode,
    };
  }

  /**
   * The stage, in order (§5): the spotlight set, else the pins, else the active
   * speaker, else the first remote. The set and the pins never merge (N3).
   */
  public resolveStage(input: LayoutEngineInput, visibleIds?: ReadonlySet<string>): string[] {
    const visible = (id: string) => !visibleIds || visibleIds.has(id);
    const spotlight = input.spotlightIds.filter(visible);
    if (spotlight.length > 0) {
      return spotlight;
    }
    const pins = input.pinnedIds.filter(visible);
    if (pins.length > 0) {
      return pins;
    }
    const active = input.activeSpeakerId && visible(input.activeSpeakerId) ? [input.activeSpeakerId] : [];
    if (this.evaluate(input).resolvedMode === 'multi-speaker') {
      const recent = new Set([...active, ...(input.recentSpeakerIds ?? []).filter(visible)]);
      // Fill a split stage when only one person has spoken, or while the room is quiet.
      for (const id of input.remoteParticipantIds ?? []) {
        if (recent.size >= 2) break;
        if (visible(id)) recent.add(id);
      }
      return [...recent].slice(0, 4);
    }
    if (active.length) return active;
    const first = input.remoteParticipantIds?.find(visible);
    return first ? [first] : [];
  }
}

function hasFeatured(input: LayoutEngineInput): boolean {
  return input.spotlightIds.length > 0 || input.pinnedIds.length > 0;
}

const nameOrder = new Intl.Collator(undefined, { sensitivity: 'base' });

/**
 * Order the whole roster before paging. Ties within each video tier retain
 * roster order. Each tile occupies its highest rank.
 */
export function featuredOrder(
  tiles: readonly LayoutParticipantTile[],
  pinnedIds: readonly string[],
  customOrder: readonly string[],
  activeSpeakerId: string | null,
  order: GalleryOrder = 'active-speaker',
): LayoutParticipantTile[] {
  const remaining = new Map(tiles.map(tile => [tile.id, tile]));
  const ordered: LayoutParticipantTile[] = [];
  const take = (id: string) => {
    const tile = remaining.get(id);
    if (tile) {
      ordered.push(tile);
      remaining.delete(id);
    }
  };
  pinnedIds.forEach(take);
  customOrder.forEach(take);
  if (order === 'alphabetical') {
    return ordered.concat([...remaining.values()].sort((a, b) => nameOrder.compare(a.name, b.name)));
  }
  if (activeSpeakerId) take(activeSpeakerId);
  for (const tile of remaining.values()) if (tile.videoEnabled || tile.isScreen) take(tile.id);
  return ordered.concat([...remaining.values()]);
}

/** Balance full-width rows and choose the shape closest to the camera aspect. */
export function packDynamicRows(count: number, width: number, height: number): number[] {
  if (count <= 0) return [];
  if (width <= 0 || height <= 0) return [count];
  const target = CAMERA_ASPECT;
  let bestRows = [count];
  let bestError = Infinity;
  for (let rows = 1; rows <= count; rows += 1) {
    const perRow = Math.floor(count / rows);
    const counts = Array.from({ length: rows }, (_, index) => perRow + Number(index < count % rows));
    const error = counts.reduce((sum, size) => {
      const aspect = (width / size) / (height / rows);
      return sum + size * Math.log(aspect / target) ** 2;
    }, 0);
    if (error < bestError) {
      bestRows = counts;
      bestError = error;
    }
  }
  return bestRows;
}

export function filterLayoutTiles(
  tiles: readonly LayoutParticipantTile[],
  hideSelfView: boolean,
  hideNonVideo: boolean,
): readonly LayoutParticipantTile[] {
  if (!hideSelfView && !hideNonVideo) return tiles;
  return tiles.filter(tile => tile.isScreen ||
    ((!hideSelfView || !tile.isLocal) && (!hideNonVideo || tile.videoEnabled)));
}

/** Move to the target's slot. Only the prefix through the drop becomes custom;
    the remaining automatic tiles can still follow the active speaker. */
export function moveTile(order: readonly string[], source: string, target: string): string[] | null {
  const from = order.indexOf(source);
  const to = order.indexOf(target);
  if (from < 0 || to < 0 || from === to) return null;
  const next = order.slice(0, Math.max(from, to) + 1);
  next.splice(from, 1);
  next.splice(to, 0, source);
  return next;
}
