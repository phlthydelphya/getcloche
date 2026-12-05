import type { CSSProperties } from 'react';
import lockup from '@latch/cloche-ds/logos/cloche-wordmark.svg?raw';
import { BRAND_NAME } from '../brand/name';
import { inlineSvg } from './Mark';
import './ds.css';

/** The one name component (design/BRAND.md §2): the Lines lockup, the cloche mark beside the name
    in Nunito 700, drawn as a file (design/cloche-ds/logos/cloche-wordmark.svg) and inlined so it
    inks in the text colour with its plate in --cl-accent. The name is the accessible text, hidden
    from sight; the drawing is decorative. The name comes from one place (brand/name.ts) and
    carries no mark until counsel clears it. */
export type WordmarkProps = {
  /** The name's type size in CSS pixels; the drawing is 4.473 of it wide (ds.css). Leave it out
      to size from --ds-wordmark-size in CSS, 24px unless a page sets it. */
  size?: number;
  className?: string;
};

const LOCKUP = inlineSvg(lockup);

export function Wordmark({ size, className }: WordmarkProps) {
  const style = size === undefined ? undefined : ({ '--ds-wordmark-size': `${size}px` } as CSSProperties);
  return (
    <span className={className ? `ds-wordmark ${className}` : 'ds-wordmark'} style={style}>
      <span className="ds-wordmark-name">{BRAND_NAME}</span>
      <span className="ds-wordmark-art" aria-hidden="true" dangerouslySetInnerHTML={{ __html: LOCKUP }} />
    </span>
  );
}
