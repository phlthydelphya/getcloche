import clocheMark from '@latch/cloche-ds/marks/cloche.svg?raw';
import { Mark } from '../../ds/Mark';

export type EmptyRoomProps = { edition: 'consumer' | 'enterprise' };

/** Shown when you are the first in. Inside the call the stage stays still and holds no imagery
    (design/BRAND.md, Imagery), so the only mark is the Lines cloche, still and decorative. Both
    editions say the same thing. */
export function EmptyRoom({ edition }: EmptyRoomProps) {
  return (
    <div className="latch-empty-room" data-edition={edition}>
      <Mark svg={clocheMark} className="latch-empty-room-art" />
      <p className="latch-empty-room-line">You’re the first here. Bring someone in.</p>
    </div>
  );
}
