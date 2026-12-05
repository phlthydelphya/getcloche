/** The margin-note arrows (design/BRAND.md, Type: margin notes), copied path for path from the
    owner's board 1, "Getting ready (guest)", of the "Cloche guest knock flow" canvas
    (https://claude.ai/artifact/Fz13HhMig1ZazJTegWw7t1, version 1791267691-642f). Strokes take
    `currentColor`, so the caller sets the rose. Decorative: the note beside each carries the words. */

type DoodleProps = { className?: string };

const line = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

/** The loop that drops from the headline's line into the settings panel. */
export function CurlArrow({ className }: DoodleProps) {
  return (
    <svg className={className} viewBox="0 0 74 86" width="62" height="72" aria-hidden="true" focusable="false">
      <g {...line} strokeWidth="1.6">
        <path d="M10 4c26-2 44 10 40 26-3 12-20 13-22 4-2-10 14-14 22-4 8 10 4 30-14 48" />
        <path d="M36 78l-2-10M36 78l9-5" />
      </g>
    </svg>
  );
}

/** The hook that rises from a note up to the button above it. */
export function HookArrow({ className }: DoodleProps) {
  return (
    <svg className={className} viewBox="0 0 34 34" width="34" height="34" aria-hidden="true" focusable="false">
      <g {...line} strokeWidth="1.5">
        <path d="M31 27C17 29 8 21 9 4" />
        <path d="M9 4l-5 7M9 4l6 6" />
      </g>
    </svg>
  );
}
