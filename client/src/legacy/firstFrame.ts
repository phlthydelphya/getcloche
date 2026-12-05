/** How long a camera that has opened gets to show its first frame. Working ones (Integrated
 * Webcam, Razer Kiyo V2 X at 720p, Chrome 158 on Linux) show one within 10 ms of opening. */
export const FIRST_FRAME_MS = 3000;

/**
 * Resolves true once the track shows a frame, false when none comes within `ms`. Some cameras
 * open, report a live track and then never send a picture (devices.ts openCamera). A disabled
 * track still counts: the browser sends it black frames for as long as the camera sends any.
 * The check reads the track through a muted element that is never shown or played. Where it
 * cannot be made (no MediaStream), it resolves true, so a camera is never held back on that.
 */
export function firstFrame(track: MediaStreamTrack, ms = FIRST_FRAME_MS): Promise<boolean> {
  let video: HTMLVideoElement;
  let source: MediaStream;
  try {
    video = document.createElement('video');
    video.muted = true;
    source = new MediaStream([track]);
  } catch {
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    const done = (shown: boolean) => {
      clearTimeout(timer);
      video.onloadeddata = null;
      video.srcObject = null;
      resolve(shown);
    };
    const timer = setTimeout(() => done(false), ms);
    // loadeddata: the element holds its first frame.
    video.onloadeddata = () => done(true);
    video.srcObject = source;
  });
}
