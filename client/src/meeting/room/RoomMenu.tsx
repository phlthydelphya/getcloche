import { useEffect, useRef, type RefObject } from 'react';

export type RoomMenuAction = {
  id: string;
  label: string;
  onSelect: () => void;
  danger?: boolean;
  /** The item's accessible name when the visible word is shorter (a tile's "Pin" is "Pin Ada"). */
  ariaLabel?: string;
  /** A toggle (pin, spotlight): the item is a menuitemcheckbox and says whether it is on. */
  checked?: boolean;
};

/** UI-only menu: the caller supplies every available action and its authority. */
export function RoomMenu({ id, label, actions, trigger, onClose }: {
  id: string;
  label: string;
  actions: RoomMenuAction[];
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const menu = useRef<HTMLUListElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    menu.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target?.nodeType && !menu.current?.contains(target) && !trigger.current?.contains(target)) close.current();
    };
    const owner = menu.current?.ownerDocument ?? document;
    owner.addEventListener('pointerdown', outside);
    return () => owner.removeEventListener('pointerdown', outside);
  }, [trigger]);
  return (
    <ul id={id} ref={menu} className="latch-dock-popout" role="menu" aria-label={label}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) onClose();
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
          trigger.current?.focus();
          return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
        const index = buttons.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      }}>
      {actions.map(action => (
        <li role="none" key={action.id}>
          <button type="button" role={action.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={action.checked} aria-label={action.ariaLabel} tabIndex={-1} className="latch-dock-popout-item" data-danger={action.danger || undefined}
            onClick={() => { onClose(); trigger.current?.focus(); action.onSelect(); }}>
            {action.label}
          </button>
        </li>
      ))}
    </ul>
  );
}
