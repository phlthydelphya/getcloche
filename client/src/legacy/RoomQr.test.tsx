import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import qrcode from 'qrcode-generator';
import { RoomQr } from './RoomQr';

vi.mock('qrcode-generator', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof qrcode }>();
  return { default: vi.fn(actual.default) };
});

const QUIET = 4;
const TEXT = 'https://latch.test/demo#v1.test-inv-id-1234567890.test-inv-sec-1234.ABCD-EFGH-IJKL-MNOP';
const LABEL = 'QR code for the invite link';

async function expectedCells(text: string): Promise<string[]> {
  const { default: real } = await vi.importActual<{ default: typeof qrcode }>('qrcode-generator');
  const qr = real(0, 'M');
  qr.addData(text);
  qr.make();
  const cells: string[] = [];
  const n = qr.getModuleCount();
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) {
      if (qr.isDark(row, col)) cells.push(`${col + QUIET},${row + QUIET}`);
    }
  }
  return cells.sort();
}

describe('RoomQr', () => {
  beforeEach(() => {
    vi.mocked(qrcode).mockClear();
  });

  it('draws one rect per dark module, cell for cell, inside a four-module quiet zone', async () => {
    const { container } = render(<RoomQr text={TEXT} label={LABEL} />);

    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg!.getAttribute('role')).toBe('img');
    expect(svg!.getAttribute('aria-label')).toBe(LABEL);

    const rects = Array.from(svg!.querySelectorAll('rect'));
    const drawn = rects.map((r) => `${r.getAttribute('x')},${r.getAttribute('y')}`).sort();
    const expected = await expectedCells(TEXT);
    expect(expected.length).toBeGreaterThan(0);
    expect(drawn).toEqual(expected);

    const { default: real } = await vi.importActual<{ default: typeof qrcode }>('qrcode-generator');
    const probe = real(0, 'M');
    probe.addData(TEXT);
    probe.make();
    const size = probe.getModuleCount() + QUIET * 2;
    expect(svg!.getAttribute('viewBox')).toBe(`0 0 ${size} ${size}`);
    expect(vi.mocked(qrcode)).toHaveBeenCalledWith(0, 'M');
  });

  it.each([
    ['a non-ASCII character', 'https://latch.test/r#é'],
    ['an empty string', ''],
    ['a space', 'https://latch.test/r #x'],
  ])('renders nothing and never calls the library for text with %s (B1)', (_name, text) => {
    const { container } = render(<RoomQr text={text} label={LABEL} />);

    expect(container.querySelector('svg')).toBeNull();
    expect(container.querySelectorAll('rect')).toHaveLength(0);
    expect(vi.mocked(qrcode)).not.toHaveBeenCalled();
  });
});
