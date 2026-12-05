import type { CSSProperties, MouseEvent } from 'react';
import { useLayoutStore } from './layoutStore';
import type { LayoutParticipantTile, PipPosition } from './types';
import { VideoTile } from './VideoTile';

export interface PipPresenterProps {
  presenterTile: LayoutParticipantTile;
}

const NEXT_POSITION: Record<PipPosition, PipPosition> = {
  'bottom-right': 'bottom-left',
  'bottom-left': 'top-left',
  'top-left': 'top-right',
  'top-right': 'bottom-right',
};

const POSITION_STYLES: Record<PipPosition, CSSProperties> = {
  'bottom-right': { bottom: 'var(--cl-space-6)', right: 'var(--cl-space-6)' },
  'bottom-left': { bottom: 'var(--cl-space-6)', left: 'var(--cl-space-6)' },
  'top-right': { top: 'var(--cl-space-6)', right: 'var(--cl-space-6)' },
  'top-left': { top: 'var(--cl-space-6)', left: 'var(--cl-space-6)' },
};

export function PipPresenter({ presenterTile }: PipPresenterProps) {
  const isPipEnabled = useLayoutStore((state) => state.isPipEnabled);
  const pipPosition = useLayoutStore((state) => state.pipPosition);
  const togglePip = useLayoutStore((state) => state.togglePip);
  const setPipPosition = useLayoutStore((state) => state.setPipPosition);

  if (!isPipEnabled) {
    return (
      <button
        type="button"
        onClick={togglePip}
        aria-label="Show Picture-in-Picture presenter"
        style={{
          position: 'absolute',
          bottom: 'var(--cl-space-6)',
          right: 'var(--cl-space-6)',
          zIndex: 30,
          minHeight: 'var(--cl-touch)',
          background: 'var(--cl-surface)',
          color: 'var(--cl-text)',
          border: '1px solid var(--cl-edge)',
          borderRadius: 'var(--cl-radius-field)',
          padding: 'var(--cl-space-2) var(--cl-space-3)',
          fontSize: '14px',
          fontWeight: 'var(--cl-weight-semibold)',
          cursor: 'pointer',
          boxShadow: 'none',
        }}
      >
        Show presenter
      </button>
    );
  }

  const handleCyclePosition = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setPipPosition(NEXT_POSITION[pipPosition]);
  };

  return (
    <div
      role="region"
      aria-label="Picture-in-picture presenter"
      style={{
        position: 'absolute',
        ...POSITION_STYLES[pipPosition],
        width: 'min(240px, 40vw)',
        height: 'min(140px, 30vh)',
        zIndex: 30,
        borderRadius: 'var(--cl-radius-panel)',
        overflow: 'hidden',
        boxShadow: 'none',
        border: '1px solid var(--cl-edge)',
        background: 'var(--cl-surface)',
        transition: 'inset var(--cl-dur-draw-short) var(--cl-ease-state)',
      }}
    >
      <VideoTile {...presenterTile} isScreen={false} />

      <div
        style={{
          position: 'absolute',
          top: 'var(--cl-space-1)',
          right: 'var(--cl-space-1)',
          display: 'flex',
          gap: 'var(--cl-space-1)',
          zIndex: 35,
        }}
      >
        <button
          type="button"
          onClick={handleCyclePosition}
          title="Move PiP corner"
          aria-label="Move PiP corner"
          style={pipButtonStyle}
        >
          Move
        </button>
        <button
          type="button"
          onClick={togglePip}
          title="Minimize PiP"
          aria-label="Minimize PiP"
          style={pipButtonStyle}
        >
          Hide
        </button>
      </div>
    </div>
  );
}

const pipButtonStyle = {
  minHeight: 'var(--cl-touch)',
  background: 'var(--cl-ground)',
  color: 'var(--cl-text)',
  border: '1px solid var(--cl-edge)',
  borderRadius: 'var(--cl-radius-field)',
  padding: 'var(--cl-space-1) var(--cl-space-2)',
  fontSize: '12px',
  fontWeight: 'var(--cl-weight-semibold)',
  cursor: 'pointer',
} as const;
