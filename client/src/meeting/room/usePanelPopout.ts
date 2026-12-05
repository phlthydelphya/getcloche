import { useRoomWindow } from './roomWindow';

/** Move one stable portal target between documents, keeping drafts and control state intact. */
export function usePanelPopout(title: string, onClose?: () => void) {
  const host = useRoomWindow({
    title,
    mountClass: 'cloche-flyout-mount',
    onEscape: onClose,
    returnFocus: mount => mount.querySelector<HTMLButtonElement>('[data-panel-popout]')?.focus(),
  });
  const toggle = () => {
    if (host.isOpen()) host.close();
    else host.openPopup('popup=yes,width=280,height=360');
  };
  return { mount: host.mount, anchor: host.anchor, detached: host.open, blocked: host.blocked, toggle, attach: host.attach };
}
