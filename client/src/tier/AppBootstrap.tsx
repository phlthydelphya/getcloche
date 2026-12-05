import { useEffect, useState, type ReactNode } from 'react';
import { BASE_DOMAIN } from '../env';
import { NotFound } from '../pages/NotFound';
import { loadConfig, type ConfigResult } from './loadConfig';
import { TierProvider } from './TierProvider';

export function AppBootstrap(props: {
  children: ReactNode;
  fetchFn?: typeof fetch;
  hostname?: string;
}) {
  const { children, fetchFn = (input, init) => fetch(input, init), hostname = location.hostname } = props;
  const [result, setResult] = useState<ConfigResult | null>(null);

  useEffect(() => {
    let live = true;
    loadConfig(fetchFn, hostname, BASE_DOMAIN).then(r => { if (live) setResult(r); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!result) return <div className="boot" aria-busy="true" />;
  if (result.status === 'invalid-host') return <NotFound canOpen={false} />;
  const ok = result.status === 'ok';
  return (
    <TierProvider
      hostTier={ok ? result.config.tier : result.fallbackTier}
      customerName={ok ? result.config.customer?.name ?? null : null}
      capabilities={ok ? result.config.capabilities : []}
      validated={ok}
    >
      {children}
    </TierProvider>
  );
}
