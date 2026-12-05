import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { OfflineLayout } from './OfflineLayout';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const doorwayCss = readFileSync(join(root, 'client/src/doorways/doorway.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

afterEach(() => { vi.unstubAllGlobals(); });

it('stands on the doorway frame: one wordmark, the chip, the headline, Try again and the way back', () => {
  const onRetry = vi.fn();
  render(<OfflineLayout kind="unreachable" chip="Out of reach" title="We can’t reach the room." lede="Check your connection and try again." body="The room may still be open." onRetry={onRetry} />);
  const door = document.querySelector('main.door')!;
  expect(door.getAttribute('data-door')).toBe('unreachable');
  expect(document.querySelectorAll('.ds-wordmark')).toHaveLength(1);
  expect(document.querySelector('.recovery, .recovery-card, .cloche-wordmark')).toBeNull();
  expect(screen.getByRole('heading', { level: 1, name: 'We can’t reach the room.' })).toBeTruthy();
  expect(screen.getAllByText('Out of reach')).toHaveLength(2); // the chip and the eyebrow over the headline
  expect(screen.getByText('The room may still be open.')).toBeTruthy();
  const retry = screen.getByRole('button', { name: 'Try again' });
  expect(retry.classList.contains('cl-btn--primary')).toBe(true);
  fireEvent.click(retry);
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('link', { name: /back to the start/i }).getAttribute('href')).toBe('/');
  expect(screen.getByRole('link', { name: /back to the start/i }).classList.contains('cl-btn--quiet')).toBe(true);
});

it('says nothing of errors or failures in its words', () => {
  render(<OfflineLayout kind="offline" chip="Off the line" title="You're offline" lede="Rooms need a connection. Reconnect and try again." onRetry={() => {}} />);
  expect(document.body.textContent).not.toMatch(/error|fail/i);
});

it('draws a line at rest on its disc and downloads nothing: there may be no connection', () => {
  render(<OfflineLayout kind="offline" chip="Off the line" title="You're offline" lede="Reconnect and try again." onRetry={() => {}} />);
  expect(document.querySelector('.door-art img')).toBeNull();
  const disc = screen.getByRole('img', { name: 'A line at rest' });
  expect(disc.getAttribute('data-tone')).toBe('cream');
  expect(disc.querySelectorAll('path[pathLength="1"]').length).toBeGreaterThan(0);
});

it('draws its marks in only when motion is allowed', () => {
  expect(doorwayCss).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*:root:not\(\[data-motion='still'\]\) \.door-disc-art path/);
});

it('/offline draws the wordmark exactly once: the doorway’s, not the site header’s as well', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
  render(<MemoryRouter initialEntries={['/offline']}><App /></MemoryRouter>);
  expect(await screen.findByRole('heading', { level: 1, name: "You're offline" })).toBeTruthy();
  expect(document.querySelectorAll('.ds-wordmark, .cloche-wordmark')).toHaveLength(1);
  expect(document.querySelector('.site-header')).toBeNull();
});
