import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import knock from '@latch/cloche-ds/marks/knock.svg?raw';
import { Mark, drawable } from './Mark';

afterEach(() => vi.unstubAllGlobals());

it('draws a mark file inline, decorative, with nothing by url', () => {
  const { container } = render(<Mark svg={knock} />);
  const box = container.firstElementChild!;
  expect(box.classList.contains('cl-mark')).toBe(true);
  expect(box.getAttribute('aria-hidden')).toBe('true');
  expect(box.getAttribute('style')).toBeNull();
  expect(box.querySelector('svg')!.getAttribute('viewBox')).toBe('0 0 24 24');
  expect(container.innerHTML).not.toMatch(/\b(href|src)=|url\(/);
  expect(screen.queryByRole('img')).toBeNull();
  expect(box.textContent).toBe('');
});

it('inks in the text colour, its accent in --cl-mark-accent', () => {
  const { container } = render(<Mark svg={knock} />);
  expect(container.innerHTML).not.toMatch(/(stroke|fill)="#/);
  expect(container.innerHTML).toMatch(/currentColor/);
  expect(container.innerHTML).toMatch(/var\(--cl-mark-accent, currentColor\)/);
});

it('takes a size and a class, and fetches nothing at render', () => {
  const fetchSpy = vi.fn(() => Promise.reject(new Error('no network in a render')));
  vi.stubGlobal('fetch', fetchSpy);
  const { container } = render(<Mark svg={knock} size={22} className="pj-knock-mark" />);
  const box = container.firstElementChild as HTMLElement;
  expect(box.className).toBe('cl-mark pj-knock-mark');
  expect([box.style.width, box.style.height]).toEqual(['22px', '22px']);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('measures every stroke as 1 for drawing, and changes nothing else', () => {
  const drawn = drawable(knock);
  expect(drawn.match(/<path pathLength="1" /g)?.length).toBe(knock.match(/<path /g)?.length);
  expect(drawn.replace(/pathLength="1" /g, '')).toBe(knock);
});
