import { useMemo } from 'react';
import qrcode from 'qrcode-generator';

export interface RoomQrProps {
  text: string;
  label: string;
}

// B1: printable ASCII only, no space, not empty. Anything else never reaches the library.
const QR_TEXT = /^[\x21-\x7e]+$/;
const QUIET_ZONE = 4;

interface QrGrid {
  size: number;
  cells: Array<[number, number]>;
}

function buildGrid(text: string): QrGrid | null {
  if (!QR_TEXT.test(text)) return null;
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const cells: Array<[number, number]> = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) cells.push([col + QUIET_ZONE, row + QUIET_ZONE]);
    }
  }
  return { size: count + QUIET_ZONE * 2, cells };
}

// Canvas pixels per module in the copied picture.
const PNG_MODULE_PX = 8;

/**
 * Copy as image (C3): paints the same grid onto a canvas, in the ink and surface tokens, and
 * resolves with its PNG. No svg serialization and no data URL. Rejects when B1 refuses the text,
 * a token is missing or there's no 2d context, so nothing half-drawn reaches the clipboard.
 */
export function qrPng(text: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const grid = buildGrid(text);
    // Chocolate on whipped cream in both themes: dark on light scans best.
    const style = getComputedStyle(document.documentElement);
    const ink = style.getPropertyValue('--cl-chocolate').trim();
    const surface = style.getPropertyValue('--cl-whipped-cream').trim();
    const canvas = document.createElement('canvas');
    const ctx = grid && ink && surface ? canvas.getContext('2d') : null;
    if (!grid || !ctx) {
      reject(new Error('qr: nothing to paint'));
      return;
    }
    canvas.width = grid.size * PNG_MODULE_PX;
    canvas.height = grid.size * PNG_MODULE_PX;
    ctx.fillStyle = surface;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = ink;
    for (const [x, y] of grid.cells) {
      ctx.fillRect(x * PNG_MODULE_PX, y * PNG_MODULE_PX, PNG_MODULE_PX, PNG_MODULE_PX);
    }
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('qr: no png'))), 'image/png');
  });
}

export function RoomQr({ text, label }: RoomQrProps) {
  const grid = useMemo(() => buildGrid(text), [text]);
  if (!grid) return null;

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${grid.size} ${grid.size}`}
      shapeRendering="crispEdges"
      style={{ background: 'var(--cl-whipped-cream)', fill: 'var(--cl-chocolate)' }}
    >
      {grid.cells.map(([x, y]) => (
        <rect key={`${x},${y}`} x={x} y={y} width={1} height={1} />
      ))}
    </svg>
  );
}
