import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT_WEIGHTS, LayoutEngine, featuredOrder, filterLayoutTiles, moveTile, packDynamicRows, type LayoutEngineInput } from './layoutEngine';
import { useLayoutStore } from './layoutStore';
import type { LayoutParticipantTile } from './types';

function input(overrides: Partial<LayoutEngineInput> = {}): LayoutEngineInput {
  return {
    hasScreenShare: false,
    screenShareOwnerId: null,
    spotlightIds: [],
    pinnedIds: [],
    activeSpeakerId: null,
    speakerConfidence: 0,
    userLockedMode: null,
    totalParticipants: 4,
    remoteParticipantIds: [],
    ...overrides,
  };
}

describe('Layout scoring and stage resolution', () => {
  let engine: LayoutEngine;

  beforeEach(() => {
    engine = new LayoutEngine();
  });

  it('resolves gallery mode without a share, spotlight, or speaker', () => {
    const scores = engine.evaluate(input());

    expect(scores.resolvedMode).toBe('gallery');
    expect(scores.galleryScore).toBe(DEFAULT_LAYOUT_WEIGHTS.baseGalleryScore);
    expect(scores.presentationScore).toBe(0);
    expect(scores.spotlightScore).toBe(0);
    expect(scores.speakerScore).toBe(0);
  });

  it('gives active screen sharing the highest presentation priority', () => {
    const scores = engine.evaluate(
      input({
        hasScreenShare: true,
        screenShareOwnerId: 'sharer',
        spotlightIds: ['spotlight'],
        activeSpeakerId: 'speaker',
        speakerConfidence: 0.9,
        totalParticipants: 6,
      }),
    );

    expect(scores.resolvedMode).toBe('content');
    expect(scores.presentationScore).toBe(DEFAULT_LAYOUT_WEIGHTS.weightScreenShare);
    expect(scores.presentationScore).toBeGreaterThan(scores.spotlightScore);
    expect(scores.presentationScore).toBeGreaterThan(scores.speakerScore);
  });

  it('promotes speaker mode for a spotlight without a screen share', () => {
    const scores = engine.evaluate(
      input({ spotlightIds: ['spotlight'], activeSpeakerId: 'speaker', speakerConfidence: 0.8 }),
    );

    expect(scores.resolvedMode).toBe('speaker');
    expect(scores.spotlightScore).toBe(DEFAULT_LAYOUT_WEIGHTS.weightSpotlight);
    expect(scores.spotlightScore).toBeGreaterThan(scores.speakerScore);
    expect(scores.spotlightScore).toBeGreaterThan(scores.galleryScore);
  });

  it('keeps the chosen view as the active speaker changes', () => {
    const scores = engine.evaluate(input({ activeSpeakerId: 'speaker', speakerConfidence: 0.85 }));

    expect(scores.resolvedMode).toBe('gallery');
    expect(scores.speakerScore).toBeGreaterThan(scores.galleryScore);
  });

  it('respects a manual layout lock when a share is not forcing content', () => {
    const scores = engine.evaluate(
      input({
        spotlightIds: ['spotlight'],
        activeSpeakerId: 'speaker',
        speakerConfidence: 0.9,
        userLockedMode: 'gallery',
      }),
    );

    expect(scores.resolvedMode).toBe('gallery');
  });

  it('orders the stage as spotlight, pinned, active speaker, then first remote', () => {
    expect(
      engine.resolveStage(
        input({
          spotlightIds: ['spotlight'],
          pinnedIds: ['pinned'],
          activeSpeakerId: 'speaker',
          remoteParticipantIds: ['first-remote', 'second-remote'],
        }),
      ),
    ).toEqual(['spotlight']);

    expect(
      engine.resolveStage(
        input({
          pinnedIds: ['pinned'],
          activeSpeakerId: 'speaker',
          remoteParticipantIds: ['first-remote'],
        }),
      ),
    ).toEqual(['pinned']);

    expect(
      engine.resolveStage(
        input({ activeSpeakerId: 'speaker', remoteParticipantIds: ['first-remote'] }),
      ),
    ).toEqual(['speaker']);

    expect(
      engine.resolveStage(input({ remoteParticipantIds: ['first-remote', 'second-remote'] })),
    ).toEqual(['first-remote']);
  });

  it('arbitrates store mode changes through the layout engine', () => {
    useLayoutStore.getState().reset();
    expect(useLayoutStore.getState().mode).toBe('gallery');

    useLayoutStore.getState().applySpotlight({ ids: ['spotlight'], seq: 1 });
    expect(useLayoutStore.getState().mode).toBe('speaker');

    useLayoutStore.getState().setScreenShareOwner('sharer');
    expect(useLayoutStore.getState().mode).toBe('content');

    useLayoutStore.getState().setScreenShareOwner(null);
    expect(useLayoutStore.getState().mode).toBe('speaker');

    useLayoutStore.getState().applySpotlight({ ids: [], seq: 2 });
    expect(useLayoutStore.getState().mode).toBe('gallery');

    useLayoutStore.getState().setLayoutMode('gallery');
    // Q1 (owner 18:03): a set that adds someone overrides the lock once.
    useLayoutStore.getState().applySpotlight({ ids: ['another-spotlight'], seq: 3 });
    expect(useLayoutStore.getState().mode).toBe('speaker');
  });

  it('stages up to four visible recent speakers, with the smoothed speaker first', () => {
    const participants = ['one', 'two', 'three', 'four', 'five'];
    const recent = ['hidden', 'three', 'one', 'four', 'two', 'five'];
    const multi = input({
      viewMode: 'multi-speaker', activeSpeakerId: 'one', recentSpeakerIds: recent, remoteParticipantIds: participants,
    });
    expect(engine.evaluate(multi).resolvedMode).toBe('multi-speaker');
    expect(engine.resolveStage(multi, new Set(participants))).toEqual(['one', 'three', 'four', 'two']);
    expect(engine.resolveStage({ ...multi, recentSpeakerIds: [] })).toEqual(['one', 'two']);
    expect(engine.resolveStage({ ...multi, pinnedIds: ['five'] })).toEqual(['five']);
    expect(engine.resolveStage({ ...multi, userLockedMode: 'speaker' })).toEqual(['one']);
  });

  it('returns to Dynamic after screen sharing ends', () => {
    useLayoutStore.getState().reset();
    useLayoutStore.getState().setLayoutMode('dynamic');
    expect(useLayoutStore.getState().mode).toBe('dynamic');
    useLayoutStore.getState().setScreenShareOwner('sharer');
    expect(useLayoutStore.getState().mode).toBe('content');
    useLayoutStore.getState().setScreenShareOwner(null);
    expect(useLayoutStore.getState().mode).toBe('dynamic');
  });
});

const tile = (id: string, extra: Partial<LayoutParticipantTile> = {}): LayoutParticipantTile => ({
  id, name: id, stream: null, isLocal: false, isScreen: false,
  videoEnabled: false, audioEnabled: null, speaking: false, ...extra,
});

it('sorts pins, custom order, active speaker, video, then audio-only with stable ties', () => {
  const roster = [
    tile('audio-first'), tile('camera-first', { videoEnabled: true }), tile('speaker'),
    tile('custom'), tile('pin-1'), tile('audio-last'), tile('share', { isScreen: true }), tile('pin-2'),
  ];
  const sorted = featuredOrder(roster, ['pin-2', 'pin-1'], ['custom', 'pin-1', 'missing'], 'speaker');
  expect(sorted.map(person => person.id)).toEqual([
    'pin-2', 'pin-1', 'custom', 'speaker', 'camera-first', 'share', 'audio-first', 'audio-last',
  ]);
});

it('moves to the target slot, retaining earlier slots and leaving the tail automatic', () => {
  expect(moveTile(['a', 'b', 'c', 'd', 'e'], 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
  expect(moveTile(['a', 'b', 'c', 'd', 'e'], 'b', 'd')).toEqual(['a', 'c', 'd', 'b']);
  expect(moveTile(['a'], 'missing', 'a')).toBeNull();
  expect(moveTile(['a'], 'a', 'a')).toBeNull();
});

it('packs Dynamic into balanced full-width rows of cells near the upright 3:4 camera shape', () => {
  expect(packDynamicRows(0, 1200, 600)).toEqual([]);
  expect(packDynamicRows(1, 1200, 600)).toEqual([1]);
  expect(packDynamicRows(5, 1200, 600)).toEqual([5]);
  expect(packDynamicRows(5, 360, 620)).toEqual([2, 2, 1]);
  expect(packDynamicRows(9, 1200, 600)).toEqual([5, 4]);
});

it('sorts by display name across camera and audio-only tiles, keeping pins first and ties stable', () => {
  const roster = [
    tile('zed', { name: 'Zed', videoEnabled: true }),
    tile('bea', { name: 'bea' }),
    tile('ada-one', { name: 'Ada' }),
    tile('ada-two', { name: 'ada', videoEnabled: true }),
    tile('pin', { name: 'Yue' }),
  ];
  const order = featuredOrder(roster, ['pin'], [], 'zed', 'alphabetical');
  expect(order.map(person => person.id)).toEqual(['pin', 'ada-one', 'ada-two', 'bea', 'zed']);
});

it('resets a dragged gallery to its selected automatic order from the first page', () => {
  useLayoutStore.getState().reset();
  useLayoutStore.getState().setGalleryOrder('alphabetical');
  useLayoutStore.getState().setGalleryPage(1);
  useLayoutStore.getState().reorderTiles(['a', 'b', 'c'], 'b', 'a');
  expect(useLayoutStore.getState().customOrder).toEqual(['b', 'a']);
  useLayoutStore.getState().resetGalleryOrder();
  const { customOrder, galleryOrder, galleryPage } = useLayoutStore.getState();
  expect({ customOrder, galleryOrder, galleryPage }).toEqual({
    customOrder: [], galleryOrder: 'alphabetical', galleryPage: 0,
  });
  expect(featuredOrder([tile('b'), tile('a'), tile('c')], [], customOrder, 'b', galleryOrder).map(person => person.id))
    .toEqual(['a', 'b', 'c']);
});

it('resets dragged pins to pin order while retaining later pin and unpin actions', () => {
  const store = useLayoutStore.getState();
  store.reset();
  for (const id of ['a', 'b', 'c']) store.pinParticipant(id);
  store.reorderTiles(['a', 'b', 'c'], 'b', 'a');
  expect(useLayoutStore.getState().pinnedIds).toEqual(['b', 'a', 'c']);
  store.pinParticipant('c');
  store.pinParticipant('d');
  store.resetGalleryOrder();
  expect(useLayoutStore.getState().pinnedIds).toEqual(['a', 'b', 'd']);
});

it('filters self and audio-only independently while keeping local and remote shares', () => {
  const roster = [
    tile('self', { isLocal: true, videoEnabled: true }), tile('audio'), tile('camera', { videoEnabled: true }),
    tile('self.share', { isLocal: true, isScreen: true }), tile('remote.share', { isScreen: true }),
  ];
  expect(filterLayoutTiles(roster, true, false).map(t => t.id)).toEqual(['audio', 'camera', 'self.share', 'remote.share']);
  expect(filterLayoutTiles(roster, false, true).map(t => t.id)).toEqual(['self', 'camera', 'self.share', 'remote.share']);
  expect(filterLayoutTiles(roster, true, true).map(t => t.id)).toEqual(['camera', 'self.share', 'remote.share']);
});
