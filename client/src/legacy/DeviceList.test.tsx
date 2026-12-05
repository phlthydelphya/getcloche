import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DeviceList } from './DeviceList';

const cams = [
  { deviceId: 'a', label: 'Front camera' },
  { deviceId: 'b', label: 'USB camera' },
  { deviceId: 'c', label: '' },
] as MediaDeviceInfo[];

function list(onPick = vi.fn(), disabled = false) {
  render(<DeviceList name="cam" label="Camera" devices={cams} selected="a" fallback="Default camera" disabled={disabled} onPick={onPick} />);
  return { field: screen.getByRole('combobox', { name: 'Camera' }), onPick };
}

it('shows the device in use and keeps the list closed until asked', () => {
  const { field } = list();
  expect(field.textContent).toContain('Front camera');
  expect(field.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('option')).toBeNull();
});

it('arrow keys move through the list and Enter picks, with focus kept on the field', () => {
  const { field, onPick } = list();
  field.focus();
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  expect(field.getAttribute('aria-expanded')).toBe('true');
  expect(field.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: /front camera/i }).id);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  expect(field.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: 'Camera 3' }).id);
  fireEvent.keyDown(field, { key: 'Home' });
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledWith('b');
  expect(field.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(field);
});

it('picking the device already in use does nothing; Escape closes only the list', () => {
  const outer = vi.fn();
  const onPick = vi.fn();
  render(
    <div onKeyDown={outer}>
      <DeviceList name="cam" label="Camera" devices={cams} selected="a" fallback="Default camera" disabled={false} onPick={onPick} />
    </div>,
  );
  const field = screen.getByRole('combobox', { name: 'Camera' });
  fireEvent.click(field);
  fireEvent.click(screen.getByRole('option', { name: /front camera/i }));
  expect(onPick).not.toHaveBeenCalled();
  fireEvent.click(field);
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(field.getAttribute('aria-expanded')).toBe('false');
  expect(outer).not.toHaveBeenCalled();
});

it('a press outside closes the list', () => {
  const { field } = list();
  fireEvent.click(field);
  fireEvent.pointerDown(document.body);
  expect(field.getAttribute('aria-expanded')).toBe('false');
});

it('a disabled field never opens', () => {
  const { field } = list(vi.fn(), true);
  expect((field as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  expect(screen.queryByRole('option')).toBeNull();
});
