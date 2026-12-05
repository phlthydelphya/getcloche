import { expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StatusPill } from './StatusPill';

const WORD = {
  securing: 'Settling in…',
  verified: 'Encrypted',
  failed: 'Private line lost',
} as const;
const LOOK = { securing: 'outline', verified: 'filled', failed: 'broken' } as const;

const states = Object.keys(WORD) as (keyof typeof WORD)[];
const pill = (container: HTMLElement) => container.querySelector('.latch-status-pill')!;

it.each(states)('says exactly its word for %s, as a polite live status, with the matching arch', (security) => {
  const { container } = render(<StatusPill security={security} />);
  const root = pill(container);
  expect(root.textContent).toBe(WORD[security]);
  expect(root.getAttribute('role')).toBe('status');
  expect(root.getAttribute('aria-live')).toBe('polite');
  expect(root.getAttribute('data-security')).toBe(security);
  expect(root.querySelector('svg')?.getAttribute('data-look')).toBe(LOOK[security]);
  expect(screen.getByRole('button', { name: WORD[security] })).toBeTruthy();
});

it('says Settling in when the value is missing', () => {
  const { container } = render(<StatusPill security={undefined as unknown as 'securing'} />);
  expect(pill(container).textContent).toBe(WORD.securing);
  expect(pill(container).getAttribute('data-security')).toBe('securing');
});

it('says Settling in for an unknown value and never guesses verified', () => {
  const { container } = render(<StatusPill security={'bogus' as unknown as 'securing'} />);
  expect(pill(container).textContent).toBe(WORD.securing);
  expect(pill(container).getAttribute('data-security')).toBe('securing');
  expect(container.textContent).not.toContain(WORD.verified);
  expect(container.querySelector('[data-look="filled"]')).toBeNull();
});

it('says Encrypted, and fills the arch, only when verified', () => {
  for (const security of states) {
    const { container } = render(<StatusPill security={security} />);
    expect(container.textContent?.includes(WORD.verified) ?? false).toBe(security === 'verified');
    expect(container.querySelector('[data-look="filled"]') !== null).toBe(security === 'verified');
  }
});

it('never says end-to-end, and draws no lock, shield, key or tick: the only picture is the arch', () => {
  for (const security of states) {
    const { container } = render(<StatusPill security={security} />);
    fireEvent.click(screen.getAllByRole('button').at(-1)!);
    expect(container.textContent?.toLowerCase()).not.toContain('end-to-end');
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(container.querySelector('img, picture')).toBeNull();
  }
});

it('opens a small card with the word and one line when tapped, and closes on Escape', () => {
  const { container } = render(<StatusPill security="verified" />);
  const button = screen.getByRole('button', { name: 'Encrypted' });
  const card = container.querySelector('.cloche-privacy-card')!;
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(card.hasAttribute('hidden')).toBe(true);
  expect(button.getAttribute('aria-controls')).toBe(card.id);
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(card.hasAttribute('hidden')).toBe(false);
  expect(card.textContent).toBe('EncryptedWhat’s said in the room stays with the people in it.');
  expect(pill(container).textContent).toBe('Encrypted');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(card.hasAttribute('hidden')).toBe(true);
});

it('passes id and data attributes through to the status element', () => {
  const { container } = render(<StatusPill security="verified" id="badge" data-epoch="7" />);
  const root = pill(container);
  expect(root.getAttribute('id')).toBe('badge');
  expect(root.getAttribute('data-epoch')).toBe('7');
  expect(root.textContent).toBe(WORD.verified);
});

it('keeps its role, live region and state when a caller passes them', () => {
  const { container } = render(
    <StatusPill security="failed" role="button" aria-live="off" data-security="verified" className="x" />,
  );
  const root = pill(container);
  expect(root.getAttribute('role')).toBe('status');
  expect(root.getAttribute('aria-live')).toBe('polite');
  expect(root.getAttribute('data-security')).toBe('failed');
  expect(root.getAttribute('class')).toBe('latch-status-pill');
});

it('never wears the accent serif', () => {
  for (const security of states) {
    const { container } = render(<StatusPill security={security} />);
    expect(container.querySelectorAll('.latch-accent')).toHaveLength(0);
  }
});

it('seals the circle when verified, and keeps the line out of the pill’s text', () => {
  const { container } = render(<StatusPill security="verified" />);
  const mark = container.querySelector('svg[data-look="filled"]')!;
  // The Lines privacy mark: one ring and one accent stroke across it.
  expect(mark.querySelectorAll('path')).toHaveLength(2);
  expect(container.querySelector('.cloche-privacy-button')!.getAttribute('data-line'))
    .toBe('What’s said in the room stays with the people in it.');
  expect(pill(container).textContent).toBe('Encrypted');
});

// Visible encryption v1: the drawer behind the privacy mark shows this epoch's room code.
const CODE = { epoch: 7, code: '09060 60585 12110 63635' };
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Encrypted' }));

it('shows the room code in the drawer once the call is encrypted, group by group, tagged with its epoch', () => {
  render(<StatusPill security="verified" verify={CODE} />);
  open();
  const code = screen.getByTestId('room-code');
  expect([...code.children].map(group => group.textContent)).toEqual(['09060', '60585', '12110', '63635']);
  expect(code.getAttribute('data-code-epoch')).toBe('7');
  expect(screen.getByText(/if anyone’s is different, stop and say so/)).toBeTruthy();
});

it.each(['securing', 'failed'] as const)('never shows a code while %s, even if one was passed', (security) => {
  render(<StatusPill security={security} verify={CODE} />);
  expect(screen.queryByTestId('room-code')).toBeNull();
});

it('shows no code and no ask button without a code', () => {
  render(<StatusPill security="verified" verify={null} onAskVerify={() => {}} />);
  open();
  expect(screen.queryByTestId('room-code')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Ask everyone to check' })).toBeNull();
});

it('gives only the host the ask button, and it asks', () => {
  const asks: number[] = [];
  const { rerender } = render(<StatusPill security="verified" verify={CODE} />);
  open();
  expect(screen.queryByRole('button', { name: 'Ask everyone to check' })).toBeNull();
  rerender(<StatusPill security="verified" verify={CODE} onAskVerify={() => asks.push(1)} />);
  fireEvent.click(screen.getByRole('button', { name: 'Ask everyone to check' }));
  expect(asks).toEqual([1]);
  rerender(<StatusPill security="verified" verify={CODE} onAskVerify={() => asks.push(1)} verifyAsk={{ seq: 1, fromHost: false }} />);
  expect(screen.getByText('You asked everyone to read their code aloud.')).toBeTruthy();
});

it('opens the drawer on the host’s ask, once per ask, and forgets it when closed', () => {
  const { rerender } = render(<StatusPill security="verified" verify={CODE} verifyAsk={null} />);
  const drawer = screen.getByTestId('security-drawer');
  expect(drawer.hidden).toBe(true);
  rerender(<StatusPill security="verified" verify={CODE} verifyAsk={{ seq: 1, fromHost: true }} />);
  expect(drawer.hidden).toBe(false);
  expect(screen.getByText('The host asks everyone to read this code aloud and compare.')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(drawer.hidden).toBe(true);
  rerender(<StatusPill security="verified" verify={CODE} verifyAsk={{ seq: 1, fromHost: true }} />);
  expect(drawer.hidden).toBe(true);
  open();
  expect(screen.queryByText('The host asks everyone to read this code aloud and compare.')).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  rerender(<StatusPill security="verified" verify={CODE} verifyAsk={{ seq: 2, fromHost: true }} />);
  expect(drawer.hidden).toBe(false);
});

it('does not reopen for an ask from before the mark mounted', () => {
  render(<StatusPill security="verified" verify={CODE} verifyAsk={{ seq: 3, fromHost: true }} />);
  expect(screen.getByTestId('security-drawer').hidden).toBe(true);
});
