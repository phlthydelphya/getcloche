import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { PageCurtain } from './layouts/PageCurtain';
import { RoomLayout } from './layouts/RoomLayout';
import { SiteLayout } from './layouts/SiteLayout';
import { PageLoading } from './meeting/room/Curtain';
import { HowItWorks } from './pages/HowItWorks';
import { Landing } from './pages/Landing';
import { NotFound } from './pages/NotFound';
import { Offline } from './pages/Offline';
import { RouteErrorBoundary } from './pages/RouteErrorBoundary';
import { Transparency } from './pages/Transparency';
import { Uses } from './pages/Uses';
import { AppBootstrap } from './tier/AppBootstrap';

const RoomGate = lazy(() => import('./routes/RoomGate'));
const LookInside = lazy(() => import('./pages/LookInside').then(m => ({ default: m.LookInside })));

export function App() {
  return (
    <AppBootstrap>
      <RouteErrorBoundary>
        <Suspense fallback={<PageLoading />}>
          <Routes>
            <Route element={<SiteLayout />}>
              <Route index element={<Landing />} />
              <Route path="how-it-works" element={<HowItWorks />} />
              <Route path="transparency" element={<Transparency />} />
              <Route path="uses" element={<Uses />} />
            </Route>
            <Route element={<RoomLayout />}>
              {/* The walkthrough: the room's own pieces, with made-up people and no call. */}
              <Route path="look-inside" element={<LookInside />} />
              <Route path=":roomId" element={<RoomGate />} />
            </Route>
            {/* A doorway page, which draws its own wordmark, so outside the site layout. */}
            <Route path="offline" element={<Offline />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
        <PageCurtain />
      </RouteErrorBoundary>
    </AppBootstrap>
  );
}
