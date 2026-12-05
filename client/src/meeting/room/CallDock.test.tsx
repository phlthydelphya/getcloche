import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CallDock } from './CallDock';

const noop = () => {};

function dock(props: Partial<React.ComponentProps<typeof CallDock>> = {}) {
  return render(
    <CallDock
      mic={false}
      camera={false}
      onToggleMic={noop}
      onToggleCamera={noop}
      peopleOpen={false}
      onTogglePeople={noop}
      onStepOut={noop}
      {...props}
    />,
  );
}

it('lays the buttons out in order: Mic, Camera, a divider, Who’s here, a divider, Step out', () => {
  const { container } = dock();
  const bar = container.querySelector('.latch-dock-bar');
  expect([...bar!.querySelectorAll('button')].map(b => b.textContent)).toEqual([
    'Mic',
    'Camera',
    'Who’s here',
    'Step out',
  ]);
  expect(bar!.querySelectorAll('.latch-dock-divider')).toHaveLength(2);
});

it('sets aria-pressed from the props, not from clicks', () => {
  const { rerender } = dock({ mic: true, camera: false });
  expect(screen.getByRole('button', { name: 'Mic' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('button', { name: 'Camera' }).getAttribute('aria-pressed')).toBe('false');
  rerender(
    <CallDock mic={false} camera onToggleMic={noop} onToggleCamera={noop} peopleOpen={false} onTogglePeople={noop} onStepOut={noop} />,
  );
  expect(screen.getByRole('button', { name: 'Mic' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: 'Camera' }).getAttribute('aria-pressed')).toBe('true');
});

it('calls the callbacks and never flips its own state', () => {
  const onToggleMic = vi.fn();
  const onToggleCamera = vi.fn();
  dock({ onToggleMic, onToggleCamera });
  fireEvent.click(screen.getByRole('button', { name: 'Mic' }));
  fireEvent.click(screen.getByRole('button', { name: 'Camera' }));
  expect(onToggleMic).toHaveBeenCalledTimes(1);
  expect(onToggleCamera).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Mic' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: 'Camera' }).getAttribute('aria-pressed')).toBe('false');
});

it('marks a resting mic and camera with the resting fill and the slashed icon', () => {
  const { container, rerender } = dock();
  const resting = (name: string) => screen.getByRole('button', { name }).className.includes('latch-dock-button--resting');
  expect(container.querySelector('[data-dock="mic"] .latch-icon-mic-slashed')).not.toBeNull();
  expect(container.querySelector('[data-dock="camera"] .latch-icon-camera-slashed')).not.toBeNull();
  expect(resting('Mic')).toBe(true);
  expect(resting('Camera')).toBe(true);
  rerender(<CallDock mic camera onToggleMic={noop} onToggleCamera={noop} peopleOpen={false} onTogglePeople={noop} onStepOut={noop} />);
  expect(container.querySelector('[data-dock="mic"] .latch-icon-mic-slashed')).toBeNull();
  expect(container.querySelector('[data-dock="mic"] .latch-icon-mic')).not.toBeNull();
  expect(resting('Mic')).toBe(false);
  expect(resting('Camera')).toBe(false);
});

it('disables Mic and Camera on request and says so', () => {
  dock({ micDisabled: true, cameraDisabled: true });
  expect((screen.getByRole('button', { name: 'Mic' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Camera' }) as HTMLButtonElement).disabled).toBe(true);
});

it('uses aria-expanded and aria-controls for Who’s here and Chat, not aria-pressed', () => {
  const { rerender } = dock({ peopleOpen: false, chatAvailable: true });
  const people = screen.getByRole('button', { name: 'Who’s here' });
  expect(people.getAttribute('aria-pressed')).toBeNull();
  expect(people.getAttribute('aria-expanded')).toBe('false');
  expect(people.getAttribute('aria-controls')).toBe('latch-flyout-people');
  rerender(<CallDock mic={false} camera={false} onToggleMic={noop} onToggleCamera={noop} peopleOpen onTogglePeople={noop} chatAvailable onStepOut={noop} />);
  const open = screen.getByRole('button', { name: 'Who’s here' });
  expect(open.getAttribute('aria-expanded')).toBe('true');
  expect(open.className).toContain('latch-dock-button--open');
  expect(screen.getByRole('button', { name: 'Chat' }).getAttribute('aria-controls')).toBe('latch-flyout-chat');
});

it('hides Chat until chatAvailable, and puts it in the order when it appears', () => {
  const { container, rerender } = dock();
  expect(screen.queryByRole('button', { name: 'Chat' })).toBeNull();
  const bare = container.querySelector('.latch-dock-bar')!;
  expect([...bare.querySelectorAll('button')].map(b => b.textContent)).not.toContain('Chat');
  rerender(<CallDock mic={false} camera={false} onToggleMic={noop} onToggleCamera={noop} peopleOpen={false} onTogglePeople={noop} chatAvailable onStepOut={noop} />);
  expect([...bare.querySelectorAll('button')].map(b => b.textContent)).toEqual([
    'Mic',
    'Camera',
    'Who’s here',
    'Chat',
    'Step out',
  ]);
});

it('says the unread count in the Chat button’s name and shows it in a badge', () => {
  dock({ chatAvailable: true, chatUnread: 1 });
  const button = screen.getByRole('button', { name: 'Chat, 1 unread' });
  expect(button.querySelector('.latch-dock-badge')?.textContent).toBe('1');
  expect(button.textContent).toContain('Chat');
});

it('leaves the Chat name alone when there is nothing unread', () => {
  dock({ chatAvailable: true, chatUnread: 0 });
  expect(screen.getByRole('button', { name: 'Chat' })).toBeTruthy();
});

it('never gives Step out the danger variant', () => {
  const { container } = dock();
  const stepOut = screen.getByRole('button', { name: 'Step out' });
  expect(stepOut.className).toContain('latch-dock-button--step-out');
  expect(stepOut.className).not.toContain('danger');
  expect(container.querySelector('[class*="danger"]')).toBeNull();
});

it('passes stepOutProps to the Step out button and calls onStepOut', () => {
  const onStepOut = vi.fn();
  dock({ onStepOut, stepOutProps: { id: 'leave' } });
  const stepOut = screen.getByRole('button', { name: 'Step out' });
  expect(stepOut.getAttribute('id')).toBe('leave');
  fireEvent.click(stepOut);
  expect(onStepOut).toHaveBeenCalledTimes(1);
});

it('draws the design system\'s marks inline, 20px, ring in currentColor and accent in --cl-mark-accent, hidden from readers', () => {
  const { container } = dock({ chatAvailable: true, chatUnread: 2 });
  // Four on the wells, and Step out's leave mark.
  const icons = [...container.querySelectorAll('.latch-dock-bar svg.latch-icon')];
  expect(icons).toHaveLength(5);
  expect(container.querySelector('[data-dock="step-out"] svg.latch-icon-step-out')).not.toBeNull();
  for (const svg of container.querySelectorAll('.latch-dock-bar svg')) expect(svg.closest('[aria-hidden="true"]')).not.toBeNull();
  for (const icon of icons) {
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(icon.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(icon.getAttribute('width')).toBe('20');
    expect(icon.getAttribute('height')).toBe('20');
    expect(icon.getAttribute('stroke-width')).toBe('2');
    expect(icon.getAttribute('stroke-linecap')).toBe('round');
    expect(icon.getAttribute('stroke-linejoin')).toBe('round');
    expect(icon.getAttribute('fill')).toBe('none');
    const paths = [...icon.querySelectorAll('path')];
    expect(paths[0].getAttribute('stroke')).toBe('currentColor');
    expect(paths[1].getAttribute('style')).toContain('var(--cl-mark-accent, currentColor)');
    expect(icon.textContent).toBe('');
  }
});

it('stands the labels alone with icons off, and never shortens Step out to one', () => {
  const { container } = dock({ icons: false });
  // The wells' icons go; Step out keeps its leave mark beside its word.
  expect(container.querySelector('svg.latch-icon:not(.latch-icon-step-out)')).toBeNull();
  expect(container.querySelector('[data-dock="step-out"] svg.latch-icon-step-out')).not.toBeNull();
  for (const label of ['Mic', 'Camera', 'Who’s here', 'Step out']) {
    const button = screen.getByRole('button', { name: label });
    expect(button.textContent).toBe(label);
    expect(button.closest('[hidden]')).toBeNull();
  }
});

it('never wears the accent serif', () => {
  const { container } = dock({ chatAvailable: true });
  expect(container.querySelectorAll('.latch-accent')).toHaveLength(0);
});

it('labels each dock button once: a styled data-tip and its accessible name, never a native title', () => {
  const { container } = dock({ chatAvailable: true, chatUnread: 0, onToggleChat: noop });
  const buttons = [...container.querySelectorAll('button.latch-dock-button')];
  expect(buttons.length).toBeGreaterThan(3);
  for (const button of buttons) {
    expect(button.hasAttribute('title')).toBe(false);
    expect(button.getAttribute('data-tip')).toBeTruthy();
    expect(button.getAttribute('aria-label') ?? button.textContent).toBeTruthy();
  }
});

// Slice 1: the small arrows beside Mic and Camera (design/BRAND.md §15).
function DevicesDock({ onToggle = vi.fn(), open = false }: { onToggle?: () => void; open?: boolean }) {
  return (
    <CallDock
      mic
      camera={false}
      onToggleMic={noop}
      onToggleCamera={noop}
      peopleOpen={false}
      onTogglePeople={noop}
      onStepOut={noop}
      devices={{
        mic: {
          label: 'Choose mic and speaker',
          open,
          onToggle,
          content: (
            <fieldset>
              <legend>Microphone</legend>
              <label><input type="radio" name="m" value="a" readOnly />A</label>
              <label><input type="radio" name="m" value="b" checked readOnly />B</label>
            </fieldset>
          ),
        },
      }}
    />
  );
}

it('puts an arrow beside Mic only when it has devices, and the Mic toggle stays its own button', () => {
  const { container } = render(<DevicesDock />);
  const arrow = screen.getByRole('button', { name: 'Choose mic and speaker' });
  expect(arrow.getAttribute('aria-expanded')).toBe('false');
  expect(arrow.getAttribute('aria-haspopup')).toBe('dialog');
  expect(screen.queryByRole('button', { name: /choose a camera/i })).toBeNull();
  expect(container.querySelector('.latch-dock-device--mic > .latch-dock-button--mic')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Mic' }).getAttribute('aria-pressed')).toBe('true');
});

it('the arrow opens the devices above the dock, focused on the one in use; Escape closes it', () => {
  const onToggle = vi.fn();
  const { rerender } = render(<DevicesDock onToggle={onToggle} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose mic and speaker' }));
  expect(onToggle).toHaveBeenCalledTimes(1);
  rerender(<DevicesDock onToggle={onToggle} open />);
  const popover = screen.getByRole('dialog', { name: 'Choose mic and speaker' });
  expect(screen.getByRole('button', { name: 'Choose mic and speaker' }).getAttribute('aria-controls')).toBe(popover.id);
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'B' }));
  fireEvent.keyDown(popover, { key: 'Escape' });
  expect(onToggle).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Choose mic and speaker' }));
});

it('a press outside the open devices closes them; a press inside does not', () => {
  const onToggle = vi.fn();
  render(<DevicesDock onToggle={onToggle} open />);
  fireEvent.pointerDown(screen.getByRole('radio', { name: 'A' }));
  expect(onToggle).not.toHaveBeenCalled();
  fireEvent.pointerDown(document.body);
  expect(onToggle).toHaveBeenCalledTimes(1);
});

it('draws each round control as a plain well and Step out as the one leave pill, with no paper layers', () => {
  const { container } = dock({ chatAvailable: true });
  for (const name of ['Mic', 'Camera', 'Who’s here', 'Chat']) {
    const button = screen.getByRole('button', { name });
    expect(button.className).toContain('latch-dock-button');
    expect(button.firstElementChild?.className).toBe('latch-dock-stamp');
  }
  const stepOut = screen.getByRole('button', { name: 'Step out' });
  expect(stepOut.className).toContain('latch-dock-step-out');
  expect(stepOut.getAttribute('data-dock')).toBe('step-out');
  expect(stepOut.querySelector('.latch-dock-step-out-label')?.textContent).toBe('Step out');
  expect(container.querySelectorAll('[data-dock="step-out"]')).toHaveLength(1);
  expect(container.querySelector('[class*="cl-cutout"], [class*="cl-hole-pill"]')).toBeNull();
});

/** Lays the dock out as a browser would: the dock is `room` px wide, and its controls run 500px end to end. */
function narrowStage(room: () => number) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('latch-dock') ? room() : 0;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const width = this.hasAttribute('data-dock') ? 500 : 0;
    return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 44, width, height: 44, toJSON: () => ({}) } as DOMRect;
  });
}

function socialDock(more: { open: boolean; onToggle: () => void; items: { id: string; label: string; onSelect: () => void }[] } | undefined, extra: Partial<React.ComponentProps<typeof CallDock>> = {}) {
  return {
    hand: { raised: false, onToggle: vi.fn() },
    reactions: { open: false, onToggle: vi.fn(), options: ['👍', '🎉'], onPick: vi.fn() },
    share: { active: false, onToggle: vi.fn() },
    more,
    ...extra,
  };
}

it('moves Raise a hand, React and Share screen into More when its controls run past the dock, and acts on them there', () => {
  narrowStage(() => 300);
  try {
    const onToggleMore = vi.fn();
    const props = socialDock({ open: true, onToggle: onToggleMore, items: [{ id: 'invite', label: 'Share this room', onSelect: noop }] });
    const { container } = dock(props);
    expect(container.querySelector('.latch-dock')?.getAttribute('data-compact')).toBe('true');
    for (const key of ['hand', 'react', 'share', 'share-devices']) expect(container.querySelector(`[data-dock="${key}"]`)).toBeNull();
    // Mic, Camera, Who's here, More and Step out stay in the bar.
    for (const key of ['mic', 'camera', 'people', 'more', 'step-out']) expect(container.querySelector(`[data-dock="${key}"]`)).not.toBeNull();
    const menu = screen.getByRole('menu', { name: 'More' });
    expect([...menu.querySelectorAll('button')].map(b => [b.textContent, b.getAttribute('role')])).toEqual([
      ['Raise a hand', 'menuitemcheckbox'],
      ['React', 'menuitemcheckbox'],
      ['Share screen', 'menuitemcheckbox'],
      ['Share this room', 'menuitem'],
    ]);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Raise a hand' }));
    expect(props.hand.onToggle).toHaveBeenCalledTimes(1);
    expect(onToggleMore).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
  }
});

it('says in More whether the moved controls are on, and leaves out a share the host turned off', () => {
  narrowStage(() => 300);
  try {
    dock(socialDock({ open: true, onToggle: noop, items: [] }, {
      hand: { raised: true, onToggle: noop },
      share: { active: false, onToggle: noop, disabled: true, disabledNote: 'The host turned off screen sharing for guests.' },
    }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'Raise a hand' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menuitemcheckbox', { name: 'React' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Share screen' })).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

it('opens the reactions row over More while React is in it', () => {
  narrowStage(() => 300);
  try {
    const { container } = dock(socialDock({ open: false, onToggle: noop, items: [] }, {
      reactions: { open: true, onToggle: noop, options: ['👍', '🎉'], onPick: noop },
    }));
    const row = screen.getByRole('group', { name: 'Reactions' });
    expect(row.parentElement?.querySelector('[data-dock="more"]')).not.toBeNull();
    expect(container.querySelectorAll('#latch-dock-reactions')).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
  }
});

it('brings the moved controls back once the dock is as wide as the full bar was', () => {
  let room = 300;
  narrowStage(() => room);
  try {
    const props = socialDock({ open: false, onToggle: noop, items: [] });
    const { container, rerender } = dock(props);
    expect(container.querySelector('[data-dock="hand"]')).toBeNull();
    // Just short of the full bar (500px with no padding in jsdom) it stays compact.
    room = 499;
    rerender(<CallDock mic={false} camera={false} onToggleMic={noop} onToggleCamera={noop} peopleOpen={false} onTogglePeople={noop} onStepOut={noop} {...props} />);
    expect(container.querySelector('[data-dock="hand"]')).toBeNull();
    room = 500;
    rerender(<CallDock mic={false} camera={false} onToggleMic={noop} onToggleCamera={noop} peopleOpen={false} onTogglePeople={noop} onStepOut={noop} {...props} />);
    for (const key of ['hand', 'react', 'share']) expect(container.querySelector(`[data-dock="${key}"]`)).not.toBeNull();
    expect(container.querySelector('.latch-dock')?.hasAttribute('data-compact')).toBe(false);
  } finally {
    vi.restoreAllMocks();
  }
});

it('keeps every control in the bar when there is no More to hold them', () => {
  narrowStage(() => 300);
  try {
    const { container } = dock(socialDock(undefined));
    for (const key of ['hand', 'react', 'share']) expect(container.querySelector(`[data-dock="${key}"]`)).not.toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

it('shows More for the moved controls alone, and closes a More left empty', () => {
  let room = 300;
  narrowStage(() => room);
  try {
    const onToggle = vi.fn();
    const closed = socialDock({ open: false, onToggle, items: [] });
    const { rerender } = dock(closed);
    expect(screen.getByRole('button', { name: 'More' })).toBeTruthy();
    const props = { ...closed, more: { open: true, onToggle, items: [] } };
    rerender(<CallDock mic={false} camera={false} onToggleMic={noop} onToggleCamera={noop} peopleOpen={false} onTogglePeople={noop} onStepOut={noop} {...props} />);
    expect(screen.getAllByRole('menuitemcheckbox')).toHaveLength(3);
    expect(onToggle).not.toHaveBeenCalled();
    room = 600;
    rerender(<CallDock mic={false} camera={false} onToggleMic={noop} onToggleCamera={noop} peopleOpen={false} onTogglePeople={noop} onStepOut={noop} {...props} />);
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
    expect(onToggle).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
  }
});
