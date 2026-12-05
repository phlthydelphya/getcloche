type UpdateCallbacks = {
  onUpdate: (worker: ServiceWorker | null) => void;
  canReload: () => boolean;
  reload: () => void;
};

/** Track the waiting worker and reload only after an explicit request from this tab. */
export function watchPwaUpdates(container: ServiceWorkerContainer, { onUpdate, canReload, reload }: UpdateCallbacks) {
  let registration: ServiceWorkerRegistration | undefined;
  let installing: ServiceWorker | null = null;
  let controller = container.controller;
  let requested: ServiceWorker | null = null;
  let stale = false;
  let stopped = false;

  function publish() {
    if (!controller) return;
    onUpdate(registration?.waiting ?? (stale ? controller : null));
  }

  function watchInstallation() {
    installing?.removeEventListener('statechange', publish);
    installing = registration?.installing ?? null;
    installing?.addEventListener('statechange', publish);
    publish();
  }

  function controllerChanged() {
    const previous = controller;
    controller = container.controller;
    if (!controller) return;
    if (previous && previous !== controller) stale = true;
    if (requested === controller) {
      requested = null;
      if (canReload()) {
        reload();
        return;
      }
    }
    publish();
  }

  container.addEventListener('controllerchange', controllerChanged);
  void container.register('/sw.js', { updateViaCache: 'none' }).then(result => {
    // Some automation and privacy setups resolve register() with nothing.
    if (stopped || !result) return;
    registration = result;
    registration.addEventListener('updatefound', watchInstallation);
    watchInstallation();
  }, () => {});

  return {
    check() {
      if (registration && !registration.installing) void registration.update().catch(() => {});
    },
    apply() {
      if (!canReload()) return;
      const waiting = registration?.waiting;
      if (!waiting) {
        if (stale) reload();
        return;
      }
      if (waiting === requested) return;
      requested = waiting;
      try {
        waiting.postMessage({ type: 'SKIP_WAITING' });
      } catch {
        requested = null;
      }
    },
    stop() {
      stopped = true;
      container.removeEventListener('controllerchange', controllerChanged);
      registration?.removeEventListener('updatefound', watchInstallation);
      installing?.removeEventListener('statechange', publish);
    },
  };
}
