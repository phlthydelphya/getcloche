import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { UpdatePrompt } from './UpdatePrompt';

it('stays hidden until an update is visible', () => {
  const { rerender } = render(
    <UpdatePrompt visible={false} inCall={false} onReload={vi.fn()} onLater={vi.fn()} />,
  );

  expect(screen.queryByRole('status')).toBeNull();

  rerender(<UpdatePrompt visible inCall={false} onReload={vi.fn()} onLater={vi.fn()} />);
  expect(screen.getByRole('status')).toBeTruthy();
});

it('calls Reload and Later when the call is not active', () => {
  const onReload = vi.fn();
  const onLater = vi.fn();
  render(<UpdatePrompt visible inCall={false} onReload={onReload} onLater={onLater} />);

  expect(screen.getByText('An update is ready.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  fireEvent.click(screen.getByRole('button', { name: 'Later' }));

  expect(onReload).toHaveBeenCalledOnce();
  expect(onLater).toHaveBeenCalledOnce();
});

it('defers the update and hides Reload while in a call', () => {
  const onReload = vi.fn();
  const onLater = vi.fn();
  render(<UpdatePrompt visible inCall onReload={onReload} onLater={onLater} />);

  expect(screen.getByText('An update is ready and will be applied after the call ends.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Later' }));
  expect(onReload).not.toHaveBeenCalled();
  expect(onLater).toHaveBeenCalledOnce();
});
