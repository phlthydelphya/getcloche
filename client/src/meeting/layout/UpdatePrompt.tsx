export interface UpdatePromptProps {
  visible: boolean;
  inCall: boolean;
  onReload: () => void;
  onLater: () => void;
}

export function UpdatePrompt({ visible, inCall, onReload, onLater }: UpdatePromptProps) {
  if (!visible) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 'var(--cl-space-3)',
        padding: 'var(--cl-space-3) var(--cl-space-4)',
        background: 'var(--cl-surface)',
        color: 'var(--cl-text)',
        border: '1px solid var(--cl-edge)',
        borderRadius: 'var(--cl-radius-panel)',
        boxShadow: 'none',
      }}
    >
      <span style={{ flex: 1, fontSize: '16px' }}>
        {inCall
          ? 'An update is ready and will be applied after the call ends.'
          : 'An update is ready.'}
      </span>
      {!inCall ? (
        <button type="button" onClick={onReload} style={buttonStyle}>
          Reload
        </button>
      ) : null}
      <button type="button" onClick={onLater} style={buttonStyle}>
        Later
      </button>
    </div>
  );
}

const buttonStyle = {
  minHeight: 'var(--cl-touch)',
  padding: 'var(--cl-space-2) var(--cl-space-3)',
  background: 'var(--cl-ground)',
  color: 'var(--cl-text)',
  border: '1px solid var(--cl-edge)',
  borderRadius: 'var(--cl-radius-field)',
  font: 'inherit',
  fontSize: '14px',
  fontWeight: 'var(--cl-weight-semibold)',
  cursor: 'pointer',
} as const;
