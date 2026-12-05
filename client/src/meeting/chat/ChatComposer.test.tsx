import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ChatComposer } from './ChatComposer';

it('refuses to send while disabled, even on a direct submit', () => {
  const onSend = vi.fn();
  const { container, rerender } = render(<ChatComposer onSend={onSend} />);
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'hello' } });
  rerender(<ChatComposer onSend={onSend} disabled disabledNote="The host has paused chat." />);
  expect(box.value).toBe('hello');
  fireEvent.keyDown(box, { key: 'Enter' });
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).not.toHaveBeenCalled();
  expect(box.disabled).toBe(true);
  expect(screen.getByText('The host has paused chat.')).toBeTruthy();
});

it('refuses to send over the limit, even on a direct submit', () => {
  const onSend = vi.fn();
  const { container } = render(<ChatComposer onSend={onSend} maxLength={5} />);
  const box = screen.getByLabelText('Message');
  fireEvent.change(box, { target: { value: 'hello!' } });
  expect(screen.getByText('1 over')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.change(box, { target: { value: 'hello' } });
  expect(screen.getByText('0 left')).toBeTruthy();
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).toHaveBeenCalledWith('hello');
});

it('sends the trimmed body and clears the box, and sends nothing for whitespace alone', () => {
  const onSend = vi.fn();
  const { container } = render(<ChatComposer onSend={onSend} />);
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;

  fireEvent.change(box, { target: { value: '   \n ' } });
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).not.toHaveBeenCalled();
  expect(box.value).toBe('   \n ');

  fireEvent.change(box, { target: { value: '  hi  ' } });
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend).toHaveBeenCalledWith('hi');
  expect(box.value).toBe('');
});

it('sends on Enter, leaves Shift+Enter a newline, and leaves a composing Enter to the input method', () => {
  const onSend = vi.fn();
  const { container } = render(<ChatComposer onSend={onSend} />);
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;

  fireEvent.change(box, { target: { value: 'one' } });
  fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
  expect(onSend).not.toHaveBeenCalled();
  expect(box.value).toBe('one');

  fireEvent.change(box, { target: { value: 'two' } });
  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
  expect(onSend).not.toHaveBeenCalled();
  expect(box.value).toBe('two');

  fireEvent.keyDown(box, { key: 'Enter' });
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend).toHaveBeenLastCalledWith('two');
  expect(box.value).toBe('');
});

it('keeps the typed text when a send is refused, and never writes a draft anywhere', () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const onSend = vi.fn();
  const { container } = render(<ChatComposer onSend={onSend} maxLength={4} />);
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;

  fireEvent.change(box, { target: { value: '   ' } });
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).not.toHaveBeenCalled();
  expect(box.value).toBe('   ');
  expect(setItem).not.toHaveBeenCalled();

  fireEvent.change(box, { target: { value: 'too long' } });
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).not.toHaveBeenCalled();
  expect(box.value).toBe('too long');
  expect(setItem).not.toHaveBeenCalled();
  setItem.mockRestore();
});

it('counts only close to the limit, and leaves the counter out when there is no limit', () => {
  const { container, rerender } = render(<ChatComposer onSend={vi.fn()} maxLength={10} />);
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
  expect(container.querySelector('.latch-chat-count')).toBeNull();

  fireEvent.change(box, { target: { value: '12345678' } });
  expect(container.querySelector('.latch-chat-count')).toBeNull();

  fireEvent.change(box, { target: { value: '123456789' } });
  expect(container.querySelector('.latch-chat-count')!.textContent).toBe('1 left');

  fireEvent.change(box, { target: { value: '12345678901' } });
  expect(container.querySelector('.latch-chat-count')!.textContent).toBe('1 over');

  rerender(<ChatComposer onSend={vi.fn()} />);
  fireEvent.change(box, { target: { value: '12345678901234567890' } });
  expect(container.querySelector('.latch-chat-count')).toBeNull();
});

it('disables the box, the button and the note together, and the note only while disabled', () => {
  const { container, rerender } = render(<ChatComposer onSend={vi.fn()} disabledNote="The host has paused chat." />);
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false);
  expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false);
  expect(container.querySelector('.latch-chat-composer-note')).toBeNull();

  rerender(<ChatComposer onSend={vi.fn()} disabled disabledNote="The host has paused chat." />);
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
  expect(container.querySelector('.latch-chat-composer-note')!.textContent).toBe('The host has paused chat.');
});

it('marks up the box, the placeholder and the send button the way the room does', () => {
  const { container } = render(<ChatComposer onSend={vi.fn()} />);
  const form = container.querySelector('form')!;
  const box = container.querySelector('textarea')!;
  expect(form.className).toBe('latch-chat-composer');
  expect(box.getAttribute('aria-label')).toBe('Message');
  expect(box.getAttribute('placeholder')).toBe('Write a message');
  expect(box.getAttribute('rows')).toBe('1');
  expect(box.getAttribute('maxlength')).toBeNull();
  expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).type).toBe('submit');
});
it('puts a picked emoji at the cursor, closes the grid, hands the box its cursor back, and stores nothing', () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const onSend = vi.fn();
  render(<ChatComposer onSend={onSend} />);
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
  const toggle = screen.getByRole('button', { name: 'Add emoji' });
  fireEvent.change(box, { target: { value: 'hello world' } });
  box.setSelectionRange(5, 5);

  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  const grid = screen.getByRole('group', { name: 'Emoji' });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(toggle.getAttribute('aria-controls')).toBe(grid.id);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Grinning face' }));

  fireEvent.click(screen.getByRole('button', { name: 'Thumbs up' }));
  expect(box.value).toBe('hello👍 world');
  expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(box);
  expect(box.selectionStart).toBe(5 + '👍'.length);
  expect(box.selectionEnd).toBe(5 + '👍'.length);

  fireEvent.keyDown(box, { key: 'Enter' });
  expect(onSend).toHaveBeenCalledWith('hello👍 world');
  expect(setItem).not.toHaveBeenCalled();
  setItem.mockRestore();
});

it('replaces the selected words with the emoji, and counts it against the limit like any text', () => {
  render(<ChatComposer onSend={vi.fn()} maxLength={10} />);
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'see you ok' } });
  box.setSelectionRange(8, 10);
  fireEvent.click(screen.getByRole('button', { name: 'Add emoji' }));
  fireEvent.click(screen.getByRole('button', { name: 'Coffee' }));
  expect(box.value).toBe('see you ☕');
  expect(screen.getByText('1 left')).toBeTruthy();
});

it('walks the grid with the arrow keys as one Tab stop, and Escape closes it onto the emoji button', () => {
  render(<ChatComposer onSend={vi.fn()} />);
  const toggle = screen.getByRole('button', { name: 'Add emoji' });
  fireEvent.click(toggle);
  const grid = screen.getByRole('group', { name: 'Emoji' });
  const at = () => (document.activeElement as HTMLElement).getAttribute('aria-label');
  const tabStops = () => within(grid).getAllByRole('button').filter(b => b.tabIndex === 0);

  expect(at()).toBe('Grinning face');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
  expect(at()).toBe('Grinning face');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(at()).toBe('Tears of joy');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(at()).toBe('Crying');
  fireEvent.keyDown(document.activeElement!, { key: 'End' });
  expect(at()).toBe('Idea');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(at()).toBe('Idea');
  fireEvent.keyDown(document.activeElement!, { key: 'Home' });
  expect(at()).toBe('Grinning face');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(at()).toBe('Nervous laugh');
  expect(tabStops().map(b => b.getAttribute('aria-label'))).toEqual(['Nervous laugh']);

  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull();
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
});

it('disables the emoji button with the box, drops an open grid, and does not reopen it after', () => {
  const { rerender } = render(<ChatComposer onSend={vi.fn()} />);
  const toggle = screen.getByRole('button', { name: 'Add emoji' }) as HTMLButtonElement;
  fireEvent.click(toggle);
  expect(screen.getByRole('group', { name: 'Emoji' })).toBeTruthy();

  rerender(<ChatComposer onSend={vi.fn()} disabled />);
  expect(toggle.disabled).toBe(true);
  expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull();

  rerender(<ChatComposer onSend={vi.fn()} />);
  expect(toggle.disabled).toBe(false);
  expect(screen.queryByRole('group', { name: 'Emoji' })).toBeNull();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
});
