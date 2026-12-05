import { useEffect, useRef } from 'react';
import { DoorAccent, DoorDisc, DoorwayFrame } from './DoorwayFrame';

/** Host reclaim: the host link was opened in a new tab while people are still in the room
    without the host. The room's keys know the host by the old tab, and nobody may hand a new
    tab the host's chair, so this tab stays at the door with the one power the link carries: End
    meeting for all. Leave it running steps away and lets the room carry on. */
export function HostPassDoor({ onEndMeeting, onLeave }: { onEndMeeting: () => void; onLeave: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  return (
    <div className="door-overlay" role="dialog" aria-modal="true" aria-labelledby="door-hostpass-title">
      <DoorwayFrame
        as="div"
        kind="host-pass"
        onHome={onLeave}
        chip="Back as host"
        title={<>You’re back. <DoorAccent>The room carried on.</DoorAccent></>}
        titleId="door-hostpass-title"
        titleRef={title}
        lede="People are still inside. Your old tab held your seat’s keys and they left with it, so this tab can’t sit back down. You can still close the room."
        art={<DoorDisc mark="key" tone="mousse" label="A small key, cut for this room only" />}
        panel={
          <div className="door-form">
            <p className="door-panel-text">End the meeting for everyone, or leave it running. While you’re away, nobody new can be let in.</p>
            <div className="door-actions">
              <button type="button" className="cl-btn door-cta door-cta--leave" onClick={onEndMeeting}>End meeting for all</button>
              <button type="button" className="door-textaction" onClick={onLeave}>Leave it running</button>
            </div>
          </div>
        }
      />
    </div>
  );
}
