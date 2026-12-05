import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Wordmark } from '../ds/Wordmark';
import { HomeMark } from './HomeMark';
import { NotFound } from '../pages/NotFound';
import { RecoveryCard } from '../meeting/room/RecoveryCard';

const stopNav = (event: Event) => event.preventDefault();

it('the logo is a link home, and runs onLeave first on a plain click only', () => {
  const onLeave = vi.fn();
  render(<HomeMark onLeave={onLeave}><Wordmark /></HomeMark>);
  const link = screen.getByRole('link', { name: 'Cloche' });
  expect(link.getAttribute('href')).toBe('/');
  link.addEventListener('click', stopNav);
  fireEvent.click(link, { ctrlKey: true });
  expect(onLeave).not.toHaveBeenCalled();
  fireEvent.click(link);
  expect(onLeave).toHaveBeenCalledTimes(1);
});

it('asks instead of leaving when onAsk is set, on a plain click only', () => {
  const onAsk = vi.fn();
  const onLeave = vi.fn();
  render(<HomeMark onAsk={onAsk} onLeave={onLeave}><Wordmark /></HomeMark>);
  const link = screen.getByRole('link', { name: 'Cloche' });
  expect(link.getAttribute('href')).toBe('/');
  const held: boolean[] = [];
  const watch = (event: Event) => { held.push(event.defaultPrevented); event.preventDefault(); };
  window.addEventListener('click', watch);
  fireEvent.click(link, { shiftKey: true });
  fireEvent.click(link, { button: 1 });
  expect(onAsk).not.toHaveBeenCalled();
  fireEvent.click(link);
  window.removeEventListener('click', watch);
  expect(onAsk).toHaveBeenCalledTimes(1);
  expect(onLeave).not.toHaveBeenCalled();
  expect(held).toEqual([false, false, true]); // only the plain click holds the page load
});

it('the doorways and the recovery card carry the logo as the way home', () => {
  const nf = render(<NotFound canOpen={false} />);
  expect(screen.getByRole('link', { name: 'Cloche' }).getAttribute('href')).toBe('/');
  nf.unmount();
  render(<RecoveryCard kind="lostLine" onHome={() => {}} />);
  expect(screen.getByRole('link', { name: 'Cloche' }).getAttribute('href')).toBe('/');
});
