export type ViewMode = 'gallery' | 'speaker' | 'multi-speaker' | 'dynamic';

export type LayoutMode = ViewMode | 'content';

export type GalleryOrder = 'active-speaker' | 'alphabetical';

export type PipPosition = 'top-right' | 'bottom-right' | 'top-left' | 'bottom-left';

export type FilmstripPosition = 'bottom' | 'side';

export type PresentationMode = 'side-by-side' | 'over-below' | 'pip' | 'content-only';

export interface LayoutParticipantTile {
  id: string;
  name: string;
  stream: MediaStream | null;
  isLocal: boolean;
  isScreen: boolean;
  /** The short label for a screen's switcher pill. */
  shareOwnerName?: string;
  /** Their seat in the room, for the placemat's label; absent when not known. */
  role?: 'host' | 'cohost' | 'guest';
  videoEnabled: boolean;
  /** null when this member can't know it (a remote mic); the tile then shows no mic chip. */
  audioEnabled: boolean | null;
  speaking: boolean;
}

export interface LayoutPageWindow {
  tiles: LayoutParticipantTile[];
  page: number;
  pageSize: number;
  pageCount: number;
}

export interface GridGeometry {
  rows: number;
  cols: number;
  tileWidth: number;
  tileHeight: number;
  orphans: number;
  perPage: number;
  totalPages: number;
}

export interface SpeakerScoringCandidate {
  id: string;
  energy: number;
  durationMs: number;
  lastSpokeAt: number;
  confidence: number;
}

export interface LayoutScores {
  presentationScore: number;
  spotlightScore: number;
  speakerScore: number;
  galleryScore: number;
  resolvedMode: LayoutMode;
}
