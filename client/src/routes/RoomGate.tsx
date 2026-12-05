import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { OfflineLayout } from '../layouts/OfflineLayout';
import { PageLoading } from '../meeting/room/Curtain';
import { NotFound } from '../pages/NotFound';
import { isTier } from '../tier/resolveTier';
import { useTier } from '../tier/TierProvider';
import { isRoomLocator } from './registry';

const LegacyCallRoute = lazy(() => import('../legacy/LegacyCallRoute'));

type Phase = 'loading' | 'ready' | 'offline' | 'missing';

export default function RoomGate() {
  const { roomId = '' } = useParams();
  const { setRoomTier } = useTier();
  const valid = isRoomLocator(roomId);
  const [phase, setPhase] = useState<Phase>('loading');
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => { setPhase('loading'); setAttempt(n => n + 1); }, []);

  useEffect(() => {
    if (!valid) return;
    let live = true;
    (async () => {
      try {
        const res = await fetch(`/api/rooms/${roomId}/meta`, { cache: 'no-store', credentials: 'omit' });
        if (!live) return;
        if (res.status === 404) return setPhase('missing');
        if (!res.ok) return setPhase('offline');
        const body = (await res.json()) as { tier?: unknown };
        if (!live) return;
        setRoomTier(isTier(body.tier) ? body.tier : null);
        setPhase('ready');
      } catch {
        if (live) setPhase('offline');
      }
    })();
    return () => { live = false; setRoomTier(null); };
  }, [roomId, valid, attempt, setRoomTier]);

  if (!valid) return <NotFound />;
  if (phase === 'missing') return <NotFound reason="gone" />;
  if (phase === 'offline') {
    return (
      <OfflineLayout
        kind="unreachable"
        chip="Out of reach"
        title="We can’t reach the room."
        lede="Check your connection and try again."
        body="The room may still be open. Try again in a moment."
        onRetry={retry}
      />
    );
  }
  if (phase === 'loading') return <PageLoading />;
  return <Suspense fallback={<PageLoading />}><LegacyCallRoute roomId={roomId} /></Suspense>;
}
