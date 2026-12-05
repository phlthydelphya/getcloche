import { useId } from 'react';
import { Avatar } from './Avatar';

export type WaitingAnswer = 'letIn' | 'notNow' | 'deny';

/** `returning`: a moderator sent this person here from the room (send to waiting room). */
export type WaitingPerson = { key: string; name: string; busy: boolean; retry?: string; returning?: boolean };

export type WaitingRoomProps = {
  people: WaitingPerson[];
  onAnswer: (key: string, answer: WaitingAnswer) => void;
  /** Slice 5: lets in everyone listed; absent when the caller can't. */
  onAdmitAll?: () => void;
  /** Slice 5: Not now is the host's alone; a co-host's list hides it. */
  canDelay?: boolean;
};

/** The host's waiting room, above "Who's here" (owner ruling, 2026-09-25). It answers a knock
    through the same handlers as the knock prompt, so it decides nothing itself. */
export function WaitingRoom({ people, onAnswer, onAdmitAll, canDelay = true }: WaitingRoomProps) {
  const heading = useId();
  if (people.length === 0) return null;
  return (
    <section className="latch-waiting" aria-labelledby={heading}>
      <h3 className="latch-section-title" id={heading}>
        Waiting to come in
      </h3>
      {onAdmitAll ? (
        <button type="button" className="latch-waiting-button latch-waiting-button--primary latch-waiting-all"
          disabled={people.every(person => person.busy)} onClick={onAdmitAll}>
          Admit all
        </button>
      ) : null}
      <ul className="latch-rows">
        {people.map(person => (
          <li className="latch-row latch-row--waiting" key={person.key}>
            <Avatar name={person.name} isYou={false} />
            <span className="latch-row-text">
              <span className="latch-row-name">{person.name}</span>
              <span className="latch-waiting-actions">
                {/* Let in is the one filled button on the knock (room-lines.css). */}
                <button
                  type="button"
                  className="latch-waiting-letin"
                  aria-label={`Let in ${person.name}`}
                  disabled={person.busy}
                  onClick={() => onAnswer(person.key, 'letIn')}
                >
                  Let in
                </button>
                {canDelay ? (
                  <button
                    type="button"
                    className="latch-waiting-button"
                    aria-label={`Not now, ${person.name}`}
                    disabled={person.busy}
                    onClick={() => onAnswer(person.key, 'notNow')}
                  >
                    Not now
                  </button>
                ) : null}
                <button
                  type="button"
                  className="latch-waiting-button"
                  aria-label={`Not today, ${person.name}`}
                  disabled={person.busy}
                  onClick={() => onAnswer(person.key, 'deny')}
                >
                  Not today
                </button>
              </span>
              {person.returning ? <span className="latch-waiting-note">Back from the room</span> : null}
              {person.retry ? <span className="latch-waiting-retry">{person.retry}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
