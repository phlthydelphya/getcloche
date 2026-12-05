import { expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { Accent } from './Accent';

it('wraps a few words in one span and adds no element of its own', () => {
  const { container } = render(
    <h1>
      You’re <Accent>here.</Accent> Bring someone in.
    </h1>,
  );
  const accent = container.querySelector('.latch-accent');
  expect(accent?.tagName).toBe('SPAN');
  expect(accent?.textContent).toBe('here.');
  expect(accent?.querySelectorAll('*')).toHaveLength(0);
  expect(container.querySelector('h1')?.textContent).toBe('You’re here. Bring someone in.');
});
