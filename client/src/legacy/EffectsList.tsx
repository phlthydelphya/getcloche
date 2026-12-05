import type { Effects, Follow } from './cameraEffects';

/** A row with a small squared switch (the design system's Toggle): a gold slab with a dot on it. */
export function Switch({ label, on, disabled, onToggle }: { label: string; on: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} className="latch-prejoin-option latch-prejoin-switch" disabled={disabled} onClick={onToggle}>
      <span>{label}</span>
      <span className="latch-prejoin-track" aria-hidden="true"><span /></span>
    </button>
  );
}

const SWITCHES: { key: Exclude<keyof Effects, 'follow'>; label: string }[] = [
  { key: 'mirror', label: 'Mirror my video' },
  { key: 'blur', label: 'Blur background' },
  { key: 'lowLight', label: 'Auto low light' },
  { key: 'grain', label: 'Reduce grain' },
  { key: 'light', label: 'Portrait light' },
];

const FOLLOW: { value: Follow; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'one', label: 'Me' },
  { value: 'group', label: 'Group' },
];

/**
 * The camera effects (owner, 2026-11-22): under the camera on Getting ready, and under the camera
 * list in the call's camera popover. Mirror flips the video everyone sees, not only the preview.
 */
export function EffectsList({ effects, disabled, onChange }: { effects: Effects; disabled?: boolean; onChange: (next: Effects) => void }) {
  return (
    <div className="latch-effects" role="group" aria-label="Camera effects">
      {SWITCHES.map(({ key, label }) => (
        <Switch key={key} label={label} on={effects[key]} disabled={disabled} onToggle={() => onChange({ ...effects, [key]: !effects[key] })} />
      ))}
      <div className="latch-prejoin-option latch-effects-follow">
        <span id="latch-effects-follow-label">Follow</span>
        <span className="latch-effects-choices" role="radiogroup" aria-labelledby="latch-effects-follow-label">
          {FOLLOW.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={effects.follow === value}
              disabled={disabled}
              onClick={() => onChange({ ...effects, follow: value })}
            >
              {label}
            </button>
          ))}
        </span>
      </div>
    </div>
  );
}
