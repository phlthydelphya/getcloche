import { useEffect, useState, type CSSProperties, type RefObject } from 'react';

/** The narrowest and widest share shapes a frame follows (width / height). Past them the frame
    stops changing and the picture is fitted inside it, so a very tall or very wide window still
    gives a usable tile or card. */
const SHAPE = { min: 0.5, max: 2.4 } as const;

/** A share's own shape, read from its video, so its frame follows a window or tab of any size
    instead of a fixed 16:9 (owner, 2026-12-03). Null until the video knows its size, and while
    `active` is false. It follows a resize, such as a shared window being made narrower. */
export function useVideoAspect(ref: RefObject<HTMLVideoElement | null>, active: boolean, ...deps: unknown[]): number | null {
  const [aspect, setAspect] = useState<number | null>(null);
  useEffect(() => {
    const video = ref.current;
    if (!active || !video) return undefined;
    const read = () => {
      if (!(video.videoWidth > 0 && video.videoHeight > 0)) return;
      const next = Math.min(SHAPE.max, Math.max(SHAPE.min, video.videoWidth / video.videoHeight));
      setAspect(old => (old !== null && Math.abs(old - next) < 0.005 ? old : next));
    };
    read();
    video.addEventListener('loadedmetadata', read);
    video.addEventListener('resize', read);
    return () => {
      video.removeEventListener('loadedmetadata', read);
      video.removeEventListener('resize', read);
    };
    // The caller names what remounts or refills the video (its stream, whether it shows).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, active, ...deps]);
  return active ? aspect : null;
}

/** The style that hands a share's shape to its frame's CSS (`--share-aspect`, room-lines.css). */
export function aspectStyle(aspect: number | null): CSSProperties | undefined {
  return aspect === null ? undefined : ({ '--share-aspect': aspect.toFixed(4) } as CSSProperties);
}
