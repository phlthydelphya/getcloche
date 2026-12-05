import { act, render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { TierProvider, useTier } from './TierProvider';

let api!: ReturnType<typeof useTier>;
function Probe() { api = useTier(); return <span data-testid="t">{api.tier}</span>; }

it('applies the room tier override, sets the theme attribute, and never adds capabilities', () => {
  render(<TierProvider hostTier="consumer" capabilities={['x']}><Probe /></TierProvider>);
  expect(document.documentElement.dataset.latchTheme).toBe('consumer');
  act(() => api.setRoomTier('enterprise'));
  expect(api.tier).toBe('enterprise');
  expect(document.documentElement.dataset.latchTheme).toBe('enterprise');
  expect(api.capabilities).toEqual(['x']);
  expect(api.hasCapability('sso')).toBe(false);
  act(() => api.setRoomTier(null));
  expect(api.tier).toBe('consumer');
});
