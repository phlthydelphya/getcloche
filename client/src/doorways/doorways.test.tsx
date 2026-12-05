import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { GATE_RETRY } from '../admission/guest';
import { NotFound } from '../pages/NotFound';
import { EndingDoor, type Ending } from './EndingDoor';
import { ENDING_QUOTES, pickQuote } from './endingQuotes';
import { PasswordDoor } from './PasswordDoor';
import { WaitingDoor, formatWait } from './WaitingDoor';

afterEach(() => { vi.useRealTimers(); });

function door(phase: 'prompt' | 'error' | 'notice', notice?: { message?: string; label?: string }) {
  const onChange = vi.fn();
  const onSubmit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
  render(<PasswordDoor phase={phase} notice={notice ?? null} value="" onChange={onChange} onSubmit={onSubmit} />);
  return { onChange, onSubmit };
}

it('1b: the prompt names the field Password, describes it, and submits through Come in', () => {
  const { onChange, onSubmit } = door('prompt');
  expect(screen.getByRole('heading', { level: 1, name: 'This room has a password.' })).toBeTruthy();
  const field = screen.getByRole('textbox', { name: 'Password' });
  expect(field.getAttribute('aria-label')).toBe('Password');
  expect(field.getAttribute('aria-describedby')).toBeTruthy();
  expect(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent).toMatch(/message with the link/);
  expect(field.hasAttribute('aria-invalid')).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.change(field, { target: { value: 'abcd' } });
  expect(onChange).toHaveBeenCalledWith('abcd');
  fireEvent.click(screen.getByRole('button', { name: 'Come in' }));
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

it('1c: a failed check marks the field and alerts with the gate retry, word for word', () => {
  door('error');
  expect(screen.getByRole('heading', { level: 1, name: 'Not quite the word.' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toBe(GATE_RETRY);
  expect(screen.getByRole('textbox', { name: 'Password' }).getAttribute('aria-invalid')).toBe('true');
});

it('a guest sent back to the door sees the reason as the headline and the label beside it', () => {
  door('notice', { message: "You weren't let in this time.", label: 'From someone with the password' });
  expect(screen.getByRole('heading', { level: 1, name: "You weren't let in this time." })).toBeTruthy();
  expect(screen.getByText('From someone with the password')).toBeTruthy();
  expect(screen.getByRole('textbox', { name: 'Password' })).toBeTruthy();
});

it('the doorway draws its key on a disc and keeps Come in the one filled button', () => {
  door('prompt');
  expect(screen.getByRole('img', { name: 'A small key, cut for this room only' }).closest('.door-art')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Come in' }).classList.contains('cl-btn--primary')).toBe(true);
  expect(document.querySelectorAll('.door .cl-btn--primary')).toHaveLength(1);
});

it('formats the wait as m:ss', () => {
  expect(formatWait(0)).toBe('0:00');
  expect(formatWait(9.7)).toBe('0:09');
  expect(formatWait(75)).toBe('1:15');
  expect(formatWait(-3)).toBe('0:00');
});

it('1d: the waiting doorway takes the focus, counts the wait, and steps away on request', () => {
  vi.useFakeTimers();
  const onStepAway = vi.fn();
  render(<WaitingDoor name="Mara" note="You've knocked." stream={null} mic={null} camera={null} onStepAway={onStepAway} />);
  expect(screen.getByRole('dialog', { name: /you’ve knocked\. pull up a chair\./i })).toBeTruthy();
  expect(document.activeElement?.id).toBe('door-waiting-title');
  expect(screen.getByRole('status').textContent).toBe("You've knocked.");
  expect(screen.getByRole('timer').textContent).toBe('0:00');
  act(() => { vi.advanceTimersByTime(3000); });
  expect(screen.getByRole('timer').textContent).toBe('0:03');
  expect(screen.getByText('The host sees you as')).toBeTruthy();
  expect(screen.getByText('Camera is resting')).toBeTruthy();
  // Nothing to toggle yet: no mic or camera buttons.
  expect(screen.queryByRole('button', { name: 'Mic' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Step away from the door' }));
  expect(onStepAway).toHaveBeenCalledTimes(1);
});

it('1d: mic and camera toggle through the call once there is something to toggle; no name, no "sees you as"', () => {
  const onMic = vi.fn();
  const onCamera = vi.fn();
  render(<WaitingDoor name="  " note="" stream={null} mic camera={false} onMic={onMic} onCamera={onCamera} onStepAway={() => {}} />);
  expect(screen.queryByText('The host sees you as')).toBeNull();
  const mic = screen.getByRole('button', { name: 'Mic' });
  const camera = screen.getByRole('button', { name: 'Camera' });
  expect(mic.getAttribute('aria-pressed')).toBe('true');
  expect(camera.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(mic);
  fireEvent.click(camera);
  expect(onMic).toHaveBeenCalledWith(false);
  expect(onCamera).toHaveBeenCalledWith(true);
});

it('1e: not found offers Pull up a chair and the way back to the start', () => {
  render(<MemoryRouter><NotFound /></MemoryRouter>);
  expect(screen.getByRole('heading', { level: 1, name: 'No room at this address.' })).toBeTruthy();
  expect(screen.getByText(/missing a letter/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Pull up a chair' })).toBeTruthy();
  expect(screen.getByRole('link', { name: /back to the start/i }).getAttribute('href')).toBe('/');
});

it('1e: a room that is gone says everyone stepped out and strikes its address', () => {
  window.history.replaceState(null, '', '/kq7f-2mxw-9t3e');
  render(<MemoryRouter><NotFound reason="gone" /></MemoryRouter>);
  expect(screen.getByRole('heading', { level: 1, name: 'Everyone has stepped out.' })).toBeTruthy();
  expect(document.querySelector('.door-address del')!.textContent).toBe(`${location.host}/kq7f · 2mxw · 9t3e`);
  const by = document.querySelector('.door-quote-by')!.textContent!.replace('— ', '');
  expect(ENDING_QUOTES.ended.map(q => q.by)).toContain(by);
  window.history.replaceState(null, '', '/');
});

it('1f: each ending has its own page; only a guest who stepped out may come back in', () => {
  const onComeBack = vi.fn();
  const titles = { ended: 'Everyone has stepped out.', removed: 'You’ve been shown the door.', left: 'You’ve stepped out.' } as const;
  for (const [ending, name] of Object.entries(titles) as [Ending, string][]) {
    const view = render(<EndingDoor ending={ending} roomId="kq7f-2mxw-9t3e" onComeBack={onComeBack} />);
    const heading = screen.getByRole('heading', { level: 1, name });
    expect(document.activeElement).toBe(heading);
    expect(document.querySelector('.door-address del')!.textContent).toContain('kq7f · 2mxw · 9t3e');
    const by = document.querySelector('.door-quote-by')!.textContent!.replace('— ', '');
    expect(ENDING_QUOTES[ending].map(q => q.by)).toContain(by);
    expect(screen.queryByRole('button', { name: 'Come back in' }) !== null).toBe(ending === 'left');
    expect(screen.getByRole('link', { name: /back to the start/i }).getAttribute('href')).toBe('/');
    view.unmount();
  }
  render(<EndingDoor ending="left" roomId="kq7f-2mxw-9t3e" />);
  expect(screen.queryByRole('button', { name: 'Come back in' })).toBeNull();
  expect(screen.getByText(/Open a new room whenever you like/)).toBeTruthy();
});

it('1f: the host who closed the room is told it was their doing; guests keep the host line', () => {
  const guest = render(<EndingDoor ending="ended" roomId="kq7f-2mxw-9t3e" />);
  expect(screen.getByText('The host closed the room for everyone. Nothing said in it was kept.')).toBeTruthy();
  expect(screen.queryByText(/^You closed the room/)).toBeNull();
  guest.unmount();
  const host = render(<EndingDoor ending="ended" roomId="kq7f-2mxw-9t3e" host />);
  expect(screen.getByText('You closed the room for everyone. Nothing said in it was kept.')).toBeTruthy();
  expect(screen.queryByText(/^The host closed the room/)).toBeNull();
  host.unmount();
  // The other endings read the same for a host: it is only the closing that is theirs.
  render(<EndingDoor ending="left" roomId="kq7f-2mxw-9t3e" host />);
  expect(screen.getByText('The room carries on without you. Nothing said in it was kept.')).toBeTruthy();
});

it('quotes carry only the line and the person, and every set can be drawn', () => {
  for (const [set, lines] of Object.entries(ENDING_QUOTES)) {
    expect(lines.length).toBeGreaterThan(0);
    for (const q of lines) {
      expect(q.line).not.toMatch(/\(|\)/);
      expect(q.by).not.toMatch(/\(|\)/);
    }
    expect(pickQuote(set as keyof typeof ENDING_QUOTES, () => 0.999999)).toBe(lines[lines.length - 1]);
    expect(pickQuote(set as keyof typeof ENDING_QUOTES, () => 0)).toBe(lines[0]);
  }
});

it('1e: outside a router (unknown host) it offers only the way back', () => {
  render(<NotFound canOpen={false} />);
  expect(screen.queryByRole('button', { name: 'Pull up a chair' })).toBeNull();
  expect(screen.getByRole('link', { name: /back to the start/i })).toBeTruthy();
});
