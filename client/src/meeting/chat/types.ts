/** 'room' is the everyone thread; 'dm:<personId>' is one person. */
export type ChatThreadId = 'room' | `dm:${string}`;

export type ChatMessage = {
  id: string;
  threadId: ChatThreadId;
  /** Absent while we have no name for the sender. The caller supplies the fallback words. */
  fromName?: string;
  fromYou: boolean;
  body: string;
  /** The sender's clock, ms since 1970. Display only, never used for order, and it may be garbage. */
  ts: number;
  /** Your own direct message, sent just as the room changed, so it may not have reached them (spec §5.6). */
  mayNotHaveArrived?: boolean;
  /** The name the sender gave, shown beside the author and never in its place (amendment §3.2). */
  claimedName?: string;
  /** The sender is the room's host, proven by MLS (latch_host), never by a name. */
  fromHost?: boolean;
  /** Our own message that did not go out: refused by the server for size or rate, or sent with no call. */
  notSent?: 'size' | 'rate' | 'offline' | 'gone' | 'off';
};

export type ChatThread = {
  id: ChatThreadId;
  /** For a 'dm:' thread, the other person's name. Ignored for 'room'. */
  name?: string;
  unread: number;
};

export type ChatPerson = { id: string; name?: string; isYou: boolean };