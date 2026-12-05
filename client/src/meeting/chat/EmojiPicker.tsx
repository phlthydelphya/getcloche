import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

/** A short, fixed set: faces, hands, a few marks, and a few things from the still lifes. Nothing
    is remembered between picks, so the set never says what anyone wrote. No skin tones: a fixed
    hand reads the same for everyone and needs no second menu. Four rows of eight: with the box
    under them they fit the phone's chat sheet without scrolling. */
export const CHAT_EMOJI: readonly { char: string; name: string }[] = [
  { char: '😀', name: 'Grinning face' },
  { char: '😂', name: 'Tears of joy' },
  { char: '🙂', name: 'Slight smile' },
  { char: '😊', name: 'Smiling eyes' },
  { char: '😉', name: 'Wink' },
  { char: '😍', name: 'Heart eyes' },
  { char: '🤔', name: 'Thinking' },
  { char: '😮', name: 'Open mouth' },
  { char: '😅', name: 'Nervous laugh' },
  { char: '😢', name: 'Crying' },
  { char: '🤯', name: 'Mind blown' },
  { char: '🥳', name: 'Party face' },
  { char: '👀', name: 'Eyes' },
  { char: '👍', name: 'Thumbs up' },
  { char: '👎', name: 'Thumbs down' },
  { char: '👏', name: 'Clapping' },
  { char: '🙌', name: 'Raised hands' },
  { char: '🙏', name: 'Thank you' },
  { char: '👋', name: 'Wave' },
  { char: '✌️', name: 'Peace' },
  { char: '❤️', name: 'Heart' },
  { char: '💯', name: 'One hundred' },
  { char: '🔥', name: 'Fire' },
  { char: '✨', name: 'Sparkles' },
  { char: '🎉', name: 'Party popper' },
  { char: '✅', name: 'Done' },
  { char: '❓', name: 'Question' },
  { char: '☕', name: 'Coffee' },
  { char: '🍵', name: 'Tea' },
  { char: '🍰', name: 'Cake' },
  { char: '🌱', name: 'Seedling' },
  { char: '💡', name: 'Idea' },
];

/** Columns in the grid. The arrow keys step by it, so CSS and keys must agree. */
export const EMOJI_COLUMNS = 8;

export type EmojiPickerProps = {
  id: string;
  onPick: (char: string) => void;
  onClose: () => void;
};

/** The open grid. It takes focus on its first emoji when it opens and is one Tab stop: the arrow
    keys, Home and End move between emoji, and Escape hands focus back to the composer to put where
    it belongs. */
export function EmojiPicker({ id, onPick, onClose }: EmojiPickerProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(0);

  useEffect(() => {
    gridRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const buttons = Array.from(gridRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const last = buttons.length - 1;
    const step: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      ArrowDown: EMOJI_COLUMNS,
      ArrowUp: -EMOJI_COLUMNS,
      Home: -at,
      End: last - at,
    };
    if (!(event.key in step)) return;
    event.preventDefault();
    const next = at + step[event.key];
    if (next < 0 || next > last) return;
    buttons[next].focus();
  }

  return (
    <div id={id} className="latch-chat-emoji" role="group" aria-label="Emoji" ref={gridRef} onKeyDown={handleKeyDown}>
      {CHAT_EMOJI.map(({ char, name }, index) => (
        <button
          key={char}
          type="button"
          aria-label={name}
          title={name}
          tabIndex={index === current ? 0 : -1}
          onFocus={() => setCurrent(index)}
          onClick={() => onPick(char)}
        >
          {char}
        </button>
      ))}
    </div>
  );
}
