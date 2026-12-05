import { readPrefs, writePref } from '../prefs';
import { firstFrame } from './firstFrame';

export type DeviceKind = 'audio' | 'video';
export interface DeviceLists { cameras: MediaDeviceInfo[]; mics: MediaDeviceInfo[]; speakers: MediaDeviceInfo[] }

const PREF = { audio: 'mic', video: 'camera' } as const;

/** Every camera, mic and speaker the browser will name. A refusal lists nothing. */
export async function listDevices(): Promise<DeviceLists> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      cameras: devices.filter(d => d.kind === 'videoinput'),
      mics: devices.filter(d => d.kind === 'audioinput'),
      speakers: devices.filter(d => d.kind === 'audiooutput'),
    };
  } catch {
    return { cameras: [], mics: [], speakers: [] };
  }
}

/**
 * The first request for camera and mic (the call's own, app.js startMedia). The devices chosen
 * last time are asked for as `ideal`, so a device that has gone falls back to the default.
 */
export function firstConstraints(): MediaStreamConstraints {
  const { camera, mic } = readPrefs();
  return {
    audio: { echoCancellation: true, ...(mic ? { deviceId: { ideal: mic } } : {}) },
    video: { width: { ideal: 640 }, ...(camera ? { deviceId: { ideal: camera } } : {}) },
  };
}

/** A switch to one named device: `exact`, so the browser never quietly opens another. */
export function switchConstraints(kind: DeviceKind, deviceId: string, noise: boolean): MediaTrackConstraints {
  return kind === 'audio'
    ? { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: noise }
    : { deviceId: { exact: deviceId } };
}

/**
 * The size a camera is asked for again at when it opens but shows nothing. On Linux, Chrome
 * opens a Razer Kiyo V2 X below 720p in a mode that never delivers a frame; at 1280x720 it
 * opens it another way, which does.
 */
const CAMERA_RETRY: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 } };

/**
 * Opens one camera for a switch and resolves its track only once it has shown a frame, so a
 * camera that opens but sends no picture never takes the place of one that works (the call's
 * video would freeze). One that shows nothing is stopped and asked for once more at 1280x720;
 * `retryOnly` goes straight there, for a camera already seen to show nothing. Resolves null,
 * with every track it opened stopped, when no try shows a picture. A refusal rejects, as
 * getUserMedia does.
 */
export async function openCamera(deviceId: string, retryOnly = false): Promise<MediaStreamTrack | null> {
  for (const size of retryOnly ? [CAMERA_RETRY] : [{}, CAMERA_RETRY]) {
    const fresh = await navigator.mediaDevices.getUserMedia({ video: { ...switchConstraints('video', deviceId, true), ...size } });
    const track = fresh.getVideoTracks()[0];
    if (!track) return null;
    if (await firstFrame(track)) return track;
    // Stopped before the next try: a camera still open is handed out again as it is.
    track.stop();
  }
  return null;
}

export function rememberDevice(kind: DeviceKind | 'speaker', deviceId: string): void {
  writePref(kind === 'speaker' ? 'speaker' : PREF[kind], deviceId);
}

export function preferredDevice(kind: DeviceKind | 'speaker'): string {
  const prefs = readPrefs();
  return kind === 'speaker' ? prefs.speaker : prefs[PREF[kind]];
}

/**
 * Where to go when the device in use has gone (unplugged mid-call): the one chosen last time if
 * it is still here, else the browser's default, else the first left. Null when none is left.
 */
export function fallbackDevice(devices: MediaDeviceInfo[], gone: string, preferred: string): string | null {
  const left = devices.filter(d => d.deviceId && d.deviceId !== gone);
  if (preferred && left.some(d => d.deviceId === preferred)) return preferred;
  return (left.find(d => d.deviceId === 'default') ?? left[0])?.deviceId ?? null;
}

/** The deviceId a live track was opened on, or '' when the browser does not say. */
export function trackDevice(track: MediaStreamTrack | undefined | null): string {
  return track?.getSettings?.().deviceId ?? '';
}
