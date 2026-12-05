import { expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MessageList } from './MessageList';
import type { ChatMessage } from './types';

const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1', threadId: 'room', fromName: 'Ana', fromYou: false, body: 'hi', ts: 0, ...over,
});

it('shows a body and a name as text, never as markup', () => {
  const body = '<img src=x onerror="window.__chatPwned=1"> <a href="javascript:alert(1)">hi</a> https://example.com';
  const { container } = render(
    <MessageList messages={[msg({ body, fromName: '<b>Ana</b>' })]} unnamedLabel="Someone" formatTime={() => '9:41'} />,
  );
  expect(container.querySelector('.latch-chat-body')!.textContent).toBe(body);
  expect(container.querySelector('.latch-chat-from')!.textContent).toBe('<b>Ana</b>');
  expect(container.querySelector('.latch-chat-list img, .latch-chat-list a, .latch-chat-list b')).toBeNull();
  expect((window as unknown as { __chatPwned?: number }).__chatPwned).toBeUndefined();
});

it('survives a sender clock that is garbage, and leaves the time out', () => {
  const messages = [msg({ id: 'a', ts: Number.NaN }), msg({ id: 'b', ts: 1e20 })];
  const { container } = render(<MessageList messages={messages} unnamedLabel="Someone" />);
  expect(container.querySelectorAll('.latch-chat-message')).toHaveLength(2);
  expect(container.querySelector('time')).toBeNull();
});

it('keeps the order it was given, whatever the clocks say', () => {
  const messages = [
    msg({ id: 'c', ts: 3000, body: 'c' }),
    msg({ id: 'a', ts: 1000, body: 'a' }),
    msg({ id: 'b', ts: 2000, body: 'b' }),
  ];
  const { container } = render(<MessageList messages={messages} unnamedLabel="Someone" formatTime={() => '9:41'} />);
  expect([...container.querySelectorAll('.latch-chat-body')].map(p => p.textContent)).toEqual(['c', 'a', 'b']);
});

it('names each sender: You, the name it has, or the label it was given', () => {
  const messages = [
    msg({ id: 'you', fromYou: true, fromName: 'Ana' }),
    msg({ id: 'named', fromName: 'Ana' }),
    msg({ id: 'nobody', fromName: undefined }),
  ];
  const { container } = render(<MessageList messages={messages} unnamedLabel="Someone" formatTime={() => '9:41'} />);
  expect([...container.querySelectorAll('.latch-chat-from')].map(s => s.textContent)).toEqual(['You', 'Ana', 'Someone']);
});

it('marks which messages are the sender’s own', () => {
  const messages = [msg({ id: 'you', fromYou: true }), msg({ id: 'them' })];
  const { container } = render(<MessageList messages={messages} unnamedLabel="Someone" formatTime={() => '9:41'} />);
  expect([...container.querySelectorAll('.latch-chat-message')].map(li => li.getAttribute('data-from-you'))).toEqual([
    'true',
    'false',
  ]);
});

it('shows a clock it can read, and only on that message', () => {
  const messages = [msg({ id: 'a', ts: 1000 }), msg({ id: 'b', ts: Number.NaN })];
  const { container } = render(<MessageList messages={messages} unnamedLabel="Someone" formatTime={() => '9:41'} />);
  const times = container.querySelectorAll('time');
  expect(times).toHaveLength(1);
  expect(times[0].className).toBe('latch-chat-time');
  expect(times[0].getAttribute('dateTime')).toBe(new Date(1000).toISOString());
  expect(times[0].textContent).toBe('9:41');
  expect(container.querySelectorAll('.latch-chat-message')[1].querySelector('time')).toBeNull();
});

it('carries the marker on the one flagged message, and on no other', () => {
  const messages = [
    msg({ id: 'a', body: 'plain' }),
    msg({ id: 'b', body: 'flagged', mayNotHaveArrived: true }),
    msg({ id: 'c', body: 'plain too', mayNotHaveArrived: false }),
  ];
  const { container } = render(<MessageList messages={messages} unnamedLabel="Someone" formatTime={() => '9:41'} />);
  const notes = container.querySelectorAll('.latch-chat-note');
  expect(notes).toHaveLength(1);
  expect(notes[0].textContent).toBe('Sent as the room changed. It may not have reached anyone.');
  expect(container.querySelectorAll('.latch-chat-message')[1].contains(notes[0])).toBe(true);
});

it('is a log of messages, and says so when there are none', () => {
  const { container, rerender } = render(
    <MessageList messages={[msg({ id: 'a' }), msg({ id: 'b' })]} unnamedLabel="Someone" formatTime={() => '9:41'} />,
  );
  const list = container.querySelector('ol')!;
  expect(list.className).toBe('latch-chat-list');
  expect(list.getAttribute('role')).toBe('log');
  expect(list.getAttribute('aria-label')).toBe('Messages');
  rerender(<MessageList messages={[]} unnamedLabel="Someone" />);
  expect(container.querySelector('ol')).toBeNull();
  expect(container.querySelector('.latch-chat-empty')!.textContent).toBe('No messages yet.');
});
it('M3.1: shows the name a sender gave beside the author, never in its place', () => {
  const { container } = render(
    <MessageList messages={[msg({ fromName: undefined, claimedName: 'Host' })]} unnamedLabel="Guest" />,
  );
  expect(container.querySelector('.latch-chat-from')!.textContent).toBe('Guest');
  expect(container.querySelector('.latch-chat-claimed')!.textContent).toBe('Host');
  expect(container.querySelector('.latch-chat-badge')).toBeNull();
});

it('M3.2: the host badge follows fromHost only', () => {
  const { container } = render(
    <MessageList messages={[msg({ id: 'a', fromHost: true }), msg({ id: 'b', claimedName: 'Host' })]} unnamedLabel="Guest" />,
  );
  const items = container.querySelectorAll('.latch-chat-message');
  expect(items[0].querySelector('.latch-chat-badge')!.textContent).toBe('Host');
  expect(items[1].querySelector('.latch-chat-badge')).toBeNull();
});

it('M3.3: a refused message of ours says it was not sent, and why', () => {
  const { container } = render(
    <MessageList
      messages={[
        msg({ id: 'r', fromYou: true, notSent: 'rate' }),
        msg({ id: 's', fromYou: true, notSent: 'size' }),
        msg({ id: 'o', fromYou: true, notSent: 'offline' }),
      ]}
      unnamedLabel="Guest"
    />,
  );
  const notes = [...container.querySelectorAll('.latch-chat-note')].map(n => n.textContent);
  expect(notes).toEqual([
    'Not sent. Give it a moment, then send it again.',
    'Not sent. It’s too long.',
    'Not sent. The call isn’t connected.',
  ]);
});

it('M3.4: the room-change note says "anyone" in the room thread and keeps the DM wording elsewhere', () => {
  const { container } = render(
    <MessageList
      messages={[
        msg({ id: 'g', fromYou: true, mayNotHaveArrived: true }),
        msg({ id: 'd', threadId: 'dm:p1', fromYou: true, mayNotHaveArrived: true }),
      ]}
      unnamedLabel="Guest"
    />,
  );
  const notes = [...container.querySelectorAll('.latch-chat-note')].map(n => n.textContent);
  expect(notes).toEqual([
    'Sent as the room changed. It may not have reached anyone.',
    'Sent as the room changed. It may not have reached them.',
  ]);
});

it('M3.5: our own message never shows a claimed name', () => {
  const { container } = render(<MessageList messages={[msg({ fromYou: true, claimedName: 'Ada' })]} unnamedLabel="Guest" />);
  expect(container.querySelector('.latch-chat-claimed')).toBeNull();
});
