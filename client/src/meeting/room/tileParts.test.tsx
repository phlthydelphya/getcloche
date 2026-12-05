import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Nameplate } from './Nameplate';
import { RestingChip } from './RestingChip';
import { Avatar } from './Avatar';

it('names a person, and marks you', () => {
  expect(render(<Nameplate name="Alex Morgan" />).container.textContent).toBe('Alex Morgan');
  expect(render(<Nameplate name="Jordan" isYou />).container.textContent).toBe('You · Jordan');
});

it('truncates a long name with an ellipsis instead of letting it run', () => {
  const { container } = render(<Nameplate name="Alexandra Montgomery-Wetherby" />);
  const plate = container.querySelector('.latch-nameplate')!;
  expect(plate.className).toContain('latch-nameplate--ellipsis');
});

it('says which device is resting, and nothing else', () => {
  expect(render(<RestingChip camera="resting" mic="on" />).container.textContent).toBe('Camera resting');
  expect(render(<RestingChip camera="on" mic="resting" />).container.textContent).toBe('Mic resting');
  expect(render(<RestingChip camera="resting" mic="resting" />).container.textContent).toBe('Camera and mic resting');
});

it('says nothing when it does not know, and nothing when they are on', () => {
  for (const state of ['on', 'unknown'] as const) {
    expect(render(<RestingChip camera={state} mic={state} />).container.textContent).toBe('');
    expect(render(<RestingChip camera="unknown" mic="unknown" />).container.firstElementChild).toBeNull();
  }
  expect(render(<RestingChip camera="unknown" mic="resting" />).container.textContent).toBe('Mic resting');
  expect(render(<RestingChip camera="resting" mic="unknown" />).container.textContent).toBe('Camera resting');
  expect(render(<RestingChip camera="on" mic="unknown" />).container.firstElementChild).toBeNull();
});

it('gives other people an initial, and picks the fill from the first letter', () => {
  const { container } = render(<Avatar name="Alex Morgan" />);
  const avatar = container.querySelector('.latch-avatar')!;
  expect(avatar.getAttribute('aria-hidden')).toBe('true');
  expect(avatar.querySelector('.latch-avatar-initial')?.textContent).toBe('A');
  const clay = render(<Avatar name="Alex Morgan" />).container.querySelector('.latch-avatar--accent')!;
  const sage = render(<Avatar name="Sam Rivera" />).container.querySelector('.latch-avatar--front')!;
  expect(clay).not.toBeNull();
  expect(sage).not.toBeNull();
});

it('gives you a green circle with your sans initial', () => {
  const { container } = render(<Avatar name="Jordan" isYou />);
  const avatar = container.querySelector('.latch-avatar')!;
  expect(avatar.getAttribute('aria-hidden')).toBe('true');
  expect(avatar.className).toContain('latch-avatar--front');
  expect(avatar.querySelector('img')).toBeNull();
  expect(avatar.querySelector('.latch-avatar-initial')?.textContent).toBe('J');
});

it('leaves the name beside it to carry the text', () => {
  const { container } = render(
    <p>
      <Avatar name="Alex Morgan" /> <span>Alex Morgan</span>
    </p>,
  );
  const avatar = container.querySelector('.latch-avatar')!;
  expect(avatar.getAttribute('aria-hidden')).toBe('true');
  expect(avatar.getAttribute('role')).toBeNull();
  const name = screen.getByText('Alex Morgan');
  expect(avatar.contains(name)).toBe(false);
});
