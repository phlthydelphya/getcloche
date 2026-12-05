import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { PwaUpdates } from './PwaUpdates';
import { watchPwaUpdates } from './updateLifecycle';

vi.mock('./updateLifecycle', () => ({ watchPwaUpdates: vi.fn() }));

const lifecycle = { check: vi.fn(), apply: vi.fn(), stop: vi.fn() };
let offer: (worker: ServiceWorker | null) => void;

beforeAll(() => {
  Object.defineProperty(navigator, 'serviceWorker', { value: new EventTarget(), configurable: true });
});

afterAll(() => {
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

beforeEach(() => {
  vi.mocked(watchPwaUpdates).mockImplementation((_container, callbacks) => {
    offer = callbacks.onUpdate;
    return lifecycle;
  });
  lifecycle.apply.mockClear();
});

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <PwaUpdates />
    </MemoryRouter>,
  );
}

const worker = (name: string) => ({ name }) as unknown as ServiceWorker;

it('shows Reload and Later on a public page when an update is waiting', () => {
  renderAt('/how-it-works');
  expect(screen.queryByRole('status')).toBeNull();

  act(() => offer(worker('next')));
  expect(screen.getByText('An update is ready.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(lifecycle.apply).toHaveBeenCalledOnce();
});

it('hides after Later until a newer build is waiting', () => {
  renderAt('/');
  act(() => offer(worker('next')));
  fireEvent.click(screen.getByRole('button', { name: 'Later' }));
  expect(screen.queryByRole('status')).toBeNull();

  act(() => offer(worker('after-next')));
  expect(screen.getByRole('status')).toBeTruthy();
});

it('never shows in a room', () => {
  renderAt('/quiet-room');
  act(() => offer(worker('next')));
  expect(screen.queryByRole('status')).toBeNull();
});
