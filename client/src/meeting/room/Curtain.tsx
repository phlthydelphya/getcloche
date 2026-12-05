import { useEffect, useRef } from 'react';
import clocheMark from '@latch/cloche-ds/marks/cloche.svg?raw';
import { Mark, drawable } from '../../ds/Mark';
import { useMediaQuery } from './useMediaQuery';
import './curtain.css';

export type CurtainProps = {
  state: 'arriving' | 'leaving';
  onDone: () => void;
  /** Sit inside a frame instead of covering the screen. */
  contained?: boolean;
};

/** How long the leaving curtain is up. It is the curtain's fade (--cl-dur-draw-short in
    curtain.css) plus a moment for the label; if that token moves, this moves with it. The one timer here is the
    one that ends the animation. */
const CURTAIN_MS = 520;

/** The cloche mark with its strokes measured for drawing (curtain.css). */
const CLOCHE = drawable(clocheMark);

function CurtainContents({ draw = false }: { draw?: boolean }) {
  return (
    <div className="latch-curtain-inner">
      <Mark svg={CLOCHE} size={56} className={draw ? 'latch-curtain-mark latch-curtain-mark--draw' : 'latch-curtain-mark'} />
      <p className="latch-curtain-label">Settling in…</p>
    </div>
  );
}

/** A pending route keeps the same ground and the cloche, drawn and still. */
export function PageLoading() {
  return <div className="boot latch-curtain" role="status"><CurtainContents /></div>;
}

/** The ground-coloured layer between screens: the Lines cloche drawing in once over "Settling in…"
    (design/BRAND.md §11): the plate first, then the cover closing over it, then the knob. Under
    reduced motion it renders nothing and says it is done on the next frame; in Still mode the
    cloche is already drawn. It is aria-hidden and it traps no focus. */
export function Curtain({ state, onDone, contained = false }: CurtainProps) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const shown = state === 'leaving';
  const said = useRef(false);

  useEffect(() => {
    if (reduced) {
      const frame = requestAnimationFrame(() => {
        if (!said.current) {
          said.current = true;
          onDone();
        }
      });
      return () => cancelAnimationFrame(frame);
    }
    if (!shown) return;
    const timer = setTimeout(() => {
      if (!said.current) {
        said.current = true;
        onDone();
      }
    }, CURTAIN_MS);
    return () => clearTimeout(timer);
  }, [reduced, shown, onDone]);

  if (reduced) return null;

  return (
    <div
      className={`latch-curtain${shown ? '' : ' latch-curtain--hidden'}${contained ? ' latch-curtain--contained' : ''}`}
      aria-hidden="true"
    >
      <CurtainContents draw={shown} />
    </div>
  );
}
