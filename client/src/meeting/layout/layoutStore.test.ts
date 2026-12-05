import { act } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { useLayoutStore } from './layoutStore';

beforeEach(() => {
  useLayoutStore.getState().reset();
});

it('tracks mode changes and the previous mode', () => {
  act(() => useLayoutStore.getState().setLayoutMode('speaker'));

  expect(useLayoutStore.getState().mode).toBe('speaker');
  expect(useLayoutStore.getState().previousMode).toBe('gallery');

  act(() => useLayoutStore.getState().setLayoutMode('content'));
  expect(useLayoutStore.getState().previousMode).toBe('speaker');
});

it('stores drag order until participants leave or the room resets', () => {
  store().pinParticipant('a');
  store().pinParticipant('b');
  store().reorderTiles(['a', 'b', 'c', 'd'], 'd', 'c');
  expect(store().customOrder).toEqual(['a', 'b', 'd', 'c']);
  expect(store().pinnedIds).toEqual(['a', 'b']);
  expect(store().mode).toBe('gallery');
  store().reorderTiles(['a', 'b', 'd', 'c'], 'b', 'a');
  expect(store().pinnedIds).toEqual(['b', 'a']);
  store().pruneCustomOrder(new Set(['a', 'b', 'c']));
  expect(store().customOrder).toEqual(['b', 'a', 'c']);
  store().reset();
  expect(store().customOrder).toEqual([]);
});

it('toggles stage focus locally and resets it when the last share ends', () => {
  store().setLayoutMode('speaker');
  store().setScreenShareOwner('a');
  store().toggleStageFocus();
  expect(store()).toMatchObject({ viewMode: 'speaker', stageFocus: 'gallery', mode: 'content' });
  store().setScreenShareOwner('b');
  expect(store().stageFocus).toBe('gallery');
  store().toggleStageFocus();
  expect(store().stageFocus).toBe('content');
  store().toggleStageFocus();
  store().setScreenShareOwner(null);
  expect(store()).toMatchObject({ stageFocus: 'content', mode: 'speaker' });
});

it('enters and leaves content mode around a screen share', () => {
  act(() => useLayoutStore.getState().setLayoutMode('speaker'));

  act(() => useLayoutStore.getState().setScreenShareOwner('host-1'));
  expect(useLayoutStore.getState().mode).toBe('content');
  expect(useLayoutStore.getState().screenShareOwnerId).toBe('host-1');

  act(() => useLayoutStore.getState().setScreenShareOwner(null));
  expect(useLayoutStore.getState().mode).toBe('speaker');
  expect(useLayoutStore.getState().screenShareOwnerId).toBeNull();
});

it('keeps global layout state when the page changes', () => {
  act(() => {
    useLayoutStore.getState().pinParticipant('pinned');
    useLayoutStore.getState().applySpotlight({ ids: ['spotlit'], seq: 1 });
    useLayoutStore.getState().setActiveSpeaker('speaker');
    useLayoutStore.getState().setGalleryPage(2);
  });

  expect(useLayoutStore.getState().pinnedIds).toEqual(['pinned']);
  expect(useLayoutStore.getState().spotlightIds).toEqual(['spotlit']);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('speaker');
  expect(useLayoutStore.getState().isPipEnabled).toBe(true);

  act(() => useLayoutStore.getState().setGalleryPage(0));

  expect(useLayoutStore.getState().pinnedIds).toEqual(['pinned']);
  expect(useLayoutStore.getState().spotlightIds).toEqual(['spotlit']);
  expect(useLayoutStore.getState().activeSpeakerId).toBe('speaker');
  expect(useLayoutStore.getState().isPipEnabled).toBe(true);
});

it('does not allow a negative gallery page', () => {
  act(() => useLayoutStore.getState().setGalleryPage(-3));
  expect(useLayoutStore.getState().galleryPage).toBe(0);
});

it('only changes presentation mode while content mode is active', () => {
  act(() => useLayoutStore.getState().setPresentationMode('pip'));
  expect(useLayoutStore.getState().presentationMode).toBe('side-by-side');

  act(() => useLayoutStore.getState().setLayoutMode('content'));
  act(() => useLayoutStore.getState().setPresentationMode('pip'));
  expect(useLayoutStore.getState().presentationMode).toBe('pip');
});

it('keeps presentation mode, active speaker, and confidence across page changes', () => {
  act(() => {
    useLayoutStore.getState().setActiveSpeaker('speaker', 0.73);
    useLayoutStore.getState().setLayoutMode('content');
    useLayoutStore.getState().setPresentationMode('over-below');
    useLayoutStore.getState().setGalleryPage(2);
  });

  expect(useLayoutStore.getState().presentationMode).toBe('over-below');
  expect(useLayoutStore.getState().activeSpeakerId).toBe('speaker');
  expect(useLayoutStore.getState().speakerConfidence).toBe(0.73);

  act(() => useLayoutStore.getState().setGalleryPage(0));

  expect(useLayoutStore.getState().presentationMode).toBe('over-below');
  expect(useLayoutStore.getState().activeSpeakerId).toBe('speaker');
  expect(useLayoutStore.getState().speakerConfidence).toBe(0.73);
});

// Design rev 2.2 §6, client tests C2–C5b (docs/design/2026-09-27-ux01-pin-spotlight.md).
const store = () => useLayoutStore.getState();
const pinAll = (ids: string[]) => act(() => ids.forEach((id) => store().pinParticipant(id)));
const nine = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'];

it('C2 (Q1): an add with a new seq overrides a gallery lock once; a repeat or a removal does not', () => {
  act(() => store().setLayoutMode('gallery'));
  expect(store().mode).toBe('gallery');

  act(() => {
    expect(store().applySpotlight({ ids: ['a', 'b'], seq: 1 })).toBe(true);
  });
  expect(store().mode).toBe('speaker');

  act(() => store().setLayoutMode('gallery'));
  act(() => {
    expect(store().applySpotlight({ ids: ['a', 'b'], seq: 1 })).toBe(false);
  });
  expect(store().mode).toBe('gallery');

  act(() => {
    expect(store().applySpotlight({ ids: ['a'], seq: 2 })).toBe(true);
  });
  expect(store().spotlightIds).toEqual(['a']);
  expect(store().mode).toBe('gallery');

  // A stale set replayed after a reconnect adds b back, but its seq is old.
  act(() => {
    expect(store().applySpotlight({ ids: ['a', 'b'], seq: 1 })).toBe(false);
  });
  expect(store().spotlightIds).toEqual(['a']);
  expect(store().mode).toBe('gallery');
});

it('C2 (Q1): a content lock holds while a share is on', () => {
  act(() => {
    store().setScreenShareOwner('sharer');
    store().setLayoutMode('content');
    store().applySpotlight({ ids: ['a'], seq: 1 });
  });
  expect(store().mode).toBe('content');
  expect(store().userLockedMode).toBe('content');
});

it('C3: a set with a lower seq than the last one applied is ignored', () => {
  act(() => {
    store().applySpotlight({ ids: ['a'], seq: 5 });
    expect(store().applySpotlight({ ids: ['b'], seq: 4 })).toBe(false);
  });
  expect(store().spotlightIds).toEqual(['a']);
  expect(store().spotlightSeq).toBe(5);
});

it('C4: with the toggle off and no grant a second pin is refused; a grant allows 9, not 10', () => {
  act(() => store().setMultiPin({ all: false }));
  pinAll(['a', 'b']);
  expect(store().pinnedIds).toEqual(['a']);

  act(() => {
    store().unpinAll();
    store().setMultiPin({ granted: true });
  });
  pinAll([...nine, 'p10']);
  expect(store().pinnedIds).toEqual(nine);
});

it('C4: the host gets 9 pins without a grant or the toggle', () => {
  act(() => store().setMultiPin({ all: false, granted: false, isHost: true }));
  pinAll([...nine, 'p10']);
  expect(store().pinnedIds).toEqual(nine);
});

it('C5: a revoke trims the pins to the first one', () => {
  act(() => store().setMultiPin({ all: false, granted: true }));
  pinAll(['a', 'b', 'c']);
  act(() => store().setMultiPin({ granted: false }));
  expect(store().pinnedIds).toEqual(['a']);
});

it('C5b: the toggle alone allows 9; turning it off trims only members with no grant', () => {
  expect(store().multiPin).toEqual({ all: true, granted: false, isHost: false });
  pinAll(nine);
  expect(store().pinnedIds).toEqual(nine);
  act(() => store().setMultiPin({ all: false }));
  expect(store().pinnedIds).toEqual(['p1']);

  act(() => {
    store().reset();
    store().setMultiPin({ granted: true });
  });
  pinAll(nine);
  act(() => store().setMultiPin({ all: false }));
  expect(store().pinnedIds).toEqual(nine);

  act(() => {
    store().reset();
    store().setMultiPin({ isHost: true });
  });
  pinAll(nine);
  act(() => store().setMultiPin({ all: false }));
  expect(store().pinnedIds).toEqual(nine);
});
