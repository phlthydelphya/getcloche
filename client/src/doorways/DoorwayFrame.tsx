import { useEffect, useRef, type ReactNode, type Ref } from 'react';
import clocheMark from '@latch/cloche-ds/marks/cloche.svg?raw';
import doorMark from '@latch/cloche-ds/marks/door.svg?raw';
import leaveMark from '@latch/cloche-ds/marks/leave.svg?raw';
import muteMark from '@latch/cloche-ds/marks/mute.svg?raw';
import { HomeMark } from '../brand/HomeMark';
import { drawable } from '../ds/Mark';
import { Wordmark } from '../ds/Wordmark';
import { startGuideLine } from '../pages/guideLine';
import './doorway.css';

export type DoorwayFrameProps = {
  /** Which doorway (password, waiting, not-found); styling hooks only. */
  kind: string;
  /** The page's name in the header, such as "At the door"; also the eyebrow unless one is given. */
  chip?: string;
  /** The small line over the headline, where it differs from the chip. */
  eyebrow?: string;
  /** The headline; pass a <DoorAccent> for the turn in the accent colour. Its text is the page's name. */
  title: ReactNode;
  titleRef?: Ref<HTMLHeadingElement>;
  /** The headline's id, for a dialog's aria-labelledby. */
  titleId?: string;
  lede?: ReactNode;
  /** What stands left of the words: a <DoorDisc>, or the seat with your camera. */
  art: ReactNode;
  /** Under the lede: the fields, the actions and the notes. */
  panel: ReactNode;
  /** After the panel: the small print, a borrowed line. */
  foot?: ReactNode;
  /** The outer element: a page's <main>, or a <div> when the doorway sits over a mounted room. */
  as?: 'main' | 'div';
  /** Runs before the logo takes this person home, where something is open to close cleanly. */
  onHome?: () => void;
  /** Draw the boards' guide line (pages/guideLine.ts) from the wordmark round the stops the page
      marks with data-stop, as Knocking and the endings do. */
  guide?: boolean;
};

/** The doorway page in Lines (the beta mockups' Not found, Offline, Password, Host pass, Waiting
    and Ending boards, 2026-12-03): the wordmark and the page's name over the ground, then the art
    on the left and the words on the right, the eyebrow, a big headline with its accent and the
    lede over the panel. One column on phones. */
export function DoorwayFrame({ kind, chip, eyebrow, title, titleRef, titleId, lede, art, panel, foot, as: Outer = 'main', onHome, guide = false }: DoorwayFrameProps) {
  const over = eyebrow ?? chip;
  const root = useRef<HTMLElement | null>(null);
  useEffect(() => (guide && root.current ? startGuideLine(root.current) : undefined), [guide]);
  return (
    <Outer className="door" data-door={kind} ref={(el: HTMLElement | null) => { root.current = el; }}>
      <header className="door-head">
        <HomeMark onLeave={onHome} data-guide-start={guide || undefined} data-sx="0.134"><Wordmark /></HomeMark>
        {chip ? <span className="door-chip">{chip}</span> : null}
      </header>
      <div className="door-grid">
        <div className="door-art">{art}</div>
        <div className="door-side">
          {over ? <p className="cl-label door-eyebrow">{over}</p> : null}
          <h1 className="door-title" id={titleId} ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</h1>
          {lede ? <p className="door-lede">{lede}</p> : null}
          <div className="door-panel">{panel}</div>
          {foot ? <div className="door-foot">{foot}</div> : null}
        </div>
      </div>
      {guide ? (
        <svg className="door-guide" data-guide-svg aria-hidden="true" width="1" height="1" fill="none">
          <path data-guide-path d="M 0 0" />
          <g data-guide-head transform="translate(-40 -40)" style={{ opacity: 0 }}>
            <circle className="door-guide-halo" r="16" />
            <circle className="door-guide-ring" r="8" />
            <circle className="door-guide-dot" r="3" />
          </g>
        </svg>
      ) : null}
    </Outer>
  );
}

/** The turn inside a doorway headline, in the accent colour. */
export function DoorAccent({ children }: { children: ReactNode }) {
  return <span className="door-accent">{children}</span>;
}

/** The key the password boards draw: a ring and a cut shaft, in the marks' one-circle,
    one-stroke way. */
const KEY_MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M 12 12 A 5 5 0 1 1 2 12 A 5 5 0 1 1 12 12" stroke="currentColor"/>
  <path d="M 12 12 H 22 M 19 12 V 15.5" style="stroke: var(--cl-mark-accent, currentColor)"/>
</svg>`;

const MARKS = { cloche: clocheMark, door: doorMark, leave: leaveMark, rest: muteMark, key: KEY_MARK };

/** Every stroke measured as 1, so doorway.css draws each one in with the same dash. */
const DRAWN = Object.fromEntries(Object.entries(MARKS).map(([k, svg]) => [k, drawable(svg)])) as Record<keyof typeof MARKS, string>;

export type DoorMarkName = keyof typeof MARKS;
export type DoorTone = 'limoncello' | 'cream' | 'chocolate' | 'pistachio' | 'mousse';

/** The boards' art: a fruit disc with one of the marks drawn in at its middle, named for the screen
    reader (the boards' own words, such as "The Cloche cover, set down on its plate"). */
export function DoorDisc({ mark, tone, label, stop = false }: { mark: DoorMarkName; tone: DoorTone; label: string; stop?: boolean }) {
  const lap = stop ? { 'data-stop': 'box', 'data-shape': 'circle', 'data-in': 'top', 'data-out': 'right' } : {};
  return <div className="door-disc-art" data-tone={tone} role="img" aria-label={label} {...lap} dangerouslySetInnerHTML={{ __html: DRAWN[mark] }} />;
}
