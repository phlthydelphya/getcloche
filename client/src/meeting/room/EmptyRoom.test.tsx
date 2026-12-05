import { expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { EmptyRoom } from './EmptyRoom';

it('says you’re the first here, in both editions, with no accent', () => {
  for (const edition of ['consumer', 'enterprise'] as const) {
    const { container } = render(<EmptyRoom edition={edition} />);
    expect(container.querySelector('.latch-empty-room-line')?.textContent).toBe('You’re the first here. Bring someone in.');
    expect(container.querySelectorAll('.latch-accent')).toHaveLength(0);
  }
});

it('shows the Lines cloche, still, decorative, and never a photo or a moving picture', () => {
  const { container } = render(<EmptyRoom edition="consumer" />);
  const art = container.querySelector('.latch-empty-room-art')!;
  expect(art.classList.contains('cl-mark')).toBe(true);
  expect(art.getAttribute('aria-hidden')).toBe('true');
  expect(art.querySelectorAll('svg > path')).toHaveLength(3);
  expect(art.querySelector('[pathLength]')).toBeNull();
  expect(art.getAttribute('class')).not.toMatch(/breathe|draw/);
  expect(container.querySelector('img')).toBeNull();
});
