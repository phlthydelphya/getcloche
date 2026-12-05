import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DoorAccent, DoorDisc, DoorwayFrame, type DoorMarkName, type DoorTone } from './DoorwayFrame';
import { pickQuote, type QuoteSet } from './endingQuotes';

/** How a call ended for this person: the host closed the room for everyone, the host showed
    them out, or they stepped out on their own. */
export type Ending = 'ended' | 'removed' | 'left';

type Page = {
  chip: string;
  title: ReactNode;
  lede: string;
  /** The closing note; `onward` replaces it when there is no way back in. */
  body: string;
  onward?: string;
  art: { mark: DoorMarkName; tone: DoorTone; label: string };
};

/** Fixed copy. The page takes no reason, error or id, so nothing technical can reach it. */
const PAGES: Record<Ending, Page> = {
  ended: {
    chip: 'Cover closed',
    title: <>Everyone has <DoorAccent>stepped out.</DoorAccent></>,
    lede: 'The host closed the room for everyone. Nothing said in it was kept.',
    body: 'Thanks for being here. Your keys for this room are gone from this device.',
    art: { mark: 'cloche', tone: 'limoncello', label: 'The Cloche cover, set down on its plate' },
  },
  removed: {
    chip: 'Shown out',
    title: <>You’ve been shown <DoorAccent>the door.</DoorAccent></>,
    lede: 'The host asked you to leave the room. The door has closed behind you.',
    body: 'Your keys for this room are gone from this device.',
    art: { mark: 'door', tone: 'chocolate', label: 'A door, closed behind you' },
  },
  left: {
    chip: 'Stepped out',
    title: <>You’ve stepped <DoorAccent>out.</DoorAccent></>,
    lede: 'The room carries on without you. Nothing said in it was kept.',
    body: 'Lights still on. Thanks for being here. Come back in whenever you like.',
    onward: 'Thanks for being here. Open a new room whenever you like.',
    art: { mark: 'leave', tone: 'pistachio', label: 'A line going out the other side of the door' },
  },
};

/** What the host who closed the room reads instead of the guests' line. */
const HOST_ENDED_LEDE = 'You closed the room for everyone. Nothing said in it was kept.';

/** Doorway 1f: the endings, from the Ending board. The doorway page with an ending's mark drawn
    on its disc, the room's address struck through, a borrowed line, and a closing note. Only a guest who stepped out is offered Come back in: the host decided the other two,
    and a host's seat ends when it leaves. The headline takes the focus when the page arrives, so
    a screen reader lands on the sentence rather than on the first button. */
export function EndingDoor({ ending, roomId, onComeBack, host = false }: { ending: Ending; roomId: string; onComeBack?: () => void; host?: boolean }) {
  const page = PAGES[ending];
  // Only the host can close the room for everyone, so the host is told it was their own doing.
  const lede = host && ending === 'ended' ? HOST_ENDED_LEDE : page.lede;
  const back = ending === 'left' ? onComeBack : undefined;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, [ending]);
  return (
    <DoorwayFrame
      guide
      kind={ending}
      chip={page.chip}
      title={page.title}
      titleRef={title}
      lede={lede}
      art={<DoorDisc {...page.art} stop />}
      panel={
        <>
          <StruckAddress code={roomId} />
          <DoorQuote set={ending} />
          <div className="door-actions">
            {back ? <button type="button" className="cl-btn cl-btn--primary door-cta" data-stop="end" data-in="left" onClick={back}>Come back in</button> : null}
            <BackToStart quiet={!!back} stop={!back} />
          </div>
          <p className="door-note">{back ? page.body : page.onward ?? page.body}</p>
        </>
      }
    />
  );
}

/** The address that no longer opens a room, struck through. Shown on this screen only. */
export function StruckAddress({ code }: { code: string }) {
  const host = typeof location === 'undefined' ? '' : location.host;
  const shown = code ? `${host}/${code.split('-').join(' · ')}` : host;
  return <p className="door-address"><del>{shown}</del></p>;
}

/** The way back to the start: the screen's one filled button where nothing else is offered, or a
    quiet link beside the action that is. */
export function BackToStart({ quiet = false, stop = false }: { quiet?: boolean; stop?: boolean }) {
  const end = stop ? { 'data-stop': 'end', 'data-in': 'left' } : {};
  return <a className={`cl-btn ${quiet ? 'cl-btn--quiet' : 'cl-btn--primary'} door-back`} href="/" {...end}>Back to the start</a>;
}

/** A borrowed line in the margin and the person it's credited to; picked once per page. */
export function DoorQuote({ set }: { set: QuoteSet }) {
  const [quote] = useState(() => pickQuote(set));
  return (
    <figure className="door-quote">
      <blockquote className="door-quote-line"><p>“{quote.line}”</p></blockquote>
      <figcaption className="door-quote-by">— {quote.by}</figcaption>
    </figure>
  );
}
