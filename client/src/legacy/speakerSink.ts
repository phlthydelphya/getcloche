type Sinkable = HTMLMediaElement & { setSinkId(id: string): Promise<void> };

/**
 * Plays the call through the speaker chosen on Getting ready: every audio element the call puts
 * in `container` (people's voices and shared-screen sound, which app.js adds to #grid) is pointed
 * at `speakerId`, now and as they arrive. Nothing changes where the browser can't choose a
 * speaker, or when the choice is the system default ('').
 */
export function routeToSpeaker(container: HTMLElement, speakerId: string): () => void {
  if (!speakerId || typeof HTMLMediaElement === 'undefined' || !('setSinkId' in HTMLMediaElement.prototype)) {
    return () => {};
  }
  const route = (el: Element) => {
    if (el instanceof HTMLAudioElement) void (el as Sinkable).setSinkId(speakerId).catch(() => {});
  };
  container.querySelectorAll('audio').forEach(route);
  const observer = new MutationObserver(records => {
    for (const record of records) {
      record.addedNodes.forEach(node => {
        if (!(node instanceof Element)) return;
        route(node);
        node.querySelectorAll('audio').forEach(route);
      });
    }
  });
  observer.observe(container, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/** Slice 1: a mid-call change back to the system default. Audio added later starts there anyway. */
export function resetSpeaker(container: HTMLElement): void {
  if (typeof HTMLMediaElement === 'undefined' || !('setSinkId' in HTMLMediaElement.prototype)) return;
  container.querySelectorAll('audio').forEach(el => void (el as Sinkable).setSinkId('').catch(() => {}));
}
