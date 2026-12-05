import { expect, it } from 'vitest';
import { loadConfig } from './loadConfig';

const json = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

it('returns a validated config', async () => {
  const r = await loadConfig(json({ tier: 'enterprise', customer: { name: 'Acme' }, capabilities: [] }), 'acme.latch.app', 'latch.app');
  expect(r).toEqual({ status: 'ok', config: { tier: 'enterprise', customer: { name: 'Acme' }, capabilities: [] } });
});
it('fails closed on 404', async () => {
  expect(await loadConfig(json({}, 404), 'x.latch.app', 'latch.app')).toEqual({ status: 'invalid-host' });
});
it('falls back to hostname presentation when the network fails', async () => {
  const boom = (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
  expect(await loadConfig(boom, 'acme.latch.app', 'latch.app')).toEqual({ status: 'unavailable', fallbackTier: 'enterprise' });
});
it('treats malformed bodies and server errors as unavailable', async () => {
  expect((await loadConfig(json({ tier: 'root', capabilities: [] }), 'latch.app', 'latch.app')).status).toBe('unavailable');
  expect((await loadConfig(json({}, 500), 'latch.app', 'latch.app')).status).toBe('unavailable');
});
