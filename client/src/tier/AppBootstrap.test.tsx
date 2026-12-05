import { render, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { AppBootstrap } from './AppBootstrap';

const reply = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

it('renders children once config loads', async () => {
  render(<AppBootstrap fetchFn={reply({ tier: 'consumer', capabilities: [] })} hostname="latch.app"><p>app</p></AppBootstrap>);
  expect(await screen.findByText('app')).toBeTruthy();
  await waitFor(() => expect(document.documentElement.dataset.latchTheme).toBe('consumer'));
});
it('fails closed with not-found on an invalid customer host', async () => {
  render(<AppBootstrap fetchFn={reply({}, 404)} hostname="ghost.latch.app"><p>app</p></AppBootstrap>);
  expect(await screen.findByRole('heading', { name: /no room at this address/i })).toBeTruthy();
  expect(screen.queryByText('app')).toBeNull();
});
it('still renders the shell offline, using hostname presentation only', async () => {
  const boom = (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
  render(<AppBootstrap fetchFn={boom} hostname="acme.latch.app"><p>app</p></AppBootstrap>);
  expect(await screen.findByText('app')).toBeTruthy();
  await waitFor(() => expect(document.documentElement.dataset.latchTheme).toBe('enterprise'));
});
