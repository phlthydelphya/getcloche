import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ChatPanel } from './ChatPanel';
import type { ChatPanelProps } from './ChatPanel';
import type { ChatMessage, ChatPerson, ChatThread } from './types';

const noop = () => {};

const you: ChatPerson = { id: 'p1', name: 'Ren', isYou: true };
const ana: ChatPerson = { id: 'p2', name: 'Ana', isYou: false };
const nobody: ChatPerson = { id: 'p3', isYou: false };

const threads: ChatThread[] = [
  { id: 'room', unread: 0 },
  { id: 'dm:p2', name: 'Ana', unread: 2 },
];

const messages: ChatMessage[] = [
  { id: 'm1', threadId: 'room', fromName: 'Ana', fromYou: false, body: 'hi', ts: 1000 },
  { id: 'm2', threadId: 'room', fromYou: true, body: 'hello', ts: 2000, mayNotHaveArrived: true },
];

function panel(props: Partial<ChatPanelProps> = {}) {
  return render(
    <ChatPanel
      threads={threads}
      activeThreadId="room"
      onSelectThread={noop}
      messages={messages}
      people={[you, ana, nobody]}
      onStartDirect={noop}
      unnamedLabel="Someone"
      composer={{ onSend: noop }}
      formatTime={() => '9:41'}
      {...props}
    />,
  );
}

const threadButtons = (container: HTMLElement) => [
  ...container.querySelectorAll('.latch-chat-threads button'),
];

it('writes nothing to storage', () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  const onSelectThread = vi.fn();
  const onStartDirect = vi.fn();
  const onSend = vi.fn();
  const { container } = render(
    <ChatPanel
      threads={threads}
      activeThreadId="room"
      onSelectThread={onSelectThread}
      messages={messages}
      people={[you, ana, nobody]}
      onStartDirect={onStartDirect}
      unnamedLabel="Someone"
      composer={{ onSend }}
      formatTime={() => '9:41'}
    />,
  );
  const box = screen.getByLabelText('Message');
  fireEvent.change(box, { target: { value: 'draft in the box' } });
  fireEvent.submit(container.querySelector('form')!);
  fireEvent.click(screen.getByRole('button', { name: 'Ana, 2 unread' }));
  fireEvent.change(screen.getByLabelText('Message one person'), { target: { value: 'p2' } });
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSelectThread).toHaveBeenCalledWith('dm:p2');
  expect(onStartDirect).toHaveBeenCalledWith('p2');
  expect(setItem).not.toHaveBeenCalled();
  setItem.mockRestore();
});

it('leaves the switcher out when there is only one thread', () => {
  const { container } = panel({ threads: [{ id: 'room', unread: 0 }] });
  expect(container.querySelector('.latch-chat-threads')).toBeNull();
});

it('gives one button per thread, in the given order, and marks the active one', () => {
  const { container } = panel({
    threads: [
      { id: 'room', unread: 0 },
      { id: 'dm:p2', name: 'Ana', unread: 0 },
      { id: 'dm:p3', unread: 0 },
    ],
  });
  const group = container.querySelector('.latch-chat-threads')!;
  expect(group.getAttribute('role')).toBe('group');
  expect(group.getAttribute('aria-label')).toBe('Conversations');
  const buttons = threadButtons(container);
  expect(buttons.map(b => b.textContent)).toEqual(['Everyone', 'Ana', 'Someone']);
  expect(buttons.map(b => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
});

it('badges an inactive thread with unread, and never the one being read', () => {
  const { container } = panel({
    threads: [
      { id: 'room', unread: 3 },
      { id: 'dm:p2', name: 'Ana', unread: 2 },
    ],
  });
  const [everyone, anaThread] = threadButtons(container);
  expect(everyone.querySelector('.latch-chat-unread')).toBeNull();
  expect(everyone.getAttribute('aria-label')).toBeNull();
  expect(anaThread.getAttribute('aria-label')).toBe('Ana, 2 unread');
  expect(anaThread.querySelector('.latch-chat-unread')!.textContent).toBe('2');
  expect(container.querySelectorAll('.latch-chat-unread')).toHaveLength(1);
});

it('calls onSelectThread with the thread that was clicked', () => {
  const onSelectThread = vi.fn();
  panel({ onSelectThread });
  fireEvent.click(screen.getByRole('button', { name: 'Ana, 2 unread' }));
  expect(onSelectThread).toHaveBeenCalledTimes(1);
  expect(onSelectThread).toHaveBeenCalledWith('dm:p2');
});

it('lists everyone but you in the picker, and leaves you out', () => {
  const { container } = panel();
  const select = container.querySelector('select')!;
  expect(select.getAttribute('aria-label')).toBe('Message one person');
  const options = [...select.querySelectorAll('option')];
  expect(options.map(o => o.textContent)).toEqual(['Choose someone', 'Ana', 'Someone']);
  expect(options.map(o => (o as HTMLOptionElement).value)).toEqual(['', 'p2', 'p3']);
  expect(select.querySelector('option[value="p1"]')).toBeNull();
});

it('starts a direct message and puts the picker back where it started', () => {
  const onStartDirect = vi.fn();
  const { container } = panel({ onStartDirect });
  const select = container.querySelector('select')! as HTMLSelectElement;
  fireEvent.change(select, { target: { value: 'p2' } });
  expect(onStartDirect).toHaveBeenCalledTimes(1);
  expect(onStartDirect).toHaveBeenCalledWith('p2');
  expect(select.value).toBe('');
});

it('does not start a direct message when the first choice is chosen again', () => {
  const onStartDirect = vi.fn();
  const { container } = panel({ onStartDirect });
  const select = container.querySelector('select')! as HTMLSelectElement;
  fireEvent.change(select, { target: { value: '' } });
  expect(onStartDirect).not.toHaveBeenCalled();
  expect(select.value).toBe('');
});

it('leaves the picker out when nobody but you is here', () => {
  const { container } = panel({ people: [you] });
  expect(container.querySelector('select')).toBeNull();
});

it('shows the active thread’s messages and the composer it was given', () => {
  const { container } = panel();
  expect(container.querySelector('.latch-chat-list')).not.toBeNull();
  expect([...container.querySelectorAll('.latch-chat-body')].map(p => p.textContent)).toEqual(['hi', 'hello']);
  expect(container.querySelector('.latch-chat-note')!.textContent).toBe(
    'Sent as the room changed. It may not have reached anyone.',
  );
  expect(screen.getByLabelText('Message')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
});

it('hands the composer straight through, limit and all', () => {
  const onSend = vi.fn();
  const { container } = panel({
    composer: { onSend, disabled: true, disabledNote: 'The host has paused chat.', maxLength: 6 },
  });
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
  expect(box.disabled).toBe(true);
  expect(container.querySelector('.latch-chat-composer-note')!.textContent).toBe('The host has paused chat.');
  fireEvent.change(box, { target: { value: 'four' } });
  fireEvent.submit(container.querySelector('form')!);
  expect(onSend).not.toHaveBeenCalled();
});