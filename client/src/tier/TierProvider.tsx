import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { resolveTier, type Tier } from './resolveTier';

interface TierState {
  tier: Tier;
  customerName: string | null;
  capabilities: readonly string[];
  validated: boolean;
  setRoomTier(t: Tier | null): void;
  hasCapability(c: string): boolean;
}

const Ctx = createContext<TierState | null>(null);

export function TierProvider(props: {
  hostTier: Tier;
  customerName?: string | null;
  capabilities?: readonly string[];
  validated?: boolean;
  children: ReactNode;
}) {
  const { hostTier, customerName = null, capabilities = [], validated = false, children } = props;
  const [roomTier, setRoomTierState] = useState<Tier | null>(null);
  const tier = resolveTier(hostTier, roomTier);
  const setRoomTier = useCallback((t: Tier | null) => setRoomTierState(t), []);

  useEffect(() => {
    document.documentElement.dataset.latchTheme = tier;
  }, [tier]);

  const value = useMemo<TierState>(() => ({
    tier, customerName, capabilities, validated, setRoomTier,
    hasCapability: c => capabilities.includes(c),
  }), [tier, customerName, capabilities, validated, setRoomTier]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTier(): TierState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useTier must be used inside TierProvider');
  return v;
}
