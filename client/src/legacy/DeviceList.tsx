import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

/** One device picker: a field showing the device in use that drops down a list of the others
    (the WAI-ARIA select-only combobox). Focus stays on the field; arrows, Home and End move
    through the list, Enter or Space picks, Escape and Tab close it. The list unfolds in the flow
    of its panel, so a scrolling panel or a popover never clips it, and its own scrollbar is
    hidden (legacyCall.css). Getting ready shows one per device kind in its panel; the call shows
    them in its Mic and Camera popovers. */
export function DeviceList({ name, label, devices, selected, fallback, disabled, onPick, icon }: {
  name: string;
  label: string;
  devices: MediaDeviceInfo[];
  selected: string;
  fallback: string;
  disabled: boolean;
  onPick: (deviceId: string) => void;
  icon?: ReactNode;
}) {
  const rows = devices.length > 0 ? devices : [{ deviceId: '', label: '' } as MediaDeviceInfo];
  const current = Math.max(0, rows.findIndex(device => device.deviceId === (selected || rows[0].deviceId)));
  const text = (device: MediaDeviceInfo, i: number) => device.label || (i === 0 ? fallback : `${label} ${i + 1}`);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(current);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const labelId = `${id}-label`;
  const listId = `${id}-list`;
  const optionId = (i: number) => `${id}-${name}-${i}`;

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const owner = box.current?.ownerDocument ?? document;
    owner.addEventListener('pointerdown', outside);
    return () => owner.removeEventListener('pointerdown', outside);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  });

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const show = () => {
    setActive(current);
    setOpen(true);
  };
  const pick = (i: number) => {
    setOpen(false);
    if (i !== current) onPick(rows[i].deviceId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const last = rows.length - 1;
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' ', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        show();
        if (event.key === 'Home') setActive(0);
        if (event.key === 'End') setActive(last);
      }
      return;
    }
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); setActive(i => Math.min(last, i + 1)); break;
      case 'ArrowUp': event.preventDefault(); setActive(i => Math.max(0, i - 1)); break;
      case 'Home': event.preventDefault(); setActive(0); break;
      case 'End': event.preventDefault(); setActive(last); break;
      case 'Enter': case ' ': event.preventDefault(); pick(active); break;
      // Escape closes the list only, so a popover around it stays open.
      case 'Escape': event.preventDefault(); event.stopPropagation(); setOpen(false); break;
      case 'Tab': setOpen(false); break;
    }
  };

  return (
    <div ref={box} role="group" aria-labelledby={labelId} className="latch-prejoin-group latch-device" data-open={open ? 'true' : undefined}>
      <span id={labelId} className="latch-device-label">{label}</span>
      <div className="latch-device-row">
        {icon ? <span className="latch-device-icon" aria-hidden="true">{icon}</span> : null}
        <button
          type="button"
          role="combobox"
          className="latch-device-field"
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={open ? optionId(active) : undefined}
          disabled={disabled}
          onClick={() => (open ? setOpen(false) : show())}
          onKeyDown={onKeyDown}
        >
          <span className="latch-device-value">{text(rows[current], current)}</span>
          <svg className="latch-device-chevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      <ul id={listId} ref={list} role="listbox" aria-labelledby={labelId} className="latch-device-list" hidden={!open}>
        {rows.map((device, i) => (
          <li
            key={device.deviceId || i}
            id={optionId(i)}
            role="option"
            aria-selected={i === current}
            data-active={i === active ? 'true' : undefined}
            className="latch-prejoin-option latch-device-option"
            onPointerDown={event => event.preventDefault()}
            onPointerEnter={() => setActive(i)}
            onClick={() => pick(i)}
          >
            <span>{text(device, i)}</span>
            <span className="latch-prejoin-check" aria-hidden="true">✓</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
