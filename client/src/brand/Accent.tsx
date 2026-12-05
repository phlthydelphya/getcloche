import type { ReactNode } from 'react';

export type AccentProps = { children: ReactNode };

/** The accent serif: Fraunces italic on a few words inside a sans headline. Styling only, so the
    headline's text reads the same to a screen reader. Never a whole headline, at most one a screen. */
export function Accent({ children }: AccentProps) {
  return <span className="latch-accent">{children}</span>;
}
