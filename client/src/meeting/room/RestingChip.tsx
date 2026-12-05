export type RestingState = 'on' | 'resting' | 'unknown';

export type RestingChipProps = { camera: RestingState; mic: RestingState };

/** Media state in words. It says a device is resting and it says nothing else: 'on' and
    'unknown' render nothing, because the room never claims a state it does not know. */
export function RestingChip({ camera, mic }: RestingChipProps) {
  const cameraResting = camera === 'resting';
  const micResting = mic === 'resting';
  if (!cameraResting && !micResting) return null;
  const label = cameraResting && micResting ? 'Camera and mic resting' : cameraResting ? 'Camera resting' : 'Mic resting';
  return <span className="latch-resting-chip">{label}</span>;
}
