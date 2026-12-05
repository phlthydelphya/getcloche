import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Flyout } from './Flyout';
import { FlyoutStack, type FlyoutPanel } from './FlyoutStack';
import { WhosHere, type WhosHerePerson } from './WhosHere';
import { useRoomPanels } from './useRoomPanels';

function mockWidth(width: number) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('1100px') ? width >= 1100 : width >= 720,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })),
  );
}

const noop = () => {};

/* ---- Flyout ---- */

function flyout(props: Partial<React.ComponentProps<typeof Flyout>> = {}) {
  return render(
    <Flyout id="people" title="Who’s here" onClose={noop} content={<p>Alex Morgan</p>} {...props} />,
  );
}

it('is an aside labelled by its title, not a modal', () => {
  mockWidth(1440);
  const { container } = flyout();
  const aside = container.querySelector('aside')!;
  const labelledBy = aside.getAttribute('aria-labelledby')!;
  expect(container.querySelector(`#${labelledBy}`)?.textContent).toBe('Who’s here');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(container.querySelector('.latch-flyout-body')?.textContent).toBe('Alex Morgan');
});

it('shows a count only when it is given one', () => {
  mockWidth(1440);
  const { container, rerender } = flyout({ count: 3 });
  expect(container.querySelector('.latch-flyout-count')?.textContent).toBe('3');
  rerender(<Flyout id="people" title="Who’s here" onClose={noop} content={<p>x</p>} />);
  expect(container.querySelector('.latch-flyout-count')).toBeNull();
});

it('names its header buttons and calls them', () => {
  mockWidth(1440);
  const onClose = vi.fn();
  const onToggleCollapsed = vi.fn();
  flyout({ onClose, onToggleCollapsed });
  fireEvent.click(screen.getByRole('button', { name: 'Collapse Who’s here' }));
  expect(onToggleCollapsed).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Close Who’s here' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('shows only the header when collapsed', () => {
  mockWidth(1440);
  const { container } = flyout({ collapsed: true });
  expect(container.querySelector('.latch-flyout-header')).not.toBeNull();
  expect(container.querySelector('.latch-flyout-body')).toBeNull();
});

it('keeps the panel docked and explains when the browser blocks a popout', () => {
  mockWidth(1440);
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  try {
    flyout();
    fireEvent.click(screen.getByRole('button', { name: 'Pop out Who’s here' }));
    expect(screen.getByRole('status').textContent).toContain('Allow popups');
    expect(screen.getByText('Alex Morgan')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pop out Who’s here' })).toBeTruthy();
  } finally { opened.mockRestore(); }
});

it('opens a collapsed panel in its own window, with no collapse button there, and folds it again on return', () => {
  mockWidth(1440);
  const target = document.implementation.createHTMLDocument('popup');
  const popup = { document: target, closed: false, focus: noop, close: noop, addEventListener: noop, removeEventListener: noop };
  const opened = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  try {
    const { container } = flyout({ collapsed: true, onToggleCollapsed: noop });
    expect(container.querySelector('.latch-flyout-body')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pop out Who’s here' }));
    expect(target.querySelector('.latch-flyout-body')?.textContent).toBe('Alex Morgan');
    expect(target.querySelector('[data-collapsed="true"]')).toBeNull();
    expect(target.querySelector('[aria-label="Expand Who’s here"], [aria-label="Collapse Who’s here"]')).toBeNull();
    act(() => target.querySelector<HTMLButtonElement>('[aria-label="Dock Who’s here"]')!.click());
    expect(container.querySelector('.latch-flyout-body')).toBeNull();
    expect(screen.getByRole('button', { name: 'Expand Who’s here' })).toBeTruthy();
  } finally { opened.mockRestore(); }
});

it('MW-1: a popped-out panel’s window gets its stylesheets at full addresses, and no <base>', () => {
  mockWidth(1440);
  const target = document.implementation.createHTMLDocument('popup');
  const popup = { document: target, closed: false, focus: noop, close: noop, addEventListener: noop, removeEventListener: noop };
  const opened = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.setAttribute('href', '/assets/room.css');
  document.head.append(sheet);
  try {
    render(<Flyout id="people" title="Who’s here" onClose={noop} content={<p>Alex Morgan</p>} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pop out Who’s here' }));
    expect(target.querySelector('base')).toBeNull();
    expect(target.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')?.getAttribute('href')).toBe(new URL('/assets/room.css', document.baseURI).href);
  } finally {
    opened.mockRestore();
    sheet.remove();
  }
});

it('updates panel content without reinserting its container or restarting its entrance', () => {
  mockWidth(1440);
  const { container, rerender } = flyout();
  const anchor = container.querySelector('.cloche-flyout-anchor')!;
  const append = vi.spyOn(anchor, 'append');
  const originalPanel = container.querySelector('.latch-flyout');
  rerender(<Flyout id="people" title="Who’s here" onClose={noop} content={<p>Updated settings</p>} />);
  expect(container.querySelector('.latch-flyout')).toBe(originalPanel);
  expect(append).not.toHaveBeenCalled();
  expect(screen.getByText('Updated settings')).toBeTruthy();
});

it('becomes a dialog below 720px and keeps focus inside', () => {
  mockWidth(390);
  const { container } = flyout({ onToggleCollapsed: noop, content: <button type="button">Inside</button> });
  const dialog = container.querySelector('dialog')!;
  expect(dialog.hasAttribute('open')).toBe(true);
  const focusable = [...dialog.querySelectorAll('button')] as HTMLButtonElement[];
  expect(focusable.length).toBeGreaterThan(2);
  const last = focusable[focusable.length - 1];
  last.focus();
  fireEvent.keyDown(last, { key: 'Tab' });
  expect(document.activeElement).toBe(focusable[0]);
  const first = focusable[0];
  fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(last);
});

it('never wears the accent serif', () => {
  mockWidth(1440);
  flyout();
  expect(document.querySelectorAll('.latch-accent')).toHaveLength(0);
});

/* ---- FlyoutStack ---- */

const panel = (id: string, over: Partial<FlyoutPanel> = {}): FlyoutPanel => ({
  id,
  title: id === 'people' ? 'Who’s here' : 'Chat',
  collapsed: false,
  onToggleCollapsed: noop,
  onClose: noop,
  content: <p>{id}</p>,
  ...over,
});

it('renders nothing when there are no panels', () => {
  mockWidth(1440);
  const { container } = render(<FlyoutStack panels={[]} />);
  expect(container.querySelector('.latch-flyout-stack')).toBeNull();
});

it('gives one panel the whole column', () => {
  mockWidth(1440);
  const { container } = render(<FlyoutStack panels={[panel('people')]} />);
  const cards = container.querySelectorAll('.latch-flyout');
  expect(cards).toHaveLength(1);
  expect((cards[0] as HTMLElement).style.maxHeight).toBe('');
  expect(container.querySelector('.latch-flyout')?.className).toContain('latch-flyout--fill');
});

it('holds the first of two expanded panels to 42% and gives the rest to the second', () => {
  mockWidth(1440);
  const { container } = render(<FlyoutStack panels={[panel('people'), panel('chat')]} />);
  const cards = container.querySelectorAll('.latch-flyout');
  expect((cards[0] as HTMLElement).style.maxHeight).toBe('42%');
  expect((cards[1] as HTMLElement).style.maxHeight).toBe('');
  expect(cards[0].className).not.toContain('latch-flyout--fill');
  expect(cards[1].className).toContain('latch-flyout--fill');
});

it('hands the space to the other panel when one collapses', () => {
  mockWidth(1440);
  const { container } = render(
    <FlyoutStack panels={[panel('people', { collapsed: true }), panel('chat')]} />,
  );
  const cards = container.querySelectorAll('.latch-flyout');
  expect((cards[0] as HTMLElement).style.maxHeight).toBe('');
  expect((cards[1] as HTMLElement).style.maxHeight).toBe('');
  expect(cards[0].querySelector('.latch-flyout-body')).toBeNull();
  expect(cards[1].querySelector('.latch-flyout-body')?.textContent).toBe('chat');
  expect(cards[0].className).not.toContain('latch-flyout--fill');
  expect(cards[1].className).toContain('latch-flyout--fill');
});

it('gives the whole column to the open one when the other is only its header', () => {
  mockWidth(1440);
  const { container } = render(
    <FlyoutStack panels={[panel('people'), panel('chat', { collapsed: true })]} />,
  );
  const cards = container.querySelectorAll('.latch-flyout');
  expect((cards[0] as HTMLElement).style.maxHeight).toBe('');
  expect(cards[1].querySelector('.latch-flyout-body')).toBeNull();
  expect(cards[0].querySelector('.latch-flyout-body')?.textContent).toBe('people');
  expect(cards[0].className).toContain('latch-flyout--fill');
  expect(cards[1].className).not.toContain('latch-flyout--fill');
});

/* ---- useRoomPanels ---- */

const roster: WhosHerePerson[] = [{ id: 'a', name: 'Alex Morgan', isYou: false, camera: 'on', mic: 'on' }];

/** The dock and the stack driven by the hook. Chat is a stub: the panel is UX-04's. */
function Room(): React.ReactElement {
  const panels = useRoomPanels();
  const list: FlyoutPanel[] = [];
  if (panels.isOpen('people')) {
    list.push({
      id: 'people',
      title: 'Who’s here',
      count: roster.length,
      collapsed: panels.isCollapsed('people'),
      onToggleCollapsed: () => panels.toggleCollapsed('people'),
      onClose: () => panels.close('people'),
      content: <WhosHere people={roster} unnamedLabel="Someone" onBringSomeoneIn={noop} />,
    });
  }
  if (panels.isOpen('chat')) {
    list.push({
      id: 'chat',
      title: 'Chat',
      collapsed: panels.isCollapsed('chat'),
      onToggleCollapsed: () => panels.toggleCollapsed('chat'),
      onClose: () => panels.close('chat'),
      content: <p>chat is UX-04</p>,
    });
  }
  return (
    <div>
      <button
        type="button"
        aria-expanded={panels.isOpen('people')}
        aria-controls="latch-flyout-people"
        onClick={() => panels.toggle('people')}
      >
        Who’s here
      </button>
      <button type="button" aria-expanded={panels.isOpen('chat')} aria-controls="latch-flyout-chat" onClick={() => panels.toggle('chat')}>
        Chat
      </button>
      <FlyoutStack panels={list} />
    </div>
  );
}

const open = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('leaves a second panel open beside the first from 1100px up', () => {
  mockWidth(1440);
  render(<Room />);
  open('Who’s here');
  open('Chat');
  expect(screen.getByText('Alex Morgan')).toBeTruthy();
  expect(screen.getByText('chat is UX-04')).toBeTruthy();
});

it('keeps one panel at a time below 1100px', () => {
  mockWidth(900);
  render(<Room />);
  open('Who’s here');
  open('Chat');
  expect(screen.queryByText('Alex Morgan')).toBeNull();
  expect(screen.getByText('chat is UX-04')).toBeTruthy();
});

it('closes the panel that holds focus on Escape and puts focus back on its dock button', () => {
  mockWidth(1440);
  render(<Room />);
  open('Who’s here');
  open('Chat');
  const close = screen.getByRole('button', { name: 'Close Who’s here' });
  close.focus();
  fireEvent.keyDown(close, { key: 'Escape' });
  expect(screen.queryByText('Alex Morgan')).toBeNull();
  expect(screen.getByText('chat is UX-04')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Who’s here' }));
});

it('closes the last one opened on Escape when the focus is elsewhere', () => {
  mockWidth(1440);
  render(<Room />);
  open('Who’s here');
  open('Chat');
  const dockChat = screen.getByRole('button', { name: 'Chat' });
  dockChat.focus();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.getByText('Alex Morgan')).toBeTruthy();
  expect(screen.queryByText('chat is UX-04')).toBeNull();
  expect(document.activeElement).toBe(dockChat);
});

it('collapses a panel without closing it, and remembers nothing on disk', () => {
  mockWidth(1440);
  render(<Room />);
  open('Who’s here');
  fireEvent.click(screen.getByRole('button', { name: 'Collapse Who’s here' }));
  expect(screen.queryByText('Alex Morgan')).toBeNull();
  expect(screen.getByRole('button', { name: 'Who’s here' })).toBeTruthy();
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
});

it('ignores Escape when nothing is open', () => {
  mockWidth(1440);
  const stop = vi.fn();
  window.addEventListener('keydown', stop);
  render(<Room />);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(stop).toHaveBeenCalled();
  window.removeEventListener('keydown', stop);
});

/* ---- WhosHere ---- */

const people: WhosHerePerson[] = [
  { id: 'a', name: 'Alex Morgan', isYou: false, camera: 'resting', mic: 'on' },
  { id: 'b', isYou: false, camera: 'on', mic: 'on' },
  { id: 'c', name: 'Jordan', isYou: true, camera: 'resting', mic: 'resting' },
];

it('shows the unnamed label for someone with no name, and never invents one', () => {
  render(<WhosHere people={people} unnamedLabel="Someone in the room" />);
  expect(screen.getByText('Someone in the room')).toBeTruthy();
  expect(screen.getByText('Alex Morgan')).toBeTruthy();
  expect(screen.getByText('You · Jordan')).toBeTruthy();
});

it('shows no Bring someone in without a callback, and calls it when it is given one', () => {
  const onBringSomeoneIn = vi.fn();
  const { rerender, container } = render(<WhosHere people={people} unnamedLabel="Someone" />);
  expect(screen.queryByRole('button', { name: /Bring someone in/ })).toBeNull();
  rerender(<WhosHere people={people} unnamedLabel="Someone" onBringSomeoneIn={onBringSomeoneIn} />);
  fireEvent.click(screen.getByRole('button', { name: /Bring someone in/ }));
  expect(onBringSomeoneIn).toHaveBeenCalledTimes(1);
  // No link, no sharing, no clipboard: the row of buttons is the whole of it.
  expect(container.querySelector('a')).toBeNull();
  expect(container.querySelectorAll('button')).toHaveLength(1);
});

it('writes the resting line in words and nothing for an unknown state', () => {
  const { container } = render(
    <WhosHere
      people={[
        { id: 'a', name: 'Alex Morgan', isYou: false, camera: 'resting', mic: 'on' },
        { id: 'b', name: 'Sam Rivera', isYou: false, camera: 'unknown', mic: 'unknown' },
      ]}
      unnamedLabel="Someone"
    />,
  );
  const chips = [...container.querySelectorAll('.latch-resting-chip')].map(c => c.textContent);
  expect(chips).toEqual(['Camera resting']);
});

it('has no admit, deny or waiting list in it', () => {
  const { container } = render(<WhosHere people={people} unnamedLabel="Someone" onBringSomeoneIn={noop} />);
  expect(container.textContent).not.toMatch(/admit|deny|waiting/i);
  expect(container.querySelector('.latch-accent')).toBeNull();
});

it('gives every row an avatar and a row of its own', () => {
  const { container } = render(<WhosHere people={people} unnamedLabel="Someone" />);
  expect(container.querySelectorAll('.latch-row')).toHaveLength(3);
  expect(container.querySelectorAll('.latch-avatar')).toHaveLength(3);
});

it('ties each panel to its dock button by id, so focus can go home', () => {
  mockWidth(1440);
  const { container } = render(
    <div>
      <button type="button" aria-expanded={false} aria-controls="latch-flyout-people">
        Who’s here
      </button>
      <FlyoutStack panels={[panel('people')]} />
    </div>,
  );
  const card = container.querySelector('[data-panel-id="people"]')!;
  expect(card.id).toBe('latch-flyout-people');
  expect(container.querySelector('[aria-controls="latch-flyout-people"]')).not.toBeNull();
});
