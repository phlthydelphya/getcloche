import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DoorAccent, DoorDisc, DoorwayFrame } from '../doorways/DoorwayFrame';
import { BackToStart, DoorQuote, StruckAddress } from '../doorways/EndingDoor';
import { createRoom, openPassNotice, PassRequiredError } from '../routes/createRoom';

/** Doorway 1e (UI Pass 2), split as on the walkthrough's boards. `invalid`: the address can't be
    a room at all. `gone`: it could be one, but the server has no room there; a room that has
    ended and a code off by a letter look the same to it, so the page leads with the likelier
    one and the lede names the other. Pull up a chair works as on the front page, except on the
    bootstrap's unknown-host screen (canOpen false). */
export function NotFound({ canOpen = true, reason = 'invalid' }: { canOpen?: boolean; reason?: 'invalid' | 'gone' }) {
  const gone = reason === 'gone';
  const code = typeof location === 'undefined' ? '' : location.pathname.replace(/^\/+|\/+$/g, '');
  return (
    <DoorwayFrame
      kind="not-found"
      chip={gone ? 'Cover closed' : 'At the door'}
      title={gone ? <>Everyone has <DoorAccent>stepped out.</DoorAccent></> : <>No room at <DoorAccent>this address.</DoorAccent></>}
      lede={gone
        ? 'When everyone steps out, the room is gone. Nothing said in it was kept. If the room should still be open, check the link for a missing letter.'
        : 'The link may be missing a letter. Check it, or ask the host for a fresh one.'}
      art={<DoorDisc mark="cloche" tone="limoncello" label="The Cloche cover, set down on its plate" />}
      panel={
        <>
          <StruckAddress code={code} />
          {canOpen ? <OpenRoom /> : <div className="door-actions"><BackToStart /></div>}
        </>
      }
      foot={<DoorQuote set={gone ? 'ended' : 'notFound'} />}
    />
  );
}

/** Pull up a chair, as on the front page. Its own component because it needs the router, which the
    bootstrap's unknown-host screen sits outside of (and a room can't be opened there anyway).
    The walkthrough's last page (LookInside.tsx) uses it too, with its own note. */
export function OpenRoom({ note = 'Rooms are one-time. A new one takes a moment.' }: { note?: string }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function open() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const made = await createRoom();
      navigate(`/${made.roomId}#${made.secretText}`);
    } catch (err) {
      if (err instanceof PassRequiredError) return openPassNotice();
      setFailed(true);
      setBusy(false);
    }
  }
  return (
    <>
      <div className="door-actions">
        <button type="button" className="cl-btn cl-btn--primary door-cta" aria-busy={busy || undefined} onClick={open}>{busy ? 'Settling in…' : 'Pull up a chair'}</button>
        <BackToStart quiet />
      </div>
      {failed ? <p className="door-error" role="alert">We couldn’t open a room. Try again.</p> : null}
      <p className="door-note">{note}</p>
    </>
  );
}
