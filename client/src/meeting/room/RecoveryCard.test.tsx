import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { RecoveryCard } from './RecoveryCard';

const ROWS = [
  { kind: 'lostLine', title: 'We lost the private line.', body: 'Come back in whenever you’re ready.', comeBack: true },
  { kind: 'left', title: 'The room’s quiet now.', body: 'Thanks for being here. Come back in whenever you like.', comeBack: true },
  { kind: 'permission', title: 'We can’t reach your camera or mic.', body: 'Allow them in your browser settings, then come back in.', comeBack: true },
  { kind: 'full', title: 'This room is full right now.', body: 'Try again in a little while, or open a room of your own.', comeBack: false },
  { kind: 'mediaFailed', title: 'We couldn’t start your camera or mic.', body: 'Come back in to try again.', comeBack: true },
  { kind: 'keyLimit', title: 'This call needs a fresh start.', body: 'We changed the locks, just to be safe. Come on back in, it’s getting interesting.', comeBack: true },
  { kind: 'incompatible', title: 'This room is on a different version.', body: 'We did some minor renovations while you were away. Reload the page, or ask the host for the keys to a new room.', comeBack: false },
] as const;

it.each(ROWS)('renders the $kind row of the table, word for word', ({ kind, title, body, comeBack }) => {
  const onHome = vi.fn();
  const { container } = render(<RecoveryCard kind={kind} onHome={onHome} onComeBack={vi.fn()} />);
  const heading = container.querySelector('h1')!;
  expect(heading.textContent).toBe(title);
  expect(container.querySelector('.latch-recovery-body')?.textContent).toBe(body);
  // The one link is the logo, the way home (HomeMark); the card's own actions are buttons.
  expect([...container.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(['/']);
  const buttons = [...container.querySelectorAll('button')].map(b => b.textContent);
  expect(buttons).toEqual(comeBack ? ['Come back in', 'Home'] : ['Home']);
});

const NO_RETURN = [
  { kind: 'lostLine', body: 'Open a new room when you’re ready.' },
  { kind: 'left', body: 'Thanks for being here. Open a new room whenever you like.' },
  { kind: 'permission', body: 'Allow them in your browser settings, then open a new room.' },
  { kind: 'full', body: 'Try again in a little while, or open a room of your own.' },
  { kind: 'mediaFailed', body: 'Open a new room when you’re ready.' },
  { kind: 'keyLimit', body: 'We changed the locks, just to be safe. Open a new room whenever you’re ready.' },
  { kind: 'incompatible', body: 'We did some minor renovations while you were away. Reload the page, or ask the host for the keys to a new room.' },
] as const;

it.each(NO_RETURN)('without a way back, the $kind card promises none', ({ kind, body }) => {
  const { container } = render(<RecoveryCard kind={kind} onHome={() => {}} />);
  expect(container.querySelector('.latch-recovery-body')?.textContent).toBe(body);
  expect(container.textContent?.toLowerCase()).not.toMatch(/come (on )?back/);
  expect([...container.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Home']);
});

it('has no Come back in on a full room', () => {
  render(<RecoveryCard kind="full" onHome={() => {}} onComeBack={() => {}} />);
  expect(screen.queryByRole('button', { name: 'Come back in' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Home' })).toBeTruthy();
});

it('calls onComeBack and onHome, and does nothing else', () => {
  const onComeBack = vi.fn();
  const onHome = vi.fn();
  const { container } = render(<RecoveryCard kind="left" onHome={onHome} onComeBack={onComeBack} />);
  fireEvent.click(screen.getByRole('button', { name: 'Come back in' }));
  fireEvent.click(screen.getByRole('button', { name: 'Home' }));
  expect(onComeBack).toHaveBeenCalledTimes(1);
  expect(onHome).toHaveBeenCalledTimes(1);
  expect(container.querySelector('input, textarea, select')).toBeNull();
});

it('puts the focus on the title when it arrives', () => {
  const { container } = render(<RecoveryCard kind="lostLine" onHome={() => {}} />);
  const heading = container.querySelector('h1')!;
  expect(heading.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(heading);
});

it('has no reason, error or id prop to reach it with', () => {
  render(<RecoveryCard kind="permission" onHome={() => {}} {...({ reason: 'x' } as object)} />);
  expect(document.body.textContent).not.toContain('x');
});

it('leaves the main landmark to the room layout it renders inside', () => {
  render(
    <main>
      <RecoveryCard kind="lostLine" onHome={() => {}} />
    </main>,
  );
  expect(screen.getAllByRole('main')).toHaveLength(1);
});
