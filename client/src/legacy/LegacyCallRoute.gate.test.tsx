import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../admission/switch', () => ({ GUEST_FLOW_ENABLED: true }));

const consume = vi.fn<() => string | null>();
vi.mock('./fragment', () => ({ consumeInviteFragment: () => consume() }));

const unmount = vi.fn();
const mount = vi.fn((_container: HTMLElement, _opts: { roomId: string; invite?: Invite }) => ({ ready: Promise.resolve(), unmount }));
vi.mock('./adapter', () => ({
  mountLegacyCall: (container: HTMLElement, opts: { roomId: string; invite?: Invite }) => mount(container, opts),
}));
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

import { decodeRoomSecret, formatRoomSecret, generateRoomSecret } from '../admission';
import type { GuestInvite, Invite } from './adapter';
import { rememberCreatorToken, takeCreatorToken } from '../routes/createRoom';
import LegacyCallRoute from './LegacyCallRoute';

// UI Pass 2 (doorway 1b): the prompt is the headline and its lede.
const PROMPT_TITLE = 'This room has a password.';
const PROMPT_LEDE = 'Paste it or type it in.';
const RETRY = "That password doesn't look right. Check it and try again.";

const fetchSpy = vi.fn();
vi.stubGlobal('fetch', fetchSpy);

beforeEach(() => {
  consume.mockReset();
  mount.mockClear();
  unmount.mockClear();
  fetchSpy.mockClear();
});

function mountedInvite(): Invite {
  const opts = mount.mock.calls[0][1];
  if (!opts?.invite) throw new Error('legacy client mounted without an invite');
  return opts.invite;
}

it('switch on: no S shows the 2.3 prompt and never mounts the legacy client', () => {
  consume.mockReturnValue(null);
  render(<LegacyCallRoute roomId="demo" />);
  expect(screen.getByRole('heading', { name: PROMPT_TITLE })).toBeTruthy();
  expect(screen.getByText(PROMPT_LEDE)).toBeTruthy();
  expect(mount).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('switch on: a fragment that fails its check shows the 2.3 retry and sends nothing', () => {
  consume.mockReturnValue('not-a-secret');
  render(<LegacyCallRoute roomId="demo" />);
  expect(screen.getByText(RETRY)).toBeTruthy();
  expect(mount).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('switch on: a typed password that fails its check sends nothing and shows the retry', () => {
  consume.mockReturnValue(null);
  render(<LegacyCallRoute roomId="demo" />);
  fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'ZZZZ' } });
  fireEvent.click(screen.getByRole('button', { name: /come in/i }));
  expect(screen.getByText(RETRY)).toBeTruthy();
  expect(mount).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('switch on: a valid fragment mounts the legacy client with S in memory only', () => {
  const text = formatRoomSecret(generateRoomSecret());
  consume.mockReturnValue(text);
  render(<LegacyCallRoute roomId="demo" />);
  expect(mount).toHaveBeenCalledTimes(1);
  const invite = mountedInvite();
  expect(invite.secret).toEqual(decodeRoomSecret(text));
  expect(invite.secret.byteLength).toBe(16);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('switch on: a valid typed password mounts the legacy client', () => {
  const text = formatRoomSecret(generateRoomSecret());
  consume.mockReturnValue(null);
  render(<LegacyCallRoute roomId="demo" />);
  fireEvent.change(screen.getByLabelText(/password/i), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: /come in/i }));
  expect(mount).toHaveBeenCalledTimes(1);
  expect(mountedInvite().secret).toEqual(decodeRoomSecret(text));
});

it('switch on: a guest returned to the gate shows the outcome and unmounts the call', () => {
  consume.mockReturnValue(formatRoomSecret(generateRoomSecret()));
  render(<LegacyCallRoute roomId="demo" />);
  const invite = mountedInvite() as GuestInvite;
  act(() => {
    invite.onState?.({ phase: 'gate', reason: 'no-host', message: 'The host has left', label: 'Server said' });
  });
  expect(screen.getByText('The host has left')).toBeTruthy();
  expect(screen.getByText('Server said')).toBeTruthy();
  expect(unmount).toHaveBeenCalledTimes(1);
});

it('switch on: the creating tab mounts a host invite with the remembered creator token, once', () => {
  rememberCreatorToken('demo', 'tok-1');
  consume.mockReturnValue(formatRoomSecret(generateRoomSecret()));
  render(<LegacyCallRoute roomId="demo" />);
  expect(mount).toHaveBeenCalledTimes(1);
  const invite = mountedInvite();
  expect('creatorToken' in invite ? invite.creatorToken : undefined).toBe('tok-1');
  expect(invite.secret.byteLength).toBe(16);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(takeCreatorToken('demo')).toBeNull();
});

it('switch on: without a remembered token the mount is a guest invite', () => {
  consume.mockReturnValue(formatRoomSecret(generateRoomSecret()));
  render(<LegacyCallRoute roomId="demo" />);
  expect(mount).toHaveBeenCalledTimes(1);
  expect('creatorToken' in mountedInvite()).toBe(false);
});
