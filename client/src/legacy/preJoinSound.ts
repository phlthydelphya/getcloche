/** Whether this browser lets a page choose which speaker plays its sound. */
export function canPickSpeaker(): boolean {
  return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
}

const CHIME_MS = 1400;

/**
 * Test sound: a soft two-note chime, played through the chosen speaker where the browser allows
 * it ('' is the system default). Made in the page, so nothing is fetched. Resolves when it ends.
 */
export async function playChime(speakerId: string): Promise<void> {
  const Context = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
  if (!Context) return;
  const context = new Context();
  try {
    const out = context.createMediaStreamDestination();
    const audio = new Audio();
    audio.srcObject = out.stream;
    if (speakerId && canPickSpeaker()) {
      await (audio as HTMLAudioElement & { setSinkId(id: string): Promise<void> }).setSinkId(speakerId).catch(() => {});
    }
    const start = context.currentTime + 0.05;
    for (const [i, frequency] of [659.25, 987.77].entries()) {
      const tone = context.createOscillator();
      const gain = context.createGain();
      tone.type = 'sine';
      tone.frequency.value = frequency;
      const at = start + i * 0.32;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.18, at + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.9);
      tone.connect(gain).connect(out);
      tone.start(at);
      tone.stop(at + 0.95);
    }
    await audio.play().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, CHIME_MS));
    audio.pause();
    audio.srcObject = null;
  } finally {
    void context.close();
  }
}
