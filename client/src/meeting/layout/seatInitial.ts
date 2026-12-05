/** A resting camera's seat, as the beta mockups' Room boards draw it (owner's pick, 2026-12-04):
    the person's initial on a fruit disc. Your own seat is tangerine; everyone else's tone is
    picked from their id (FNV-1a), so it never changes mid-call and every device shows the same
    person in the same colour. The id never leaves this device. */
export type SeatTone = 'tangerine' | 'pistachio' | 'limoncello' | 'mousse';

const OTHERS: readonly SeatTone[] = ['pistachio', 'limoncello', 'mousse'];

export function seatToneFor(id: string, isYou: boolean): SeatTone {
  if (isYou) return 'tangerine';
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return OTHERS[hash % OTHERS.length];
}

/** The first letter of a name, as a person would write it (a whole grapheme, so an accented or
    non-Latin first letter stays whole), upper-cased; a blank name shows nothing. */
export function initialOf(name: string): string {
  const first = [...name.trim()][0] ?? '';
  return first.toLocaleUpperCase();
}
