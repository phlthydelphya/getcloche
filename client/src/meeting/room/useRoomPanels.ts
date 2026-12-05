import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMediaQuery } from './useMediaQuery';

export type RoomPanelId = string;

type PanelsState = { order: RoomPanelId[]; open: RoomPanelId[]; collapsed: RoomPanelId[] };

export type RoomPanels = {
  /** Open panels, in the order they opened. What the stack renders. */
  visible: RoomPanelId[];
  /** The panel a phone sheet shows, one at a time. */
  activeId: RoomPanelId | null;
  isOpen: (id: RoomPanelId) => boolean;
  isCollapsed: (id: RoomPanelId) => boolean;
  toggle: (id: RoomPanelId) => void;
  open: (id: RoomPanelId) => void;
  close: (id: RoomPanelId) => void;
  toggleCollapsed: (id: RoomPanelId) => void;
};

const EMPTY: PanelsState = { order: [], open: [], collapsed: [] };

/** From 1100px up the panels stack, so opening one leaves the other alone. Below that they
    overlay the stage and the room shows one at a time. */
const opening = (state: PanelsState, id: RoomPanelId, wide: boolean): PanelsState => {
  const order = state.order.includes(id) ? state.order : [...state.order, id];
  const open = wide ? Array.from(new Set([...state.open, id])) : [id];
  return { ...state, order, open: order.filter(panel => open.includes(panel)) };
};

/** Which panels are open, which are collapsed, and the order they opened in. Plain React
    state: nothing is written anywhere, and no storage is read. */
export function useRoomPanels(): RoomPanels {
  const wide = useMediaQuery('(min-width: 1100px)');
  const [state, setState] = useState<PanelsState>(EMPTY);

  const open = useCallback((id: RoomPanelId) => setState(s => opening(s, id, wide)), [wide]);
  const close = useCallback(
    (id: RoomPanelId) => setState(s => (s.open.includes(id) ? { ...s, open: s.open.filter(panel => panel !== id) } : s)),
    [],
  );
  const toggle = useCallback((id: RoomPanelId) => setState(s => (s.open.includes(id) ? { ...s, open: s.open.filter(p => p !== id) } : opening(s, id, wide))), [wide]);
  const toggleCollapsed = useCallback(
    (id: RoomPanelId) =>
      setState(s => ({
        ...s,
        collapsed: s.collapsed.includes(id) ? s.collapsed.filter(panel => panel !== id) : [...s.collapsed, id],
      })),
    [],
  );

  useEffect(() => {
    if (state.open.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // The panel that holds the focus goes first, otherwise the last one opened.
      const focused = document.activeElement as HTMLElement | null;
      const holding = focused?.closest<HTMLElement>('[data-panel-id]')?.dataset.panelId;
      const id = holding && state.open.includes(holding) ? holding : state.open[state.open.length - 1];
      if (!id) return;
      event.preventDefault();
      setState(s => ({ ...s, open: s.open.filter(panel => panel !== id) }));
      document.querySelector<HTMLElement>(`[aria-controls="latch-flyout-${id}"]`)?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state.open]);

  return useMemo(
    () => ({
      visible: state.order.filter(id => state.open.includes(id)),
      activeId: state.open[state.open.length - 1] ?? null,
      isOpen: (id: RoomPanelId) => state.open.includes(id),
      isCollapsed: (id: RoomPanelId) => state.collapsed.includes(id),
      toggle,
      open,
      close,
      toggleCollapsed,
    }),
    [state, toggle, open, close, toggleCollapsed],
  );
}
