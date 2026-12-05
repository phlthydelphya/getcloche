export type Tier = 'consumer' | 'enterprise';

export function isTier(v: unknown): v is Tier {
  return v === 'consumer' || v === 'enterprise';
}

/** Hostname sets the baseline; room metadata, when present, overrides it. */
export function resolveTier(hostTier: Tier, roomTier: Tier | null | undefined): Tier {
  return roomTier ?? hostTier;
}

/** Presentation only. Authorization always comes from the server (/api/config). */
export function presentationTierFromHostname(hostname: string, baseDomain: string): Tier {
  return hostname.toLowerCase().endsWith('.' + baseDomain.toLowerCase()) ? 'enterprise' : 'consumer';
}
