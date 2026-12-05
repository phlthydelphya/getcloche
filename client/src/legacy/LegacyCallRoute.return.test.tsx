import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../admission/switch', () => ({ GUEST_FLOW_ENABLED: true }));

vi.mock('./fragment', () => ({
  consumeInviteFragment: () => (globalThis as { __fragment?: string | null }).__fragment ?? null,
}));

// Only app.js is mocked. Its real module body is loaded (so the real leave()
// runs — that is the code under test) and reached by the adapter through
// globalThis.__latchLegacy; attachGuest captures the guest invite so the test
// can drive onState exactly as the legacy client would.
vi.mock('../../app.js', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(here, '../../app.js'), 'utf8').replace(/^import .*\r?\n/, '');
  new Function(source)();
  const real = (globalThis as { __latchLegacy?: { leave(): void; attachView(view: unknown): void } }).__latchLegacy;
  if (!real) throw new Error('the legacy app did not install __latchLegacy');
  (globalThis as { __latchLegacy?: unknown }).__latchLegacy = {
    join: async () => {},
    leave: () => real.leave(),
    attachView: (view: unknown) => real.attachView(view),
    setMic: () => {},
    setCamera: () => {},
    stepOut: () => {},
    answerKnock: () => {},
    bindControls: () => {},
    attachGuest: (invite: unknown) => { (globalThis as { __guestInvite?: unknown }).__guestInvite = invite; },
  };
  return {};
});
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

import { formatRoomSecret, generateRoomSecret } from '../admission';
import { RouteErrorBoundary } from '../pages/RouteErrorBoundary';
import LegacyCallRoute from './LegacyCallRoute';

type GuestInviteProbe = { onState?: (update: Record<string, string>) => void };

beforeEach(() => {
  (globalThis as { __guestInvite?: unknown }).__guestInvite = undefined;
  (globalThis as { __fragment?: string | null }).__fragment = formatRoomSecret(generateRoomSecret());
});

it('a guest sent back to the gate renders the notice instead of the error boundary', async () => {
  const view = render(
    <RouteErrorBoundary>
      <LegacyCallRoute roomId="demo" />
    </RouteErrorBoundary>,
  );
  await vi.waitFor(() => {
    expect((globalThis as { __guestInvite?: unknown }).__guestInvite).toBeTruthy();
  });
  const invite = (globalThis as { __guestInvite?: GuestInviteProbe }).__guestInvite!;

  await act(async () => {
    invite.onState?.({
      phase: 'gate',
      reason: 'denied',
      message: "The host didn't let you in",
      label: 'From someone with the password',
    });
  });

  expect(screen.getByText("The host didn't let you in")).toBeTruthy();
  expect(screen.getByText('From someone with the password')).toBeTruthy();
  expect(screen.getByLabelText(/password/i)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: /didn’t load/i })).toBeNull();
  view.unmount();
});
