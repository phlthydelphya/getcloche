import './chat.css';
import { useState } from 'react';
import { ChatComposer } from './ChatComposer';
import type { ChatComposerProps } from './ChatComposer';
import { MessageList } from './MessageList';
import type { ChatMessage, ChatPerson, ChatThread, ChatThreadId } from './types';

export type ChatPanelProps = {
  threads: ChatThread[];
  activeThreadId: ChatThreadId;
  onSelectThread: (id: ChatThreadId) => void;
  /** Messages for the active thread only. */
  messages: ChatMessage[];
  people: ChatPerson[];
  onStartDirect: (personId: string) => void;
  unnamedLabel: string;
  composer: ChatComposerProps;
  formatTime?: (ts: number) => string;
};

/** The panel: a switcher when there is more than one thread, a way to start a direct message, the
    active thread's messages, and the composer. It decides nothing about the room; every word about
    a person who has no name yet comes in as unnamedLabel. */
export function ChatPanel({
  threads,
  activeThreadId,
  onSelectThread,
  messages,
  people,
  onStartDirect,
  unnamedLabel,
  composer,
  formatTime,
}: ChatPanelProps) {
  const [personId, setPersonId] = useState('');
  const others = people.filter(person => !person.isYou);

  const labelFor = (thread: ChatThread) =>
    thread.id === 'room' ? 'Everyone' : (thread.name ?? unnamedLabel);

  return (
    <div className="latch-chat">
      {threads.length > 1 ? (
        <div className="latch-chat-threads" role="group" aria-label="Conversations">
          {threads.map(thread => {
            const active = thread.id === activeThreadId;
            const label = labelFor(thread);
            // The thread you are reading is not marked: its count is on screen already.
            const unread = active ? 0 : thread.unread;
            return (
              <button
                key={thread.id}
                type="button"
                className="latch-chat-thread"
                aria-pressed={active}
                aria-label={unread > 0 ? `${label}, ${unread} unread` : undefined}
                onClick={() => onSelectThread(thread.id)}
              >
                {label}
                {unread > 0 ? <span className="latch-chat-unread">{unread}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      {others.length > 0 ? (
        <select
          className="latch-chat-picker"
          aria-label="Message one person"
          value={personId}
          onChange={event => {
            const chosen = event.target.value;
            setPersonId('');
            if (chosen !== '') onStartDirect(chosen);
          }}
        >
          <option value="">Choose someone</option>
          {others.map(person => (
            <option key={person.id} value={person.id}>
              {person.name ?? unnamedLabel}
            </option>
          ))}
        </select>
      ) : null}
      <MessageList messages={messages} unnamedLabel={unnamedLabel} formatTime={formatTime} />
      <ChatComposer {...composer} />
    </div>
  );
}