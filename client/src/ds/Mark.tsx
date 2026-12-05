import type { CSSProperties } from 'react';

export type MarkProps = {
  /** A mark's file from the design system (design/cloche-ds/marks/), imported with ?raw. */
  svg: string;
  /** Box size in CSS pixels; the drawing fills it. Without one the box is the .cl-mark default. */
  size?: number;
  className?: string;
};

/** A mark from the design system: one circle and one stroke, inked in the colour of the text, its
    accent in --cl-mark-accent (the .cl-mark component, cloche-ds/components/components.css).
    Always decorative. The markup set here is the repo's own files, never anything from a request
    or a person. */
export function Mark({ svg, size, className }: MarkProps) {
  const style = size ? ({ width: size, height: size } as CSSProperties) : undefined;
  return <span className={className ? `cl-mark ${className}` : 'cl-mark'} style={style} aria-hidden="true" dangerouslySetInnerHTML={{ __html: inlineSvg(svg) }} />;
}

/** A design-system SVG file ready to inline: without the file's line breaks, which would be text
    nodes in the page's words (textContent). The drawing has no text. */
export function inlineSvg(svg: string): string {
  return svg.trim().replace(/>\s+</g, '><');
}

/** The same mark with every stroke measured as 1 (pathLength), so CSS can draw each one in with
    one dash: stroke-dasharray 1, stroke-dashoffset 1 to 0 (cloche-ds/tokens/lines.css .cl-draw). */
export function drawable(svg: string): string {
  return svg.replace(/<path /g, '<path pathLength="1" ');
}
