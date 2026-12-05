import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RouteErrorBoundary } from './RouteErrorBoundary';

function Boom(): never { throw new Error('chunk failed'); }

it('shows the doorway page with Try again and the way back to the start', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<RouteErrorBoundary><Boom /></RouteErrorBoundary>);
  expect(screen.getByRole('heading', { name: /didn’t load/i })).toBeTruthy();
  expect(screen.getByRole('button', { name: /try again/i }).classList.contains('cl-btn--primary')).toBe(true);
  expect((screen.getByRole('link', { name: /back to the start/i }) as HTMLAnchorElement).getAttribute('href')).toBe('/');
});
