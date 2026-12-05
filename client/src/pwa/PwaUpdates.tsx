import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { UpdatePrompt } from '../meeting/layout/UpdatePrompt';
import { isPublicPage } from '../routes/registry';
import { watchPwaUpdates } from './updateLifecycle';
import './pwa-updates.css';

const CHECK_INTERVAL = 5 * 60 * 1000;

export function PwaUpdates() {
  const { pathname } = useLocation();
  const [available, setAvailable] = useState<ServiceWorker | null>(null);
  const [dismissed, setDismissed] = useState<ServiceWorker | null>(null);
  const lifecycle = useRef<ReturnType<typeof watchPwaUpdates> | null>(null);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const updates = watchPwaUpdates(navigator.serviceWorker, {
      onUpdate: setAvailable,
      // Check the browser's current URL at activation too. The user may have opened a room
      // while the service worker was taking control, or updated from another tab.
      canReload: () => isPublicPage(window.location.pathname),
      reload: () => window.location.reload(),
    });
    lifecycle.current = updates;
    const check = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) updates.check();
    };
    const timer = window.setInterval(check, CHECK_INTERVAL);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', check);
      updates.stop();
      lifecycle.current = null;
    };
  }, []);

  if (!available || available === dismissed || !isPublicPage(pathname)) return null;
  return (
    <aside className="cloche-pwa-update" aria-label="Cloche update">
      <UpdatePrompt
        visible
        inCall={false}
        onReload={() => lifecycle.current?.apply()}
        onLater={() => setDismissed(available)}
      />
    </aside>
  );
}
