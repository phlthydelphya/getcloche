import { useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactElement, type ReactNode, type RefObject } from 'react';
import cameraOffMark from '@latch/cloche-ds/marks/camera-off.svg?raw';
import cameraOnMark from '@latch/cloche-ds/marks/camera-on.svg?raw';
import chatMark from '@latch/cloche-ds/marks/chat.svg?raw';
import handMark from '@latch/cloche-ds/marks/hand.svg?raw';
import leaveMark from '@latch/cloche-ds/marks/leave.svg?raw';
import letInMark from '@latch/cloche-ds/marks/let-in.svg?raw';
import moreMark from '@latch/cloche-ds/marks/more.svg?raw';
import muteMark from '@latch/cloche-ds/marks/mute.svg?raw';
import peopleMark from '@latch/cloche-ds/marks/people.svg?raw';
import reactMark from '@latch/cloche-ds/marks/react.svg?raw';
import shareMark from '@latch/cloche-ds/marks/share.svg?raw';
import speakingMark from '@latch/cloche-ds/marks/speaking.svg?raw';
import { inlineSvg } from '../../ds/Mark';
import { RoomMenu, type RoomMenuAction } from './RoomMenu';

type IconName = 'mic' | 'mic-slashed' | 'camera' | 'camera-slashed' | 'people' | 'chat' | 'step-out' | 'more' | 'hand' | 'share' | 'react' | 'back';

/** The dock's icons are the design system's marks (cloche-ds/marks/, the CallButton guideline):
    a ring and one accent stroke, the ring in currentColor and the accent in --cl-mark-accent,
    which each call button sets for its state (room-lines.css). A toggle swaps its mark: speaking
    and mute, camera-on and camera-off. 20px, hidden from readers: every icon sits beside a label. */
const MARK_FILES: Record<IconName, string> = {
  mic: speakingMark,
  'mic-slashed': muteMark,
  camera: cameraOnMark,
  'camera-slashed': cameraOffMark,
  people: peopleMark,
  chat: chatMark,
  'step-out': leaveMark,
  more: moreMark,
  hand: handMark,
  share: shareMark,
  react: reactMark,
  back: letInMark,
};

/** Only the drawing inside each file's <svg>, so the icon's own <svg> carries its size and classes. */
const MARKS = Object.fromEntries(
  Object.entries(MARK_FILES).map(([name, file]) => [name, inlineSvg(file.replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, '').replace(/<!--[\s\S]*?-->/g, ''))]),
) as Record<IconName, string>;

export function DockIcon({ name, className = '' }: { name: IconName; className?: string }) {
  return (
    <svg
      className={`latch-icon latch-icon-${name}${className ? ` ${className}` : ''}`}
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      dangerouslySetInnerHTML={{ __html: MARKS[name] }}
    />
  );
}

/** A round control in the dock: a call button, its colour saying the state (room-lines.css). */
export function Well({ children }: { children: ReactNode }) {
  return <span className="latch-dock-stamp">{children}</span>;
}

/** The small arrow beside Mic, Camera or Share screen (design/BRAND.md §15) and the devices it opens. */
type DeviceKey = 'mic' | 'camera' | 'share';
export type DockDevices = { label: string; open: boolean; onToggle: () => void; content: ReactNode };

/** The devices popover: setting rows, not a menu (design/components/MenuList: a chosen state
    belongs to a setting row), so it is a small non-modal dialog. Escape or a press outside closes
    it; focus starts on the device in use. The room header's wordmark asks with it too (RoomFrame). */
export function DevicePopover({ id, label, trigger, onClose, children, className = 'latch-dock-devices', listClassName = 'latch-prejoin-list' }: {
  id: string;
  label: string;
  trigger: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  listClassName?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const root = box.current;
    (root?.querySelector<HTMLElement>('input:checked:not(:disabled)') ?? root?.querySelector<HTMLElement>('input:not(:disabled), button'))?.focus();
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target?.nodeType && !box.current?.contains(target) && !trigger.current?.contains(target)) close.current();
    };
    const owner = root?.ownerDocument ?? document;
    owner.addEventListener('pointerdown', outside);
    return () => owner.removeEventListener('pointerdown', outside);
  }, [trigger]);
  return (
    <div id={id} ref={box} role="dialog" aria-label={label} className={`latch-dock-popout ${className}`}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onClose();
        const at = trigger.current;
        (at?.matches('a[href], button') ? at : at?.querySelector<HTMLElement>('button'))?.focus();
      }}>
      <div className={listClassName}>{children}</div>
    </div>
  );
}

/** An element's inline padding, left and right, in px. */
function paddingX(el: Element): number {
  const style = getComputedStyle(el);
  return (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
}

/** How wide the bar's controls run, end to end, with the bar's own padding. The bar never wraps,
    so on a narrow stage they run past both ends (it centres them); the buttons' boxes say how far.
    Step out sits in a display: contents box, so the walk goes one level in. */
function controlsWidth(bar: HTMLElement): number {
  let left = Infinity;
  let right = -Infinity;
  for (const el of bar.querySelectorAll<HTMLElement>(':scope > [data-dock], :scope > * > [data-dock]')) {
    const box = el.getBoundingClientRect();
    if (box.width === 0) continue;
    left = Math.min(left, box.left);
    right = Math.max(right, box.right);
  }
  return right < left ? 0 : right - left + paddingX(bar);
}

/** Whether the dock is too narrow for all its controls (owner, 2026-12-03: they move into More).
    It goes compact when the controls run past the dock, and back once the dock is as wide as the
    full bar was then, so a stage that just fits the shorter bar never flips to and fro. A control
    that appears meanwhile can make that too early; the full bar then runs past and goes compact
    again before it paints, with its new width. */
function useCompactDock(dock: RefObject<HTMLDivElement | null>, bar: RefObject<HTMLDivElement | null>) {
  const [compact, setCompact] = useState(false);
  const now = useRef(compact);
  now.current = compact;
  const full = useRef(0);
  const check = useRef(() => {});
  check.current = () => {
    const root = dock.current;
    if (!root || !bar.current) return;
    const room = root.clientWidth - paddingX(root);
    // No layout (jsdom, or a dock not on the page): nothing to measure.
    if (!(room > 0)) return;
    if (now.current) {
      if (room >= full.current) setCompact(false);
      return;
    }
    const need = controlsWidth(bar.current);
    if (need > room + 0.5) {
      full.current = need;
      setCompact(true);
    }
  };
  // Every render: a control that appears or grows can push the bar past the dock.
  useLayoutEffect(() => check.current());
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !dock.current || !bar.current) return undefined;
    const observer = new ResizeObserver(() => check.current());
    observer.observe(dock.current);
    observer.observe(bar.current);
    return () => observer.disconnect();
  }, [dock, bar]);
  return compact;
}

export type CallDockProps = {
  mic: boolean;
  camera: boolean;
  onToggleMic: () => void;
  onToggleCamera: () => void;
  micDisabled?: boolean;
  cameraDisabled?: boolean;
  peopleOpen: boolean;
  onTogglePeople: () => void;
  chatAvailable?: boolean;
  chatOpen?: boolean;
  chatUnread?: number;
  onToggleChat?: () => void;
  onStepOut: () => void;
  hand?: { raised: boolean; onToggle: () => void };
  /** Slice 3: a small row of reactions above its button. With no `reactions`, there is no button. */
  reactions?: { open: boolean; onToggle: () => void; options: readonly string[]; onPick: (emoji: string) => void };
  /** Slice 6: `disabled` greys the button out and `disabledNote` says why (its tip). */
  share?: { active: boolean; onToggle: () => void; disabled?: boolean; disabledNote?: string };
  stepOutProps?: Omit<ComponentPropsWithoutRef<'button'>, 'onClick' | 'children'>;
  /** The More popout. With no `more`, or no items, there is no More button. */
  more?: { open: boolean; onToggle: () => void; items: RoomMenuAction[] };
  /** The arrows beside Mic, Camera and Share screen. With none for a button, it stands alone. */
  devices?: Partial<Record<DeviceKey, DockDevices>>;
  /** A choice that Step out opens instead of leaving at once (the host with people in the room:
      end the meeting for all, or step out). `onStepOut` opens it; Escape or a press outside
      closes it. Everyone has the one Step out; the host's end lives in this choice. */
  stepOutChoice?: { open: boolean; onClose: () => void; label: string; content: ReactNode };
  icons?: boolean;
};

/** The call dock. It never decides anything: a click calls the callback and the prop decides
    what the button looks like. Resting means off, and off reads as resting. */
export function CallDock({
  mic,
  camera,
  onToggleMic,
  onToggleCamera,
  micDisabled,
  cameraDisabled,
  peopleOpen,
  onTogglePeople,
  chatAvailable = false,
  chatOpen = false,
  chatUnread = 0,
  onToggleChat,
  onStepOut,
  hand,
  reactions,
  share,
  stepOutProps,
  more,
  devices,
  stepOutChoice,
  icons = true,
}: CallDockProps) {
  const moreButton = useRef<HTMLButtonElement>(null);
  const stepOutBox = useRef<HTMLSpanElement>(null);
  const reactButton = useRef<HTMLButtonElement>(null);
  const arrows = { mic: useRef<HTMLButtonElement>(null), camera: useRef<HTMLButtonElement>(null), share: useRef<HTMLButtonElement>(null) };
  const dockBox = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  // Only with a More to hold them can the social controls leave the bar.
  const compact = useCompactDock(dockBox, bar) && more !== undefined;
  // Compact, Raise a hand, React and Share screen are More's first items, in the bar's order.
  const moved: RoomMenuAction[] = compact
    ? [
        ...(hand ? [{ id: 'dock-hand', label: 'Raise a hand', checked: hand.raised, onSelect: hand.onToggle }] : []),
        ...(reactions ? [{ id: 'dock-react', label: 'React', checked: reactions.open, onSelect: reactions.onToggle }] : []),
        ...(share && !share.disabled ? [{ id: 'dock-share', label: 'Share screen', checked: share.active, onSelect: share.onToggle }] : []),
      ]
    : [];
  const menuItems = [...moved, ...(more?.items ?? [])];
  const moreOpen = more?.open === true;
  const closeMore = more?.onToggle;
  // A More with nothing left in it (the bar widened, or a role changed) closes.
  useEffect(() => {
    if (moreOpen && menuItems.length === 0) closeMore?.();
  }, [moreOpen, menuItems.length, closeMore]);
  const unread = chatUnread > 0 ? chatUnread : 0;
  const toggle = (
    key: 'mic' | 'camera',
    label: string,
    on: boolean,
    disabled: boolean | undefined,
    onToggle: () => void,
  ) => {
    const button = (
      <button
        key={key}
        type="button"
        data-dock={key}
        className={`latch-dock-button latch-dock-button--${key}${on ? '' : ' latch-dock-button--resting'}`}
        aria-pressed={on}
        disabled={disabled}
        data-tip={label}
        aria-label={label}
        onClick={onToggle}
      >
        <Well>{icons ? <DockIcon name={on ? key : `${key}-slashed`} /> : null}</Well>
        <span className="latch-dock-label">{label}</span>
      </button>
    );
    return withPicker(key, button);
  };
  /** A button with its devices arrow and popover beside it, or the button alone. */
  function withPicker(key: DeviceKey, button: ReactElement) {
    const picker = devices?.[key];
    if (!picker) return button;
    const popover = `latch-dock-${key}-devices`;
    return (
      <div key={key} className={`latch-dock-device latch-dock-device--${key}`}>
        {button}
        <button
          type="button"
          ref={arrows[key]}
          data-dock={`${key}-devices`}
          className={`latch-dock-arrow${picker.open ? ' latch-dock-arrow--open' : ''}`}
          aria-expanded={picker.open}
          aria-controls={popover}
          aria-haspopup="dialog"
          aria-label={picker.label}
          data-tip={picker.label}
          onClick={picker.onToggle}
        >
          {/* The board's chevron (design/cloche-ds/assets/figma, icon/chevron-down), turned up
              because the dock opens upward. */}
          <svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M3.5 8.75 7 5.25l3.5 3.5" />
          </svg>
        </button>
        {picker.open ? (
          <DevicePopover id={popover} label={picker.label} trigger={arrows[key]} onClose={picker.onToggle}>
            {picker.content}
          </DevicePopover>
        ) : null}
      </div>
    );
  }

  // The reactions row opens over React, or over More when React has moved into it.
  const reactionRow = reactions?.open ? (
    <div id="latch-dock-reactions" role="group" aria-label="Reactions" className="latch-dock-popout latch-dock-reactions"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        reactions.onToggle();
        (compact ? moreButton : reactButton).current?.focus();
      }}>
      {reactions.options.map(emoji => (
        <button key={emoji} type="button" className="latch-dock-reaction" aria-label={`React ${emoji}`}
          onClick={() => reactions.onPick(emoji)}>
          {emoji}
        </button>
      ))}
    </div>
  ) : null;

  return (
    <div ref={dockBox} className="latch-dock" data-chat={chatAvailable ? 'true' : 'false'} data-icons={icons} data-compact={compact || undefined}>
      <div ref={bar} className="latch-dock-bar" role="group" aria-label="Call controls">
        {toggle('mic', 'Mic', mic, micDisabled, onToggleMic)}
        {toggle('camera', 'Camera', camera, cameraDisabled, onToggleCamera)}
        <span className="latch-dock-divider" aria-hidden="true" />
        <button
          type="button"
          data-dock="people"
          className={`latch-dock-button latch-dock-button--people${peopleOpen ? ' latch-dock-button--open' : ''}`}
          aria-expanded={peopleOpen}
          aria-controls="latch-flyout-people"
          data-tip="Who’s here"
          aria-label="Who’s here"
          onClick={onTogglePeople}
        >
          <Well>{icons ? <DockIcon name="people" /> : null}</Well>
          <span className="latch-dock-label">Who’s here</span>
        </button>
        {chatAvailable ? (
          <>
            <button
              type="button"
              data-dock="chat"
              className={`latch-dock-button latch-dock-button--chat${chatOpen ? ' latch-dock-button--open' : ''}`}
              aria-expanded={chatOpen}
              aria-controls="latch-flyout-chat"
              data-tip="Chat"
              aria-label={unread > 0 ? `Chat, ${unread} unread` : 'Chat'}
              onClick={onToggleChat}
            >
              <Well>{icons ? <DockIcon name="chat" /> : null}</Well>
              <span className="latch-dock-label">Chat</span>
              {unread > 0 ? (
                <span className="latch-dock-badge" aria-hidden="true">
                  {unread}
                </span>
              ) : null}
            </button>
          </>
        ) : null}
        {hand && !compact ? <button type="button" data-dock="hand" className={`latch-dock-button latch-dock-button--hand${hand.raised ? ' latch-dock-button--open' : ''}`} aria-pressed={hand.raised} data-tip="Raise a hand" aria-label="Raise a hand" onClick={hand.onToggle}>
          <Well>{icons ? <DockIcon name="hand" /> : null}</Well><span className="latch-dock-label">Raise a hand</span>
        </button> : null}
        {reactions && !compact ? (
          <div className="latch-dock-more latch-dock-react">
            <button
              type="button"
              data-dock="react"
              ref={reactButton}
              className={`latch-dock-button latch-dock-button--react${reactions.open ? ' latch-dock-button--open' : ''}`}
              aria-expanded={reactions.open}
              aria-controls="latch-dock-reactions"
              data-tip="React"
              aria-label="React"
              onClick={reactions.onToggle}
            >
              <Well>{icons ? <DockIcon name="react" /> : null}</Well>
              <span className="latch-dock-label">React</span>
            </button>
            {reactionRow}
          </div>
        ) : null}
        {share && !compact ? withPicker('share', <button type="button" data-dock="share" className={`latch-dock-button latch-dock-button--share${share.active ? ' latch-dock-button--open' : ''}`} aria-pressed={share.active} data-tip={share.disabled && share.disabledNote ? share.disabledNote : 'Share screen'} aria-label="Share screen" disabled={share.disabled} onClick={share.onToggle}>
          <Well>{icons ? <DockIcon name="share" /> : null}</Well><span className="latch-dock-label">Share screen</span>
        </button>) : null}
        {more && menuItems.length > 0 ? (
          <div className="latch-dock-more">
            <button
              type="button"
              data-dock="more"
              ref={moreButton}
              className={`latch-dock-button latch-dock-button--more${more.open ? ' latch-dock-button--open' : ''}`}
              aria-expanded={more.open}
              aria-controls="latch-dock-more"
              aria-haspopup="menu"
              data-tip="More"
              aria-label="More"
              onClick={more.onToggle}
            >
              <Well>{icons ? <DockIcon name="more" /> : null}</Well>
              <span className="latch-dock-label">More</span>
            </button>
            {more.open ? (
              <RoomMenu id="latch-dock-more" label="More" actions={menuItems} trigger={moreButton} onClose={more.onToggle} />
            ) : null}
            {compact ? reactionRow : null}
          </div>
        ) : null}
        <span className="latch-dock-divider" aria-hidden="true" />
        {/* Step out is the room's way through the door: the one leave-coloured pill, the leave mark
            and the words. Its words are its name, so it needs no tip; on a narrow stage the pill
            closes to a round one and the words stay for screen readers. */}
        <span ref={stepOutBox} className="latch-dock-step-out-box">
          <button
            type="button"
            data-dock="step-out"
            className="latch-dock-step-out latch-dock-button--step-out"
            onClick={onStepOut}
            aria-label="Step out"
            {...(stepOutChoice ? { 'aria-haspopup': 'dialog' as const, 'aria-expanded': stepOutChoice.open, 'aria-controls': 'latch-dock-step-out-choice' } : {})}
            {...stepOutProps}
          >
            <DockIcon name="step-out" className="latch-dock-step-out-icon" />
            <span className="latch-dock-step-out-label">Step out</span>
          </button>
        </span>
        {stepOutChoice?.open ? (
          <DevicePopover id="latch-dock-step-out-choice" label={stepOutChoice.label} trigger={stepOutBox} onClose={stepOutChoice.onClose}
            className="latch-dock-step-out-choice" listClassName="latch-step-out-choice">
            {stepOutChoice.content}
          </DevicePopover>
        ) : null}
      </div>
    </div>
  );
}
