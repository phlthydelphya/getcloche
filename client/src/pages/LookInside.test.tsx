import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LookInside } from './LookInside';

vi.mock('../routes/createRoom', () => ({
  createRoom: vi.fn(),
  openPassNotice: vi.fn(),
  PassRequiredError: class PassRequiredError extends Error {},
}));

const getUserMedia = vi.fn();
const fetchSpy = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia, enumerateDevices: vi.fn(async () => []) } });
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  getUserMedia.mockClear();
  fetchSpy.mockClear();
});

const view = () => render(<MemoryRouter><LookInside /></MemoryRouter>);
const tour = () => document.querySelector('.li-tour') as HTMLElement;
const pill = () => document.querySelector('[data-security]') as HTMLElement;
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it('is the real room with made-up people, and says so: three seats, the tour card, nothing live', () => {
  view();
  expect(document.querySelector('.latch-room')).not.toBeNull();
  expect(within(tour()).getByText('A look inside · nothing here is live')).toBeTruthy();
  expect(within(tour()).getByRole('heading', { level: 2 }).textContent).toBe('This is a room, as the host sees it.');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('3 people here');
  expect(within(tour()).getByRole('link', { name: 'Back to Cloche' }).getAttribute('href')).toBe('/');
});

it('never asks for a camera or a mic and sends nothing, whatever is pressed', () => {
  view();
  for (const name of ['Mic', 'Camera']) {
    const button = screen.getByRole('button', { name });
    fireEvent.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
  }
  fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
  fireEvent.click(screen.getByRole('button', { name: 'Raise a hand' }));
  wait(10_000);
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('Riley knocks, and only the host lets them in; the keys change before the pill says Encrypted again', () => {
  view();
  expect(document.querySelector('.host-knock')).toBeNull();
  wait(2500);
  const knock = document.querySelector('.host-knock') as HTMLElement;
  expect(knock.textContent).toContain('Riley is waiting');
  expect(within(tour()).getByRole('heading', { level: 2 }).textContent).toBe('Riley is at the door.');
  expect(pill().dataset.security).toBe('verified');
  expect(pill().dataset.epoch).toBe('1');
  fireEvent.click(within(knock).getByRole('button', { name: 'Let in' }));
  expect(document.querySelector('.host-knock')).toBeNull();
  expect(pill().dataset.security).toBe('securing');
  expect(pill().dataset.epoch).toBeUndefined();
  wait(1600);
  expect(pill().dataset.security).toBe('verified');
  expect(pill().dataset.epoch).toBe('2');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('4 people here');
  expect(within(tour()).getByRole('heading', { level: 2 }).textContent).toBe('Riley’s in.');
});

it('Not now leaves Riley waiting in Who’s here, where Let in still works', () => {
  view();
  wait(2500);
  fireEvent.click(within(document.querySelector('.host-knock') as HTMLElement).getByRole('button', { name: 'Not now' }));
  expect(document.querySelector('.host-knock')).toBeNull();
  expect(within(tour()).getByRole('heading', { level: 2 }).textContent).toBe('Riley waits at the door.');
  fireEvent.click(screen.getByRole('button', { name: 'Let in Riley' }));
  wait(1600);
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('4 people here');
});

it('stepping out ends the walkthrough on the real Pull up a chair, says joining needs no pass, and can start again', () => {
  view();
  fireEvent.click(document.getElementById('leave') ?? screen.getByRole('button', { name: /Step out/ }));
  fireEvent.click(screen.getByRole('button', { name: 'End meeting for all' }));
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Now pull up a real chair.');
  expect(screen.getByRole('button', { name: 'Pull up a chair' })).toBeTruthy();
  expect(document.body.textContent).toContain('Joining one never does: if someone sent you a room link, open it.');
  fireEvent.click(screen.getByRole('button', { name: 'Walk through again' }));
  expect(within(tour()).getByRole('heading', { level: 2 }).textContent).toBe('This is a room, as the host sees it.');
});

it('Skip to the end goes straight to the last page', () => {
  view();
  fireEvent.click(within(tour()).getByRole('button', { name: 'Skip to the end' }));
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Now pull up a real chair.');
});
