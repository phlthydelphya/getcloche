/**
 * Host reclaim: the host link goes to the clipboard only when the host asks, and this tab
 * remembers, in memory only, that it put it there. Ending the meeting wipes the clipboard, so a
 * dead host link doesn't linger to be pasted somewhere by mistake. Nothing is stored anywhere.
 */
let copied = false;

export async function copyHostLink(link: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(link);
    copied = true;
    return true;
  } catch {
    return false;
  }
}

/** Clears the clipboard if this tab put the host link there. Best effort: a browser that refuses
    the write leaves the clipboard as it was. */
export function wipeCopiedHostLink(): void {
  if (!copied) return;
  copied = false;
  try {
    void navigator.clipboard?.writeText('').catch(() => {});
  } catch {
    /* no clipboard */
  }
}
