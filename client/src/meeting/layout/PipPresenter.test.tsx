import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { PipPresenter } from './PipPresenter';
import { useLayoutStore } from './layoutStore';
import type { LayoutParticipantTile } from './types';

const tile: LayoutParticipantTile = {
  id: 'presenter',
  name: 'Presenter',
  stream: null,
  isLocal: false,
  isScreen: false,
  videoEnabled: false,
  audioEnabled: true,
  speaking: false,
};

beforeEach(() => {
  useLayoutStore.getState().reset();
});

it('minimizes, restores, and cycles the presenter position', () => {
  render(<PipPresenter presenterTile={tile} />);

  fireEvent.click(screen.getByRole('button', { name: 'Minimize PiP' }));
  expect(screen.getByRole('button', { name: 'Show Picture-in-Picture presenter' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Show Picture-in-Picture presenter' }));
  fireEvent.click(screen.getByRole('button', { name: 'Move PiP corner' }));
  expect(useLayoutStore.getState().pipPosition).toBe('bottom-left');
});
