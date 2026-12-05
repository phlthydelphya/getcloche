import { expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { Curtain } from './Curtain';

function mockMotion(reduce: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reduce : true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })),
  );
}

it('renders the curtain between screens: the Lines cloche drawing in over "Settling in…"', () => {
  mockMotion(false);
  const { container } = render(<Curtain state="leaving" onDone={() => {}} />);
  const layer = container.querySelector('.latch-curtain')!;
  expect(layer.getAttribute('aria-hidden')).toBe('true');
  const mark = container.querySelector('.latch-curtain-mark.latch-curtain-mark--draw')!;
  expect(mark.classList.contains('cl-mark')).toBe(true);
  const paths = [...mark.querySelectorAll('svg > path')];
  expect(paths).toHaveLength(3);
  expect(paths.every(p => p.getAttribute('pathLength') === '1')).toBe(true);
  expect(paths[1].getAttribute('style')).toContain('var(--cl-mark-accent');
  expect(container.querySelector('[data-look], mask')).toBeNull();
  expect(container.querySelector('.latch-wordmark')).toBeNull();
  expect(container.querySelector('.latch-curtain-label')?.textContent).toBe('Settling in…');
  expect(container.querySelectorAll('.latch-sphere')).toHaveLength(0);
});

it('traps no focus: nothing in it can be tabbed to', () => {
  mockMotion(false);
  const { container } = render(<Curtain state="leaving" onDone={() => {}} />);
  expect(container.querySelectorAll('button, a, input, [tabindex]')).toHaveLength(0);
});

it('shows nothing until it is leaving', () => {
  mockMotion(false);
  const { container } = render(<Curtain state="arriving" onDone={() => {}} />);
  const layer = container.querySelector('.latch-curtain')!;
  expect(layer.className).toContain('latch-curtain--hidden');
  expect(layer.className).not.toContain('latch-curtain--contained');
});

it('renders nothing under reduced motion and says it is done on the next frame', async () => {
  mockMotion(true);
  const onDone = vi.fn();
  const { container } = render(<Curtain state="leaving" onDone={onDone} />);
  expect(container.querySelector('.latch-curtain')).toBeNull();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(onDone).toHaveBeenCalledTimes(1);
});

it('says it is done once when motion is allowed too', async () => {
  mockMotion(false);
  vi.useFakeTimers();
  try {
    const onDone = vi.fn();
    render(<Curtain state="leaving" onDone={onDone} />);
    expect(onDone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(onDone).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('can be contained inside the frame instead of covering the screen', () => {
  mockMotion(false);
  const { container } = render(<Curtain state="leaving" onDone={() => {}} contained />);
  expect(container.querySelector('.latch-curtain')?.className).toContain('latch-curtain--contained');
});

it('never wears the accent serif', () => {
  mockMotion(false);
  const { container } = render(<Curtain state="leaving" onDone={() => {}} />);
  expect(container.querySelectorAll('.latch-accent')).toHaveLength(0);
});
