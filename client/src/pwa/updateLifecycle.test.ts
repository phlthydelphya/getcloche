import { beforeEach, expect, it, vi, type Mock } from 'vitest';
import { watchPwaUpdates } from './updateLifecycle';

class FakeWorker extends EventTarget {
  state = 'installing';
  postMessage = vi.fn();

  setState(state: string) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active: FakeWorker | null = null;
  update = vi.fn(() => Promise.resolve());
}

class FakeContainer extends EventTarget {
  controller: FakeWorker | null = null;
  registration = new FakeRegistration();
  register = vi.fn(() => Promise.resolve(this.registration));
}

let container: FakeContainer;
let onUpdate: Mock<(worker: ServiceWorker | null) => void>;
let reload: Mock<() => void>;
let publicPage: boolean;

beforeEach(() => {
  container = new FakeContainer();
  onUpdate = vi.fn<(worker: ServiceWorker | null) => void>();
  reload = vi.fn<() => void>();
  publicPage = true;
});

async function start() {
  const updates = watchPwaUpdates(container as unknown as ServiceWorkerContainer, {
    onUpdate,
    canReload: () => publicPage,
    reload,
  });
  await Promise.resolve();
  await Promise.resolve();
  return updates;
}

/** A new build's worker finishes installing and waits behind the current one. */
function install(worker = new FakeWorker()) {
  const reg = container.registration;
  reg.installing = worker;
  reg.dispatchEvent(new Event('updatefound'));
  reg.installing = null;
  reg.waiting = worker;
  worker.setState('installed');
  return worker;
}

/** The waiting worker activates and takes control of this tab (clientsClaim). */
function activate(worker: FakeWorker) {
  const reg = container.registration;
  reg.waiting = null;
  reg.active = worker;
  container.controller = worker;
  container.dispatchEvent(new Event('controllerchange'));
  worker.setState('activated');
}

it('registers sw.js without the HTTP cache', async () => {
  await start();
  expect(container.register).toHaveBeenCalledWith('/sw.js', { updateViaCache: 'none' });
});

it('does not offer an update on the first install', async () => {
  await start();
  const worker = install();
  activate(worker);
  expect(onUpdate).not.toHaveBeenCalledWith(expect.anything());
  expect(reload).not.toHaveBeenCalled();
});

it('offers a worker that was already waiting at startup', async () => {
  container.controller = new FakeWorker();
  const waiting = new FakeWorker();
  container.registration.waiting = waiting;
  await start();
  expect(onUpdate).toHaveBeenLastCalledWith(waiting);
});

it('offers a new worker once it has installed', async () => {
  container.controller = new FakeWorker();
  await start();
  const worker = install();
  expect(onUpdate).toHaveBeenLastCalledWith(worker);
});

it('activates and reloads only after Reload on a public page', async () => {
  container.controller = new FakeWorker();
  const updates = await start();
  const worker = install();
  expect(worker.postMessage).not.toHaveBeenCalled();

  updates.apply();
  updates.apply();
  expect(worker.postMessage).toHaveBeenCalledOnce();
  expect(worker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  expect(reload).not.toHaveBeenCalled();

  activate(worker);
  expect(reload).toHaveBeenCalledOnce();
});

it('never activates from a room', async () => {
  container.controller = new FakeWorker();
  const updates = await start();
  const worker = install();
  publicPage = false;
  updates.apply();
  expect(worker.postMessage).not.toHaveBeenCalled();
});

it('does not reload a tab that entered a room before the worker took over', async () => {
  container.controller = new FakeWorker();
  const updates = await start();
  const worker = install();
  updates.apply();
  publicPage = false;
  activate(worker);
  expect(reload).not.toHaveBeenCalled();
  expect(onUpdate).toHaveBeenLastCalledWith(worker);
});

it('does not reload when another tab applied the update, but offers a reload', async () => {
  container.controller = new FakeWorker();
  const updates = await start();
  const worker = install();
  activate(worker);
  expect(reload).not.toHaveBeenCalled();
  expect(onUpdate).toHaveBeenLastCalledWith(worker);

  updates.apply();
  expect(reload).toHaveBeenCalledOnce();
});

it('clears the offer when the new worker fails to install', async () => {
  container.controller = new FakeWorker();
  await start();
  const worker = new FakeWorker();
  const reg = container.registration;
  reg.installing = worker;
  reg.dispatchEvent(new Event('updatefound'));
  reg.installing = null;
  worker.setState('redundant');
  expect(onUpdate).toHaveBeenLastCalledWith(null);
});

it('checks for updates only when no worker is installing', async () => {
  const updates = await start();
  updates.check();
  expect(container.registration.update).toHaveBeenCalledOnce();
  container.registration.installing = new FakeWorker();
  updates.check();
  expect(container.registration.update).toHaveBeenCalledOnce();
});

it('stops listening after stop', async () => {
  container.controller = new FakeWorker();
  const updates = await start();
  updates.stop();
  onUpdate.mockClear();
  install();
  activate(new FakeWorker());
  expect(onUpdate).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});
