import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { EmojiPicker } from './EmojiPicker';

export type ChatComposerProps = {
  onSend: (body: string) => void;
  /** canChat is false for this person (spec §4.5). */
  disabled?: boolean;
  /** Shown under the box while disabled. The caller supplies the words. */
  disabledNote?: string;
  /** Characters allowed, counted with Array.from(text).length. Absent means no limit and no counter. */
  maxLength?: number;
};

/** The composer. It owns its text and nothing else: whether a send may happen, and what the words
    around the box say, come from props. The three refusals live in the submit handler, not only on
    the button, so a submit that arrives any other way is refused the same. An emoji is typed into
    the box at the cursor, like any other character: it is counted, and sent, only as text. */
export function ChatComposer({ onSend, disabled = false, disabledNote, maxLength }: ChatComposerProps) {
  const [text, setText] = useState('');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const emojiButtonRef = useRef<HTMLButtonElement>(null);
  // Where the cursor goes once an inserted emoji is on screen; null when nothing is pending.
  const caretRef = useRef<number | null>(null);
  const emojiId = useId();
  const counted = Array.from(text).length;
  const over = maxLength !== undefined && counted > maxLength;
  const showCount = maxLength !== undefined && counted >= 0.9 * maxLength;

  // A disabled composer has no open grid, and one that comes back does not reopen it.
  useEffect(() => {
    if (disabled) setEmojiOpen(false);
  }, [disabled]);

  // The panel scrolls on a phone: bring the open grid and the box under it into view together.
  useEffect(() => {
    if (emojiOpen) formRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [emojiOpen]);

  useLayoutEffect(() => {
    const at = caretRef.current;
    if (at === null) return;
    caretRef.current = null;
    boxRef.current?.focus();
    boxRef.current?.setSelectionRange(at, at);
  });

  // A box keeps its selection while the grid has focus, so the emoji replaces exactly that.
  function insertEmoji(char: string) {
    const start = boxRef.current?.selectionStart ?? text.length;
    const end = boxRef.current?.selectionEnd ?? text.length;
    setText(text.slice(0, start) + char + text.slice(end));
    caretRef.current = start + char.length;
    setEmojiOpen(false);
  }

  function closeEmoji() {
    setEmojiOpen(false);
    emojiButtonRef.current?.focus();
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = text.trim();
    if (disabled) return;
    if (body === '') return;
    if (over) return;
    onSend(body);
    setText('');
    setEmojiOpen(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter') return;
    if (event.shiftKey) return;
    // A composing Enter belongs to the input method: it confirms a candidate, it doesn't send.
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    formRef.current?.requestSubmit();
  }

  return (
    <form className="latch-chat-composer" ref={formRef} onSubmit={handleSubmit}>
      <textarea
        aria-label="Message"
        placeholder="Write a message"
        rows={1}
        ref={boxRef}
        value={text}
        disabled={disabled}
        onChange={event => setText(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <button
        type="button"
        className="latch-chat-emoji-toggle"
        ref={emojiButtonRef}
        aria-label="Add emoji"
        aria-expanded={emojiOpen}
        aria-controls={emojiOpen ? emojiId : undefined}
        disabled={disabled}
        onClick={() => setEmojiOpen(open => !open)}
      >
        <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" focusable="false">
          <circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="7.3" cy="8.2" r="1" fill="currentColor" />
          <circle cx="12.7" cy="8.2" r="1" fill="currentColor" />
          <path d="M6.6 11.6a3.9 3.9 0 0 0 6.8 0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      {emojiOpen && !disabled ? <EmojiPicker id={emojiId} onPick={insertEmoji} onClose={closeEmoji} /> : null}
      <button type="submit" disabled={disabled || over}>
        Send
      </button>
      {disabled && disabledNote !== undefined ? (
        <p className="latch-chat-composer-note">{disabledNote}</p>
      ) : null}
      {showCount ? (
        <span className="latch-chat-count">
          {over ? `${counted - maxLength!} over` : `${maxLength! - counted} left`}
        </span>
      ) : null}
    </form>
  );
}