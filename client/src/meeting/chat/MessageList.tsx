import type { ChatMessage } from './types';

export type MessageListProps = {
  messages: ChatMessage[];
  unnamedLabel: string;
  /** Tests pass a fixed formatter. Default: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format */
  formatTime?: (ts: number) => string;
};

/** Our own message, sent as the room changed: it may not have reached anyone (room) or them (DM, spec §5.6). */
const MAY_NOT_HAVE_ARRIVED_ROOM = 'Sent as the room changed. It may not have reached anyone.';
const MAY_NOT_HAVE_ARRIVED_DM = 'Sent as the room changed. It may not have reached them.';
const NOT_SENT: Record<NonNullable<ChatMessage['notSent']>, string> = {
  rate: 'Not sent. Give it a moment, then send it again.',
  size: 'Not sent. It’s too long.',
  offline: 'Not sent. The call isn’t connected.',
  gone: 'Not sent. They’ve left the room.',
  off: 'Not sent. The host turned off chat for guests.',
};

const formatClock = (ts: number): string =>
  new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(ts);

/** A sender's clock is only display material, and it can be junk: a date built from one throws on
    toISOString, and Intl throws on it too, so the guard is what keeps the list on screen. */
function hasReadableTime(ts: number): boolean {
  return Number.isFinite(ts) && !Number.isNaN(new Date(ts).getTime());
}

/** The active thread's messages in the order they were given. Order belongs to the caller, so this
    only maps: it never sorts, never groups, and renders every body as text. */
export function MessageList({ messages, unnamedLabel, formatTime = formatClock }: MessageListProps) {
  if (messages.length === 0) return <p className="latch-chat-empty">No messages yet.</p>;
  return (
    <ol className="latch-chat-list" role="log" aria-label="Messages">
      {messages.map(message => {
        const showTime = hasReadableTime(message.ts);
        return (
          <li
            className="latch-chat-message"
            data-from-you={message.fromYou ? 'true' : 'false'}
            data-private={message.threadId === 'room' ? undefined : 'true'}
            key={message.id}
          >
            <span className="latch-chat-from">
              {message.fromYou ? 'You' : (message.fromName ?? unnamedLabel)}
            </span>
            {message.fromHost ? <span className="latch-chat-badge">Host</span> : null}
            {!message.fromYou && message.claimedName !== undefined && message.claimedName !== message.fromName ? (
              <span className="latch-chat-claimed">{message.claimedName}</span>
            ) : null}
            {showTime ? (
              <time className="latch-chat-time" dateTime={new Date(message.ts).toISOString()}>
                {formatTime(message.ts)}
              </time>
            ) : null}
            <p className="latch-chat-body">{message.body}</p>
            {message.notSent ? (
              <p className="latch-chat-note">{NOT_SENT[message.notSent]}</p>
            ) : message.mayNotHaveArrived ? (
              <p className="latch-chat-note">
                {message.threadId === 'room' ? MAY_NOT_HAVE_ARRIVED_ROOM : MAY_NOT_HAVE_ARRIVED_DM}
              </p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}