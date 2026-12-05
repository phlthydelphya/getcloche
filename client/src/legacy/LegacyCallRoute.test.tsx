import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { formatRoomSecret, generateRoomSecret } from '../admission';

const consume = vi.fn<() => string | null>();
vi.mock('./fragment', () => ({ consumeInviteFragment: () => consume() }));

type MountOpts = { roomId: string; invite?: { secret: Uint8Array; creatorToken?: string }; onView?: (view: unknown) => void };
const mount = vi.fn((_container: HTMLElement, _opts: MountOpts) => ({ ready: Promise.resolve(), unmount: vi.fn(), endMeeting: vi.fn(), stepOut: vi.fn() }));
vi.mock('./adapter', () => ({ mountLegacyCall: (container: HTMLElement, opts: MountOpts) => mount(container, opts) }));
// The pre-join hands over at once here; its own behaviour is tested in
// PreJoin.test.tsx and the room test's C1 block.
vi.mock('./PreJoin', async () => {
  const { useEffect } = await import('react');
  return {
    PreJoin({ onReady }: { onReady: (media: { stream: MediaStream; name: string }) => void }) {
      useEffect(() => onReady({ stream: { getTracks: () => [] } as unknown as MediaStream, name: 'Ada' }), [onReady]);
      return null;
    },
  };
});

import LegacyCallRoute from './LegacyCallRoute';

it('switch on: consumes the fragment and mounts the legacy call with an invite', () => {
  const secret = generateRoomSecret();
  const text = formatRoomSecret(secret);
  consume.mockReturnValue(text);
  render(<LegacyCallRoute roomId="demo" />);
  expect(mount).toHaveBeenCalledTimes(1);
  const [container, opts] = mount.mock.calls[0];
  expect(container).toBeTruthy();
  expect(opts.roomId).toBe('demo');
  expect(opts.invite).toBeDefined();
  expect(opts.invite?.secret).toEqual(secret);
  expect(consume).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: /come in/i })).toBeNull();
  // Q3: the share panel opens only from More, never on its own (UX-01 A3).
  expect(screen.queryByLabelText(/share this room/i)).toBeNull();
});

it('switch on: a failed legacy load shows the recovery card', async () => {
  const secret = generateRoomSecret();
  const text = formatRoomSecret(secret);
  consume.mockReturnValue(text);
  mount.mockReturnValueOnce({ ready: Promise.reject(new Error('nope')), unmount: vi.fn(), endMeeting: vi.fn(), stepOut: vi.fn() });
  render(<LegacyCallRoute roomId="demo" />);
  expect(await screen.findByRole('heading', { name: /couldn't start/i })).toBeTruthy();
});

it('host reclaim: a host link makes this tab the host, and the pass rides in to the call from memory', () => {
  const secret = generateRoomSecret();
  const pass = 'Zm9vYmFyYmF6cXV4cXV1eA';
  consume.mockReturnValue(`${formatRoomSecret(secret)}&host=${pass}&name=Tea`);
  mount.mockClear();
  render(<LegacyCallRoute roomId="demo" />);
  expect(mount).toHaveBeenCalledTimes(1);
  expect(mount.mock.calls[0][1].invite?.creatorToken).toBe(pass);
  expect(mount.mock.calls[0][1].invite?.secret).toEqual(secret);
});

it('host reclaim: a pass holder outside the group gets the Back as host door, which ends or leaves', async () => {
  const { act, fireEvent } = await import('@testing-library/react');
  consume.mockReturnValue(`${formatRoomSecret(generateRoomSecret())}&host=Zm9vYmFyYmF6cXV4cXV1eA`);
  mount.mockClear();
  render(<LegacyCallRoute roomId="demo" />);
  const opts = mount.mock.calls[0][1];
  const handle = mount.mock.results[0].value;
  act(() => opts.onView?.({
    role: 'host', canInvite: true, security: 'securing', epoch: null, ended: null, mic: null, camera: null,
    people: [], waiting: [], hostPass: true,
  }));
  const door = screen.getByRole('dialog', { name: /you’re back/i });
  fireEvent.click(screen.getByRole('button', { name: 'End meeting for all' }));
  expect(handle.endMeeting).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Leave it running' }));
  expect(handle.stepOut).toHaveBeenCalledTimes(1);
  expect(door).toBeTruthy();
});
