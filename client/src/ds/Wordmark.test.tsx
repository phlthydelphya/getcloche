import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BRAND_NAME } from '../brand/name';
import lockup from '@latch/cloche-ds/logos/cloche-wordmark.svg?raw';
import { Wordmark } from './Wordmark';

afterEach(() => vi.unstubAllGlobals());

it('reads as the public name and nothing more: no mark, no codename, the lockup decorative', () => {
  const { container } = render(<Wordmark />);
  const word = container.firstElementChild as HTMLElement;
  expect(word.classList.contains('ds-wordmark')).toBe(true);
  expect(screen.getByText(BRAND_NAME).closest('.ds-wordmark')).toBe(word);
  expect(word.textContent!.trim()).toBe('Cloche');
  expect(container.textContent).not.toMatch(/™|Latch/);
  const art = word.querySelector('.ds-wordmark-art')!;
  expect(art.getAttribute('aria-hidden')).toBe('true');
  // The drawing is the lockup file, inlined: same box, same four paths.
  expect(art.querySelector('svg')!.getAttribute('viewBox')).toBe(lockup.match(/viewBox="([^"]+)"/)![1]);
  expect(art.querySelectorAll('path')).toHaveLength(4);
  expect(screen.queryByRole('img')).toBeNull();
});

it('fetches nothing and draws no img', () => {
  const fetchSpy = vi.fn(() => Promise.reject(new Error('no network in a render')));
  vi.stubGlobal('fetch', fetchSpy);
  const { container } = render(<Wordmark />);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(container.querySelector('img')).toBeNull();
  expect(container.innerHTML).not.toMatch(/\b(href|src)=|url\(/);
});

it('sizes through one custom property: set by size, or left to the page', () => {
  const { container } = render(<><Wordmark /><Wordmark size={48} className="site-wordmark" /></>);
  const [first, second] = [...container.children] as HTMLElement[];
  expect(first.getAttribute('style')).toBeNull();
  expect(second.getAttribute('style')).toContain('--ds-wordmark-size: 48px');
  expect(second.className).toBe('ds-wordmark site-wordmark');
});
