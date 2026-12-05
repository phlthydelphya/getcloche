import { expect, it, vi } from 'vitest';
import { createRoom, openPassNotice, PassRequiredError, rememberCreatorToken, takeCreatorToken } from './createRoom';

type Fetch = typeof fetch;

function created(status = 201, token: unknown = 'tok-1') {
  return vi.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) => ({ status, json: async () => ({ creatorToken: token }) }) as unknown as Response,
  );
}

it('posts only the room id, remembers the creator token in memory, and returns the id with S', async () => {
  const f = created();
  const made = await createRoom(f as unknown as Fetch, () => 'abc123', () => 'SECRET-TEXT');
  expect(made).toEqual({ roomId: 'abc123', secretText: 'SECRET-TEXT' });
  const init = f.mock.calls[0][1] as RequestInit;
  expect(init.body).toBe('{"roomId":"abc123"}');
  // The beta gate cookie must reach Caddy; never 'include' (no cross-origin credentials).
  expect(init.credentials).toBe('same-origin');
  expect(takeCreatorToken('abc123')).toBe('tok-1');
  expect(takeCreatorToken('abc123')).toBeNull();
});

it('a remembered token belongs to its own room only', () => {
  rememberCreatorToken('room-a', 'tok-a');
  expect(takeCreatorToken('room-b')).toBeNull();
  expect(takeCreatorToken('room-a')).toBe('tok-a');
  expect(takeCreatorToken('room-a')).toBeNull();
});

it('retries with a fresh id on 409 and gives up on other errors', async () => {
  let n = 0;
  const conflict = vi.fn(async () => ({ status: n++ === 0 ? 409 : 201, json: async () => ({ creatorToken: 't' }) }) as unknown as Response);
  const made = await createRoom(conflict as unknown as Fetch, () => 'id' + n, () => 'S');
  expect(made.roomId).toBe('id1');
  const down = vi.fn(async () => ({ status: 503, json: async () => ({}) }) as unknown as Response);
  await expect(createRoom(down as unknown as Fetch)).rejects.toThrow();
});

it('refuses a 201 without a creator token and remembers nothing', async () => {
  const f = created(201, '');
  await expect(createRoom(f as unknown as Fetch, () => 'nope', () => 'S')).rejects.toThrow(/creator token/);
  expect(takeCreatorToken('nope')).toBeNull();
});

it('a refusal marked by the beta gate is PassRequiredError; any other 403 is a plain failure', async () => {
  const refused = (mark: string | null) => vi.fn(async () => ({
    status: 403,
    headers: new Headers(mark === null ? {} : { 'Cloche-Beta-Gate': mark }),
  }) as unknown as Response);
  const gate = refused('pass-required');
  await expect(createRoom(gate as unknown as Fetch, () => 'r', () => 'S')).rejects.toBeInstanceOf(PassRequiredError);
  // Not retried: the gate answers the same for every id.
  expect(gate).toHaveBeenCalledTimes(1);
  for (const mark of [null, 'other']) {
    const err = await createRoom(refused(mark) as unknown as Fetch, () => 'r', () => 'S').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PassRequiredError);
  }
});

it('the beta notice is a full page load of /beta/notice', () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign });
  try {
    openPassNotice();
    expect(assign).toHaveBeenCalledWith('/beta/notice');
  } finally {
    vi.unstubAllGlobals();
  }
});
