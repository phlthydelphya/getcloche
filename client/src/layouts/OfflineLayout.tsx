import type { ReactNode } from 'react';
import { DoorDisc, DoorwayFrame } from '../doorways/DoorwayFrame';
import { BackToStart } from '../doorways/EndingDoor';

export type OfflineLayoutProps = {
  /** Which page (offline, unreachable, not-loaded, call-not-started); styling hooks only. */
  kind: string;
  /** The page's name in the header, repeated over the headline. */
  chip: string;
  title: ReactNode;
  lede: ReactNode;
  /** The panel's line above Try again, where there is more to say than the lede. */
  body?: ReactNode;
  onRetry: () => void;
};

/** The pages for when something stands in the way: offline, the room out of reach, a page that
    didn't load, a call that couldn't start. The doorway page, as the endings and the no-room page
    are (the Offline board): a line at rest drawn on its disc, which needs no download, Try again
    and the quiet way back to the start. */
export function OfflineLayout({ kind, chip, title, lede, body, onRetry }: OfflineLayoutProps) {
  return (
    <DoorwayFrame
      kind={kind}
      chip={chip}
      title={title}
      lede={lede}
      art={<DoorDisc mark="rest" tone="cream" label="A line at rest" />}
      panel={
        <>
          {body ? <p className="door-panel-text">{body}</p> : null}
          <div className="door-actions">
            <button type="button" className="cl-btn cl-btn--primary door-cta" onClick={onRetry}>Try again</button>
            <BackToStart quiet />
          </div>
        </>
      }
    />
  );
}
