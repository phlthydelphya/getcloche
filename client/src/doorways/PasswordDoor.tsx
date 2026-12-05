import type { FormEvent } from 'react';
import { GATE_RETRY } from '../admission/guest';
import { DoorAccent, DoorDisc, DoorwayFrame } from './DoorwayFrame';

export type PasswordDoorProps = {
  /** prompt: no password yet (1b). error: the one given failed its check (1c). notice: a guest
      sent back to the door, with the reason the call gave. */
  phase: 'prompt' | 'error' | 'notice';
  notice?: { message?: string; label?: string } | null;
  value: string;
  onChange(value: string): void;
  onSubmit(event: FormEvent): void;
};

const HINT_ID = 'door-password-hint';

/** Doorways 1b and 1c: the room password (the secret that normally rides in the link). The
    field keeps its "Password" name and the button its "Come in", which the smoke drives; the
    retry sentence is the gate's own (GATE_RETRY), word for word. */
export function PasswordDoor({ phase, notice, value, onChange, onSubmit }: PasswordDoorProps) {
  const title =
    phase === 'notice' && notice?.message ? notice.message
      : phase === 'error' ? <>Not quite <DoorAccent>the word.</DoorAccent></>
      : <>This room has <DoorAccent>a password.</DoorAccent></>;
  const lede =
    phase === 'notice' && notice?.message ? (notice.label ?? null)
      : phase === 'error' ? 'The door stayed shut. Check it against the link you were sent, or ask the host to send it again.'
      : 'Paste it or type it in.';
  return (
    <DoorwayFrame
      kind="password"
      chip="At the door"
      title={title}
      lede={lede}
      art={<DoorDisc mark="key" tone="pistachio" label="A small key, cut for this room only" />}
      panel={
        <form className="door-form" onSubmit={onSubmit}>
          <div className="door-field">
            <span className="cl-field__label" aria-hidden="true">Password</span>
            <input
              className="cl-input door-input"
              aria-label="Password"
              aria-describedby={HINT_ID}
              aria-invalid={phase === 'error' || undefined}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="The password from your host"
              value={value}
              onChange={event => onChange(event.target.value)}
            />
            <span className="door-hint" id={HINT_ID}>It’s usually in the message with the link.</span>
          </div>
          {phase === 'error' ? <p className="door-error" role="alert">{GATE_RETRY}</p> : null}
          <div className="door-actions"><button type="submit" className="cl-btn cl-btn--primary door-cta">Come in</button></div>
        </form>
      }
      foot={
        <p className="door-small">
          Don’t have it? Ask the person who sent the link.
          <br />
          Not quite ready? <a href="/">Come back whenever you like.</a>
        </p>
      }
    />
  );
}
