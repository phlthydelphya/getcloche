import type { ReactNode } from 'react';
import letInMark from '@latch/cloche-ds/marks/let-in.svg?raw';
import { Mark } from '../../ds/Mark';
import { Wordmark } from '../../ds/Wordmark';
import { groupRoomCode } from './callClock';
import { useMediaQuery } from './useMediaQuery';

export type RoomLayout = 'stack' | 'sheet';

export type RoomFrameProps = {
  edition: 'consumer' | 'enterprise';
  peopleCount: number;
  status: ReactNode;
  /** Right of the header, for example the call timer. */
  meta?: string;
  /** The name the host gave the room. It lives only in the link, never on the server. */
  roomName?: string;
  /** The room's code (its address), shown in groups of four. */
  roomCode?: string;
  /** The header's Layout menu (view, presentation mode, Swap stage, which share), room redesign R7. */
  views?: ReactNode;
  /** The header's Share this room (the Room board), for those who may share the link: it opens and
      closes the share panel, as More's item does. Without it there is no button. */
  share?: { open: boolean; onToggle: () => void };
  notices?: ReactNode;
  stage: ReactNode;
  dock: ReactNode;
  flyouts?: ReactNode;
};

const headCount = (peopleCount: number) => (peopleCount <= 1 ? 'Just you' : `${peopleCount} people here`);

/** The room frame (room redesign R1-R3, the Lines Room board): the room fills the window. The
    header across its top carries the wordmark, the room's name and code over the timer and head
    count, the privacy mark in the middle, the Layout menu and Share this room; under it the stage
    with the dock, and the flyout column beside it. The frame never scrolls; only panel bodies do. */
export function RoomFrame({ edition, peopleCount, status, meta, roomName, roomCode, views, share, notices, stage, dock, flyouts }: RoomFrameProps) {
  const room = useMediaQuery('(min-width: 720px)');
  const layout: RoomLayout = room ? 'stack' : 'sheet';
  const name = roomName?.trim();
  return (
    <div className="latch-room" data-latch-theme={edition} data-layout={layout} lang="en">
      <div className="latch-room-sheet">
        <header className="latch-room-header">
          {/* Inside a room the wordmark is only the name, never a way out (owner, 2026-12-04):
              Step out is the one door, so nobody leaves a call by clicking the logo. */}
          <span className="latch-room-home"><Wordmark /></span>
          {/* The Room board's corner: the room's name (and code) over one quiet line, the timer
              and the head count. */}
          <div className="latch-room-id">
            {name || roomCode ? (
              <p className="latch-room-title">
                {name ? <span className="latch-room-name">{name}</span> : null}
                {roomCode ? (
                  <span className="latch-room-code" aria-label={`Room code ${roomCode}`}>
                    {groupRoomCode(roomCode)}
                  </span>
                ) : null}
              </p>
            ) : null}
            <div className="latch-room-line">
              {meta ? <p className="latch-room-meta">{meta}</p> : null}
              <h1 className="latch-room-heading" tabIndex={-1}>{headCount(peopleCount)}</h1>
            </div>
          </div>
          <div className="latch-room-status">{status}</div>
          {views ? <div className="latch-room-views">{views}</div> : null}
          {share ? (
            <button type="button" className="cl-btn cl-btn--secondary latch-room-share" aria-expanded={share.open} onClick={share.onToggle}>
              <Mark svg={letInMark} size={18} />
              <span className="latch-room-share-label">Share this room</span>
            </button>
          ) : null}
        </header>
        <div className="latch-room-body">
          <section className="latch-room-stage" aria-label="The room">
            {notices ? <div className="latch-room-notices">{notices}</div> : null}
            <div className="latch-room-tiles">
              {stage}
            </div>
            {dock}
          </section>
          {flyouts ? <div className="latch-room-flyouts">{flyouts}</div> : null}
        </div>
      </div>
    </div>
  );
}
