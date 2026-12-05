import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RoomMenu } from './RoomMenu';
import { WhosHere } from './WhosHere';

it('focuses the first action, wraps arrows, and returns focus on Escape without closing the parent panel', () => {
  const selected = vi.fn();
  const parentEscape = vi.fn();
  function Harness() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return <div onKeyDown={parentEscape}>
      <button ref={trigger} onClick={() => setOpen(!open)}>Options</button>
      {open ? <RoomMenu id="test-menu" label="Options" trigger={trigger} onClose={() => setOpen(false)} actions={[
        { id: 'pin', label: 'Pin', onSelect: selected }, { id: 'chat', label: 'Chat', onSelect: selected },
      ]} /> : null}
    </div>;
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Pin' }));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Chat' }));
  parentEscape.mockClear();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Options' }));
  expect(parentEscape).not.toHaveBeenCalled();
  expect(selected).not.toHaveBeenCalled();
});

it('shows only supplied person actions, executes the selected callback, and dismisses on outside pointer', () => {
  const selected = vi.fn();
  const person = { id: 'a', name: 'Rowan', isYou: false, camera: 'resting' as const, mic: 'on' as const };
  const { rerender } = render(<WhosHere people={[person]} unnamedLabel="Guest" />);
  expect(screen.queryByRole('button', { name: 'Options for Rowan' })).toBeNull();
  rerender(<WhosHere people={[person]} unnamedLabel="Guest" actionsForPerson={() => [{ id: 'pin', label: 'Pin', onSelect: selected }]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Options for Rowan' }));
  expect(screen.queryByRole('menuitem', { name: 'Send to the lobby' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }));
  expect(selected).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Options for Rowan' }));
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('menu')).toBeNull();
});
