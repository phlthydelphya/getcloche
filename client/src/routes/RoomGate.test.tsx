import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { TierProvider, useTier } from '../tier/TierProvider';
import RoomGate from './RoomGate';

vi.mock('../legacy/LegacyCallRoute', () => ({ default: ({ roomId }: { roomId: string }) => <p>call:{roomId}</p> }));

function Theme() { return <span data-testid="tier">{useTier().tier}</span>; }
function setup(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TierProvider hostTier="consumer">
        <Theme />
        <Routes><Route path=":roomId" element={<RoomGate />} /></Routes>
      </TierProvider>
    </MemoryRouter>,
  );
}
const stubFetch = (impl: () => Promise<Response>) => vi.stubGlobal('fetch', vi.fn(impl));

it('upgrades a generic-domain session when room metadata says enterprise', async () => {
  stubFetch(async () => new Response(JSON.stringify({ tier: 'enterprise' }), { status: 200 }));
  setup('/room1');
  expect(await screen.findByText('call:room1')).toBeTruthy();
  expect(screen.getByTestId('tier').textContent).toBe('enterprise');
});
it('shows a reconnect state, not stale data, when the network is down', async () => {
  stubFetch(async () => { throw new TypeError('offline'); });
  setup('/room1');
  expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy();
  expect(screen.queryByText(/call:/)).toBeNull();
});
it('renders not-found for reserved or malformed locators without fetching', async () => {
  const f = vi.fn();
  vi.stubGlobal('fetch', f);
  setup('/api');
  expect(await screen.findByRole('heading', { name: /no room at this address/i })).toBeTruthy();
  expect(f).not.toHaveBeenCalled();
});
it('renders the room-gone page, never blank, for an unknown room (404)', async () => {
  stubFetch(async () => new Response('{}', { status: 404 }));
  setup('/ghost1');
  expect(await screen.findByRole('heading', { name: /everyone has stepped out/i })).toBeTruthy();
});
