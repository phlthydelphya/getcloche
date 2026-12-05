import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { WaitingRoom } from './WaitingRoom';

const ada = { key: '01', name: 'Ada', busy: false };

it('renders nothing while no one is waiting', () => {
  const { container } = render(<WaitingRoom people={[]} onAnswer={() => {}} />);
  expect(container.childElementCount).toBe(0);
});

it('lists who is waiting under its own heading', () => {
  render(<WaitingRoom people={[ada, { key: '02', name: 'Grace', busy: false }]} onAnswer={() => {}} />);
  expect(screen.getByRole('heading', { name: 'Waiting to come in' })).toBeTruthy();
  expect(screen.getByText('Ada')).toBeTruthy();
  expect(screen.getByText('Grace')).toBeTruthy();
});

it('answers each knock by its key, naming the person in each button', () => {
  const onAnswer = vi.fn();
  render(<WaitingRoom people={[ada]} onAnswer={onAnswer} />);
  fireEvent.click(screen.getByRole('button', { name: 'Let in Ada' }));
  fireEvent.click(screen.getByRole('button', { name: 'Not now, Ada' }));
  fireEvent.click(screen.getByRole('button', { name: 'Not today, Ada' }));
  expect(onAnswer.mock.calls).toEqual([
    ['01', 'letIn'],
    ['01', 'notNow'],
    ['01', 'deny'],
  ]);
});

it('holds the buttons while an answer is on its way, and shows the retry line', () => {
  render(<WaitingRoom people={[{ ...ada, busy: true, retry: 'Try Let in again.' }]} onAnswer={() => {}} />);
  for (const name of ['Let in Ada', 'Not now, Ada', 'Not today, Ada']) {
    expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
  }
  expect(screen.getByText('Try Let in again.')).toBeTruthy();
});

it('marks a person a moderator sent here from the room, and only them', () => {
  render(<WaitingRoom people={[{ ...ada, returning: true }, { key: '02', name: 'Grace', busy: false }]} onAnswer={() => {}} />);
  const rows = screen.getAllByRole('listitem');
  expect(rows[0].textContent).toContain('Back from the room');
  expect(rows[1].textContent).not.toContain('Back from the room');
});

it('Slice 5: Admit all is offered only with a handler, and goes grey once every row is busy', () => {
  const onAdmitAll = vi.fn();
  const { rerender } = render(<WaitingRoom people={[ada]} onAnswer={() => {}} />);
  expect(screen.queryByRole('button', { name: 'Admit all' })).toBeNull();
  rerender(<WaitingRoom people={[ada]} onAnswer={() => {}} onAdmitAll={onAdmitAll} />);
  fireEvent.click(screen.getByRole('button', { name: 'Admit all' }));
  expect(onAdmitAll).toHaveBeenCalledTimes(1);
  rerender(<WaitingRoom people={[{ ...ada, busy: true }]} onAnswer={() => {}} onAdmitAll={onAdmitAll} />);
  expect((screen.getByRole('button', { name: 'Admit all' }) as HTMLButtonElement).disabled).toBe(true);
});

it('Slice 5: without canDelay there is no Not now', () => {
  render(<WaitingRoom people={[ada]} onAnswer={() => {}} canDelay={false} />);
  expect(screen.getByRole('button', { name: 'Let in Ada' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Not today, Ada' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Not now, Ada' })).toBeNull();
});
