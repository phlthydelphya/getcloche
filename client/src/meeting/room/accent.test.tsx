import { expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { EmptyRoom } from './EmptyRoom';
import { RecoveryCard } from './RecoveryCard';
import { StatusPill } from './StatusPill';
import { CallDock } from './CallDock';
import { RoomFrame } from './RoomFrame';
import { Flyout } from './Flyout';
import { WhosHere } from './WhosHere';
import { Curtain } from './Curtain';

function mockWidth(width: number) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? false : query.includes('1100px') ? width >= 1100 : width >= 720,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })),
  );
}

// The room's accent, and the doorway page's (the RecoveryCard stands on it): one rule, two classes.
const ACCENT = '.latch-accent, .door-accent';
const accentsIn = (container: HTMLElement) => [...container.querySelectorAll(ACCENT)].map(a => a.textContent);
const noop = () => {};

/** The room allows one serif accent: the goodbye card (design/BRAND.md, Type). */
it('keeps the accent out of the empty room in both editions', () => {
  mockWidth(1440);
  const { container } = render(<EmptyRoom edition="consumer" />);
  expect(accentsIn(container)).toEqual([]);
  expect(container.textContent).toBe('You’re the first here. Bring someone in.');
  const { container: team } = render(<EmptyRoom edition="enterprise" />);
  expect(accentsIn(team)).toEqual([]);
});

it('puts the one accent on the goodbye card, around the word in the table', () => {
  const { container } = render(<RecoveryCard kind="left" onHome={noop} />);
  expect(accentsIn(container)).toEqual(['now.']);
  expect(container.querySelector('h1')?.textContent).toBe('The room’s quiet now.');
});

it('leaves every other ending with no accent at all', () => {
  for (const [kind, title] of [
    ['lostLine', 'We lost the private line.'],
    ['permission', 'We can’t reach your camera or mic.'],
    ['full', 'This room is full right now.'],
    ['mediaFailed', 'We couldn’t start your camera or mic.'],
  ] as const) {
    const { container } = render(<RecoveryCard kind={kind} onHome={noop} />);
    expect(accentsIn(container)).toEqual([]);
    expect(container.querySelector('h1')?.textContent).toBe(title);
  }
});

it('keeps the accent out of the pill, the dock, the frame, the panels, the roster and the curtain', () => {
  mockWidth(1440);
  for (const security of ['securing', 'verified', 'failed'] as const) {
    expect(accentsIn(render(<StatusPill security={security} />).container)).toEqual([]);
  }
  expect(
    accentsIn(
      render(
        <CallDock mic={false} camera={false} onToggleMic={noop} onToggleCamera={noop} peopleOpen onTogglePeople={noop} chatAvailable chatUnread={1} onStepOut={noop} />,
      ).container,
    ),
  ).toEqual([]);
  expect(
    accentsIn(
      render(
        <RoomFrame edition="consumer" peopleCount={3} status={<StatusPill security="verified" />} meta="12:42" stage={<p>t</p>} dock={<b>d</b>} />,
      ).container,
    ),
  ).toEqual([]);
  expect(accentsIn(render(<Flyout id="people" title="Who’s here" count={3} onClose={noop} content={<p>x</p>} />).container)).toEqual([]);
  expect(
    accentsIn(
      render(
        <WhosHere
          people={[{ id: 'a', name: 'Alex Morgan', isYou: false, camera: 'resting', mic: 'on' }]}
          unnamedLabel="Someone"
          onBringSomeoneIn={noop}
        />,
      ).container,
    ),
  ).toEqual([]);
  expect(accentsIn(render(<Curtain state="leaving" onDone={noop} />).container)).toEqual([]);
});

it('reads the same to a screen reader with the accent in it', () => {
  const { container } = render(<RecoveryCard kind="left" onHome={noop} />);
  const heading = container.querySelector('h1')!;
  expect(heading.querySelector(ACCENT)?.childElementCount).toBe(0);
  expect(heading.textContent).toBe('The room’s quiet now.');
});
