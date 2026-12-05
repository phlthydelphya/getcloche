import { isTier, presentationTierFromHostname, type Tier } from './resolveTier';

export interface SiteConfig { tier: Tier; customer?: { name: string }; capabilities: string[] }
export type ConfigResult =
  | { status: 'ok'; config: SiteConfig }
  | { status: 'invalid-host' }
  | { status: 'unavailable'; fallbackTier: Tier };

export async function loadConfig(fetchFn: typeof fetch, hostname: string, baseDomain: string): Promise<ConfigResult> {
  const fallbackTier = presentationTierFromHostname(hostname, baseDomain);
  let res: Response;
  try {
    res = await fetchFn('/api/config', { cache: 'no-store', credentials: 'omit' });
  } catch {
    return { status: 'unavailable', fallbackTier };
  }
  if (res.status === 404) return { status: 'invalid-host' };
  if (!res.ok) return { status: 'unavailable', fallbackTier };
  try {
    const body = (await res.json()) as Partial<SiteConfig> & { customer?: { name?: unknown } };
    if (!isTier(body.tier) || !Array.isArray(body.capabilities) || !body.capabilities.every(c => typeof c === 'string')) {
      return { status: 'unavailable', fallbackTier };
    }
    const config: SiteConfig = { tier: body.tier, capabilities: body.capabilities };
    if (typeof body.customer?.name === 'string') config.customer = { name: body.customer.name };
    return { status: 'ok', config };
  } catch {
    return { status: 'unavailable', fallbackTier };
  }
}
