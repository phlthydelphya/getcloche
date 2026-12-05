import { Avatar } from './Avatar';
import { RestingChip, type RestingState } from './RestingChip';
import { useId, useRef, useState } from 'react';
import { DockIcon } from './CallDock';
import { RoomMenu, type RoomMenuAction } from './RoomMenu';

export type WhosHerePerson = {
  id: string;
  /** Absent while we have no name for someone. The caller supplies the words to show. */
  name?: string;
  isYou: boolean;
  camera: RestingState;
  mic: RestingState;
  /** Slice 3: their hand is up. */
  hand?: boolean;
  /** Slice 4: shown as a small label; a guest has none. */
  role?: 'host' | 'cohost' | 'guest';
  /** Room redesign R6: their video is hidden on this device; the row offers Show. */
  hidden?: boolean;
};

export type WhosHereProps = {
  people: WhosHerePerson[];
  /** What to call someone we have no name for. Never invented here. */
  unnamedLabel: string;
  onBringSomeoneIn?: () => void;
  /** Only actions the caller can actually perform. No host permissions are inferred here. */
  actionsForPerson?: (person: WhosHerePerson) => RoomMenuAction[];
  /** Slice 4: room-wide controls (Mute all, Lock, End for all), only those the caller may use. */
  roomActions?: RoomMenuAction[];
  /** Shows a hidden person's video again, on this device. */
  onShow?: (id: string) => void;
};

function PersonActions({ name, actions }: { name: string; actions: RoomMenuAction[] }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  if (!actions.length) return null;
  return (
    <div className="cloche-person-actions">
      <button ref={trigger} type="button" className="cloche-person-menu-button" aria-label={`Options for ${name}`} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)}>
        <DockIcon name="more" />
      </button>
      {open ? <RoomMenu id={id} label={`Options for ${name}`} actions={actions} trigger={trigger} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

function MediaMark({ kind, state }: { kind: 'mic' | 'camera'; state: RestingState }) {
  if (state === 'unknown') return null;
  const label = `${kind === 'mic' ? 'Mic' : 'Camera'} ${state === 'on' ? 'on' : 'resting'}`;
  return <span className="cloche-media-mark" data-resting={state === 'resting'} role="img" aria-label={label} title={label}><DockIcon name={state === 'on' ? kind : `${kind}-slashed`} /></span>;
}

/** Who is in the room, and nothing else. No admit, no deny, no waiting list: that is
    admission, and it is not this panel. */
const ROLE_LABEL = { host: 'Host', cohost: 'Co-host' } as const;

export function WhosHere({ people, unnamedLabel, onBringSomeoneIn, actionsForPerson, roomActions, onShow }: WhosHereProps) {
  return (
    <div className="latch-whos-here">
      {roomActions?.length ? (
        <div className="cloche-room-actions" role="group" aria-label="Room controls">
          {roomActions.map(action => (
            <button key={action.id} type="button" className="cloche-room-action" data-danger={action.danger || undefined} onClick={action.onSelect}>
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
      <ul className="latch-rows">
        {people.map(person => (
          <li className="latch-row" key={person.id}>
            <Avatar name={person.name ?? unnamedLabel} isYou={person.isYou} />
            <span className="latch-row-text">
              {/* The same wording as the tile nameplate, without the tile's stage chip. */}
              <span className="latch-row-name">{person.isYou ? `You · ${person.name ?? unnamedLabel}` : (person.name ?? unnamedLabel)}</span>
              {person.role === 'host' || person.role === 'cohost' ? (
                <span className="cloche-role-label">{ROLE_LABEL[person.role]}</span>
              ) : null}
              <RestingChip camera={person.camera} mic={person.mic} />
            </span>
            <span className="cloche-person-media">
              {person.hand ? (
                <span className="cloche-media-mark cloche-hand-mark" role="img" aria-label="Hand raised" title="Hand raised"><DockIcon name="hand" /></span>
              ) : null}
              <MediaMark kind="mic" state={person.mic} />
              <MediaMark kind="camera" state={person.camera} />
            </span>
            {person.hidden && onShow ? (
              <button type="button" className="cloche-person-show" aria-label={`Show ${person.name ?? unnamedLabel}`} onClick={() => onShow(person.id)}>
                Show
              </button>
            ) : null}
            {actionsForPerson ? <PersonActions name={person.name ?? unnamedLabel} actions={actionsForPerson(person)} /> : null}
          </li>
        ))}
      </ul>
      {onBringSomeoneIn ? (
        <button type="button" className="latch-bring-button" onClick={onBringSomeoneIn}>
          Bring someone in
        </button>
      ) : null}
    </div>
  );
}
