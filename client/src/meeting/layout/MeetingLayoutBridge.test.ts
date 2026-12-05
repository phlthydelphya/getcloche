import { beforeEach, expect, it } from 'vitest';
import { attachLayoutBridge, toLayoutFeed, type BridgeView } from './MeetingLayoutBridge';
import { useLayoutStore } from './layoutStore';

const local = { id: 'local-stream' } as unknown as MediaStream;
const grace = { id: 'grace-stream' } as unknown as MediaStream;
const screen = { id: 'screen-stream' } as unknown as MediaStream;
const late = { id: 'late-stream' } as unknown as MediaStream;

const view = (overrides: Partial<BridgeView> = {}): BridgeView => ({
  role: 'host',
  mic: true,
  camera: false,
  people: [
    { id: 'me', name: 'Host', isYou: true },
    { id: 'g1', name: 'Grace', isYou: false },
    { id: 'g2', isYou: false },
  ],
  tiles: [{ id: 'g1', stream: grace }],
  localStream: local,
  ...overrides,
});

beforeEach(() => {
  useLayoutStore.getState().reset();
});

it('shows a resting camera as resting when its owner said so, though its stream still arrives', () => {
  const resting = { id: 'g1', name: 'Grace', isYou: false, camera: false };
  const feed = toLayoutFeed(view({ people: [{ id: 'me', name: 'Host', isYou: true }, resting] }));
  expect(feed.tiles[1]).toMatchObject({ id: 'g1', stream: grace, videoEnabled: false });
  const back = toLayoutFeed(view({ people: [{ id: 'me', name: 'Host', isYou: true }, { ...resting, camera: true }] }));
  expect(back.tiles[1]).toMatchObject({ videoEnabled: true });
});

it('shows a remote mic as its owner said it; one that has not said stays unknown', () => {
  const feed = toLayoutFeed(view({ people: [
    { id: 'me', name: 'Host', isYou: true },
    { id: 'g1', name: 'Grace', isYou: false, mic: false },
    { id: 'g2', isYou: false, mic: true },
    { id: 'g3', isYou: false },
  ] }));
  expect(feed.tiles.map(tile => tile.audioEnabled)).toEqual([true, false, true, null]);
});

it('maps self, the roster and the shown video, each stream once', () => {
  const feed = toLayoutFeed(view({ tiles: [{ id: 'g1', stream: grace }, { id: 'g3', stream: late }] }));

  expect(feed.tiles.map((tile) => [tile.id, tile.name, tile.stream, tile.isLocal])).toEqual([
    ['me', 'Host', local, true],
    ['g1', 'Grace', grace, false],
    ['g2', 'Guest', null, false],
    ['g3', 'Guest', late, false],
  ]);
  // Self: the camera and mic the call reports. Remote mic state isn't known here.
  expect(feed.tiles[0]).toMatchObject({ videoEnabled: false, audioEnabled: true });
  expect(feed.tiles[1]).toMatchObject({ videoEnabled: true, audioEnabled: null });
  expect(feed.tiles[2]).toMatchObject({ videoEnabled: false, audioEnabled: null });
  expect(feed.screen).toBeNull();
});

it('names a share after its owner and makes the share independently pinnable', () => {
  const feed = toLayoutFeed(view({ tiles: [{ id: 'g1', stream: grace }, { id: 'g1.share', stream: screen }] }));

  expect(feed.screen).toMatchObject({ id: 'g1.share', name: "Grace's screen", stream: screen, isScreen: true });
  expect(feed.tiles.map((tile) => tile.id)).toEqual(['me', 'g1', 'g2', 'g1.share']);
});

it('keeps pooled shares selectable without a receive slot and drops them on share stop', () => {
  const bridge = attachLayoutBridge();
  const active = view({ remoteShareIds: ['g1', 'g2'], tiles: [{ id: 'g2.share', stream: screen }] });
  bridge.update(active);
  expect(useLayoutStore.getState().screenShareOwnerId).toBe('g1');
  expect(toLayoutFeed(active).screen).toMatchObject({ id: 'g1.share', stream: null });

  const stopped = { ...active, remoteShareIds: [] };
  bridge.update(stopped);
  expect(useLayoutStore.getState().screenShareOwnerId).toBeNull();
  expect(toLayoutFeed(stopped).screens).toEqual([]);
});

it('Slice 6: stage shares are every pinned share in pin order, else the first share', () => {
  const other = { id: 'other-screen' } as unknown as MediaStream;
  const shares = view({ tiles: [{ id: 'g1.share', stream: screen }, { id: 'g2.share', stream: other }] });

  expect(toLayoutFeed(shares).screens.map((tile) => tile.id)).toEqual(['g1.share']);
  expect(toLayoutFeed(shares, 'Guest', ['g2.share', 'g1', 'g1.share']).screens.map((tile) => tile.id))
    .toEqual(['g2.share', 'g1.share']);
  expect(toLayoutFeed(shares, 'Guest', ['g2.share']).screen?.id).toBe('g2.share');
  // A pin on a share that has ended picks nothing; the first live share shows.
  expect(toLayoutFeed(shares, 'Guest', ['gone.share']).screens.map((tile) => tile.id)).toEqual(['g1.share']);
  expect(toLayoutFeed(view()).screens).toEqual([]);
});

it('pushes the share owner and the host seat into the store, and drops pins on people who left', () => {
  const bridge = attachLayoutBridge();
  useLayoutStore.getState().pinParticipant('g1');
  useLayoutStore.getState().pinParticipant('g2');

  bridge.update(view({ tiles: [{ id: 'g1.share', stream: screen }] }));
  expect(useLayoutStore.getState().screenShareOwnerId).toBe('g1');
  expect(useLayoutStore.getState().multiPin.isHost).toBe(true);
  expect(useLayoutStore.getState().mode).toBe('content');

  bridge.update(view({ role: 'guest', people: [{ id: 'me', isYou: true }, { id: 'g2', isYou: false }], tiles: [] }));
  expect(useLayoutStore.getState().screenShareOwnerId).toBeNull();
  expect(useLayoutStore.getState().multiPin.isHost).toBe(false);
  expect(useLayoutStore.getState().pinnedIds).toEqual(['g2']);
});

it('C2 RT2: the server spotlight and multi-pin reach the store; a repeated seq changes nothing', () => {
  const bridge = attachLayoutBridge();
  bridge.update(view({ spotlight: { ids: ['g1'], seq: 2 } }));
  expect(useLayoutStore.getState().spotlightIds).toEqual(['g1']);
  expect(useLayoutStore.getState().spotlightSeq).toBe(2);

  bridge.update(view({ spotlight: { ids: ['g2'], seq: 2 } }));
  expect(useLayoutStore.getState().spotlightIds).toEqual(['g1']);
  expect(useLayoutStore.getState().spotlightSeq).toBe(2);

  bridge.update(view({ multiPin: { all: false, granted: true } }));
  expect(useLayoutStore.getState().multiPin.all).toBe(false);
  expect(useLayoutStore.getState().multiPin.granted).toBe(true);
});

it('MA2: detach ends the call layout state, so no pin, spotlight or share reaches the next room', () => {
  const bridge = attachLayoutBridge();
  bridge.update(view({ tiles: [{ id: 'g1.share', stream: screen }] }));
  useLayoutStore.getState().pinParticipant('g1');
  useLayoutStore.getState().applySpotlight({ ids: ['g2'], seq: 4 });

  bridge.detach();

  const state = useLayoutStore.getState();
  expect(state.pinnedIds).toEqual([]);
  expect(state.spotlightIds).toEqual([]);
  expect(state.spotlightSeq).toBeNull();
  expect(state.screenShareOwnerId).toBeNull();
  expect(state.multiPin.isHost).toBe(false);
  expect(state.mode).toBe('gallery');
});

it('the sharer\'s own share is a share on its own device: a stage screen, the share view, and pinnable', () => {
  const own = { id: 'own-share' } as unknown as MediaStream;
  const feed = toLayoutFeed(view({ localShare: own }));
  expect(feed.screen).toMatchObject({ id: 'me.share', name: 'Your screen', stream: own, isLocal: true, isScreen: true });
  // Someone else's share comes first; your own follows it.
  const both = toLayoutFeed(view({ localShare: own, tiles: [{ id: 'g1', stream: grace }, { id: 'g1.share', stream: screen }] }));
  expect(both.tiles.filter(tile => tile.isScreen).map(tile => tile.id)).toEqual(['g1.share', 'me.share']);
  expect(both.screen?.id).toBe('g1.share');

  const bridge = attachLayoutBridge();
  bridge.update(view({ localShare: own }));
  expect(useLayoutStore.getState().screenShareOwnerId).toBe('me');
  expect(useLayoutStore.getState().mode).toBe('content');
  useLayoutStore.getState().pinParticipant('me.share');
  bridge.update(view({ localShare: own }));
  expect(useLayoutStore.getState().pinnedIds).toEqual(['me.share']);
  // The share ends: the view goes back, and the pin on it goes with it.
  bridge.update(view({ localShare: null }));
  expect(useLayoutStore.getState().screenShareOwnerId).toBeNull();
  expect(useLayoutStore.getState().pinnedIds).toEqual([]);
});
