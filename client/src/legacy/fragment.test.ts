import { expect, it } from 'vitest';
import { consumeInviteFragment } from './fragment';

it('returns the fragment secret and removes it from the URL and history state', () => {
  history.replaceState(null, '', '/room1?x=1#s3cret');
  expect(consumeInviteFragment()).toBe('s3cret');
  expect(location.hash).toBe('');
  expect(location.pathname + location.search).toBe('/room1?x=1');
  expect(history.state).toBeNull();
});
it('returns null when there is no fragment', () => {
  history.replaceState(null, '', '/room2');
  expect(consumeInviteFragment()).toBeNull();
});
