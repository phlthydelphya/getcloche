import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RoomFrame } from './RoomFrame';

function mockWidth(width: number) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('1100px') ? width >= 1100 : width >= 720,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })),
  );
}

function frame(props: Partial<React.ComponentProps<typeof RoomFrame>> = {}) {
  return render(
    <RoomFrame
      edition="consumer"
      peopleCount={3}
      status={<span>Settling in…</span>}
      stage={<p>tiles</p>}
      dock={<div className="the-dock" />}
      {...props}
    />,
  );
}

it('reads the head count as the heading, and reads one as Just you', () => {
  mockWidth(1440);
  const { rerender } = frame({ peopleCount: 3 });
  expect(screen.getByRole('heading', { name: '3 people here' }).textContent).toBe('3 people here');
  rerender(<RoomFrame edition="consumer" peopleCount={1} status={<span>s</span>} stage={<p>t</p>} dock={<b>d</b>} />);
  expect(screen.getByRole('heading', { name: 'Just you' }).textContent).toBe('Just you');
});

it('invents no room name', () => {
  mockWidth(1440);
  frame();
  expect(document.body.textContent).not.toMatch(/living room/i);
});

it('carries the edition as the theme attribute', () => {
  mockWidth(1440);
  const { container, rerender } = frame({ edition: 'consumer' });
  expect(container.querySelector('.latch-room')?.getAttribute('data-latch-theme')).toBe('consumer');
  rerender(<RoomFrame edition="enterprise" peopleCount={3} status={<span>s</span>} stage={<p>t</p>} dock={<b>d</b>} />);
  expect(container.querySelector('.latch-room')?.getAttribute('data-latch-theme')).toBe('enterprise');
});

it('keeps the header wordmark still', () => {
  mockWidth(1440);
  const { container } = frame();
  const mark = screen.getByText('Cloche').closest('.ds-wordmark');
  expect(mark?.querySelector('svg')).toBeTruthy();
  expect(container.querySelector('.latch-hug')).toBeNull();
});

it('puts the status and the meta in the header, and the notices, the tiles and then the dock in the stage', () => {
  mockWidth(1440);
  const { container } = frame({
    meta: '12:42',
    notices: <p>Sam is here</p>,
  });
  // Room redesign R1: one sheet holds the header and the body; the stage has no frame of its own.
  const sheet = container.querySelector('.latch-room > .latch-room-sheet')!;
  expect([...sheet.children].map(c => c.className)).toEqual(['latch-room-header', 'latch-room-body']);
  const header = sheet.querySelector('.latch-room-header')!;
  expect(header.querySelector('.latch-room-status')?.textContent).toBe('Settling in…');
  expect(header.querySelector('.latch-room-meta')?.textContent).toBe('12:42');
  const stage = container.querySelector('.latch-room-stage')!;
  expect([...stage.children].map(c => c.className)).toEqual(['latch-room-notices', 'latch-room-tiles', 'the-dock']);
  expect(stage.querySelector('.latch-room-notices')?.textContent).toBe('Sam is here');
});

it('shows the room name and its code in groups of four, and neither when not given', () => {
  mockWidth(1440);
  const { container, rerender } = frame({ roomName: 'Late night letters', roomCode: 'kq7f2mxw9t3e' });
  expect(container.querySelector('.latch-room-name')?.textContent).toBe('Late night letters');
  expect(container.querySelector('.latch-room-code')?.textContent).toBe('kq7f · 2mxw · 9t3e');
  expect(screen.getByLabelText('Room code kq7f2mxw9t3e')).toBeTruthy();
  rerender(<RoomFrame edition="consumer" peopleCount={3} status={<span>s</span>} stage={<p>t</p>} dock={<b>d</b>} roomName="  " />);
  expect(container.querySelector('.latch-room-title')).toBeNull();
});

it('leaves the meta and the notices out when they are not given', () => {
  mockWidth(1440);
  const { container } = frame();
  expect(container.querySelector('.latch-room-meta')).toBeNull();
  expect(container.querySelector('.latch-room-notices')).toBeNull();
});

it('docks panels beside the cameras on tablets and desktops, or below on phones', () => {
  mockWidth(1440);
  const { container, rerender } = frame();
  expect(container.querySelector('.latch-room')?.getAttribute('data-layout')).toBe('stack');
  mockWidth(900);
  rerender(<RoomFrame edition="consumer" peopleCount={3} status={<span>s</span>} stage={<p>t</p>} dock={<b>d</b>} />);
  expect(container.querySelector('.latch-room')?.getAttribute('data-layout')).toBe('stack');
  mockWidth(390);
  rerender(<RoomFrame edition="consumer" peopleCount={3} status={<span>s</span>} stage={<p>t</p>} dock={<b>d</b>} />);
  expect(container.querySelector('.latch-room')?.getAttribute('data-layout')).toBe('sheet');
});

it('leaves out the flyout column when there are no flyouts', () => {
  mockWidth(1440);
  const { container, rerender } = frame();
  expect(container.querySelector('.latch-room-flyouts')).toBeNull();
  rerender(
    <RoomFrame
      edition="consumer"
      peopleCount={3}
      status={<span>s</span>}
      stage={<p>t</p>}
      dock={<b>d</b>}
      flyouts={<p>panels</p>}
    />,
  );
  expect(container.querySelector('.latch-room-flyouts')?.textContent).toBe('panels');
});

it('never wears the accent serif', () => {
  mockWidth(1440);
  frame({ meta: '12:42' });
  expect(document.querySelectorAll('.latch-accent')).toHaveLength(0);
});

it('draws no paper: the seats stand on the ground, with no plate, stage mat, lamp or shade', () => {
  mockWidth(1440);
  const { container } = frame();
  expect(container.querySelector('.latch-room-plate, .latch-room-mat, .latch-room-lamp, .latch-room-shade, .cl-mat')).toBeNull();
});
