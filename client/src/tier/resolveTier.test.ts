import { expect, it } from 'vitest';
import { isTier, presentationTierFromHostname, resolveTier } from './resolveTier';

it('room metadata overrides the hostname baseline', () => {
  expect(resolveTier('consumer', 'enterprise')).toBe('enterprise');
  expect(resolveTier('enterprise', 'consumer')).toBe('consumer');
});
it('falls back to the host tier without metadata', () => {
  expect(resolveTier('consumer', null)).toBe('consumer');
  expect(resolveTier('enterprise', undefined)).toBe('enterprise');
});
it('derives presentation from the hostname', () => {
  expect(presentationTierFromHostname('latch.app', 'latch.app')).toBe('consumer');
  expect(presentationTierFromHostname('localhost', 'latch.app')).toBe('consumer');
  expect(presentationTierFromHostname('acme.latch.app', 'latch.app')).toBe('enterprise');
});
it('validates tiers', () => {
  expect(isTier('enterprise')).toBe(true);
  expect(isTier('root')).toBe(false);
  expect(isTier(null)).toBe(false);
});
