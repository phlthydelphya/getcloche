/**
 * Reads an invite secret from the URL fragment into memory and removes it from
 * the address bar and history entry. The legacy client has no invite flow yet;
 * the value is returned so a future caller can hold it in memory only.
 */
export function consumeInviteFragment(win: Window = window): string | null {
  const raw = win.location.hash.replace(/^#/, '');
  if (!raw) return null;
  win.history.replaceState(null, '', win.location.pathname + win.location.search);
  return raw;
}

export { parseInviteFragment, formatInviteFragment, InviteFormatError } from '../admission/invite';
export type { ParsedInviteFragment, FormatInviteOptions, InviteFormatReason } from '../admission/invite';
