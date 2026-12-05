import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { LegacyHandle, PreJoinMedia } from './adapter';
import { fallbackDevice, listDevices, openCamera, preferredDevice, rememberDevice, switchConstraints, trackDevice } from './devices';
import type { DeviceKind, DeviceLists } from './devices';
import { anyEffect, attachEffects, loadEffects, NO_EFFECTS } from './cameraEffects';
import type { Effects, Pipeline } from './cameraEffects';

type Start = Pick<PreJoinMedia, 'cameraId' | 'micId' | 'speakerId' | 'effects' | 'pipeline' | 'cameraTrack'>;

/**
 * The call's cameras, mics and speakers once the pre-join has handed over (Slice 1, AGENTS.md
 * §3 A). A switch opens the new device first and then puts its track on the call's sender
 * (app.js replaceLocalTrack), so a device that will not open leaves the call as it was. A
 * device unplugged mid-call moves the call to the one chosen last time, else the default; when
 * the chosen one comes back, the call goes back to it. Every choice the person makes is kept
 * for next time (prefs.ts); a fallback the call made on its own is not. The camera effects
 * Getting ready handed over go on here: a change to them moves the running engine, and turning
 * the first one on or the last one off swaps the processed track in or out on the sender. Each
 * swap hands the sender a clone, so the camera itself never closes and reopens, and a swap the
 * call refuses leaves the call's camera as it was.
 */
export function useCallDevices(call: RefObject<LegacyHandle | null>, stream: MediaStream | null, start: Start) {
  const [lists, setLists] = useState<DeviceLists>({ cameras: [], mics: [], speakers: [] });
  const [cameraId, setCameraId] = useState(start.cameraId ?? '');
  const [micId, setMicId] = useState(start.micId ?? '');
  const [speakerId, setSpeakerId] = useState(start.speakerId ?? '');
  const [effects, setEffectsShown] = useState<Effects>(start.effects ?? NO_EFFECTS);
  const wantRef = useRef<Effects>(start.effects ?? NO_EFFECTS);
  const pipeRef = useRef<Pipeline | null>(start.pipeline ?? null);
  // The camera behind the call's video track: with an effect on, the processed track is in front.
  const cameraRef = useRef<MediaStreamTrack | null>(start.cameraTrack ?? null);
  const autoRef = useRef<Record<DeviceKind, boolean>>({ audio: false, video: false });
  const busyRef = useRef<Record<DeviceKind, boolean>>({ audio: false, video: false });
  const goneRef = useRef(false);
  const lostRef = useRef<(kind: DeviceKind, gone: string) => void>(() => {});
  const syncRef = useRef<() => Promise<void>>(async () => {});

  const watch = useCallback((kind: DeviceKind, track: MediaStreamTrack | null | undefined) => {
    if (!track) return;
    const gone = trackDevice(track);
    // stop() never fires ended: this is the device itself going away.
    track.onended = () => lostRef.current(kind, gone);
  }, []);

  const switchDevice = useCallback(async (kind: DeviceKind, deviceId: string, auto = false): Promise<boolean> => {
    const handle = call.current;
    if (!handle?.replaceLocalTrack || !stream || busyRef.current[kind] || goneRef.current) return false;
    busyRef.current[kind] = true;
    try {
      const noise = stream.getAudioTracks()[0]?.getSettings().noiseSuppression ?? true;
      let track: MediaStreamTrack | null | undefined;
      try {
        // A camera comes only once it has shown a frame (devices.ts openCamera): one that opens
        // and sends nothing would freeze the call's video, and turning it off and on would not help.
        track = kind === 'video'
          ? await openCamera(deviceId)
          : (await navigator.mediaDevices.getUserMedia({ audio: switchConstraints(kind, deviceId, noise) })).getAudioTracks()[0];
      } catch {
        return false;
      }
      if (!track || goneRef.current) { track?.stop(); return false; }
      let sent = track;
      let pipe: Pipeline | null = null;
      if (kind === 'video' && anyEffect(wantRef.current)) {
        try {
          pipe = await attachEffects(await loadEffects(), track, wantRef.current);
        } catch {
          // The engine will not start on the new camera: the call keeps the one it has, since
          // a camera with effects on never goes out without them.
          track.stop();
          return false;
        }
        if (goneRef.current) { pipe.track.stop(); return false; }
        sent = pipe.track;
      }
      // replaceLocalTrack stops what it could not use; a processed track stops its camera too.
      if (!(await handle.replaceLocalTrack(kind, sent))) return false;
      watch(kind, track);
      autoRef.current[kind] = auto;
      if (!auto) rememberDevice(kind, deviceId);
      if (kind === 'audio') setMicId(deviceId);
      else { cameraRef.current = track; pipeRef.current = pipe; setCameraId(deviceId); }
      return true;
    } finally {
      busyRef.current[kind] = false;
      if (kind === 'video') void syncRef.current();
    }
  }, [call, stream, watch]);

  // Brings the call's video to the wanted effects, one step at a time, until nothing is left to
  // do. It shares the camera's busy flag with switchDevice, which runs it again when it ends.
  const sync = useCallback(async () => {
    const handle = call.current;
    if (!handle?.replaceLocalTrack || !stream || busyRef.current.video || goneRef.current) return;
    busyRef.current.video = true;
    try {
      for (;;) {
        const want = wantRef.current;
        const pipe = pipeRef.current;
        const camera = cameraRef.current;
        if (goneRef.current || !camera || camera.readyState === 'ended') return;
        if (!anyEffect(want)) {
          if (!pipe) return;
          // The last effect off: a clone of the camera takes the processed track's place, and
          // stopping that track stops the engine and the camera it was handed, not the clone.
          const plain = camera.clone();
          if (!(await handle.replaceLocalTrack('video', plain))) {
            // Refused: the engine stays on the sender with nothing on, so the picture is plain.
            pipe.update(want);
            return;
          }
          pipeRef.current = null;
          cameraRef.current = plain;
          watch('video', plain);
          continue;
        }
        if (pipe) { pipe.update(want); return; }
        // The first effect on: the engine reads a clone, so a refused swap stops only the clone.
        const input = camera.clone();
        let next: Pipeline;
        try {
          next = await attachEffects(await loadEffects(), input, want);
        } catch {
          input.stop();
          wantRef.current = NO_EFFECTS;
          setEffectsShown(NO_EFFECTS);
          return;
        }
        if (goneRef.current) { next.track.stop(); return; }
        if (!(await handle.replaceLocalTrack('video', next.track))) {
          wantRef.current = NO_EFFECTS;
          setEffectsShown(NO_EFFECTS);
          return;
        }
        pipeRef.current = next;
        cameraRef.current = input;
        watch('video', input);
      }
    } finally {
      busyRef.current.video = false;
    }
  }, [call, stream, watch]);
  syncRef.current = sync;

  const setEffects = useCallback((next: Effects) => {
    wantRef.current = next;
    setEffectsShown(next);
    void sync();
  }, [sync]);

  lostRef.current = (kind, gone) => {
    void listDevices().then(next => {
      if (goneRef.current) return;
      setLists(next);
      const to = fallbackDevice(kind === 'audio' ? next.mics : next.cameras, gone, preferredDevice(kind));
      if (to) void switchDevice(kind, to, true);
    });
  };

  // The tracks the call starts with: the mic, and the camera (behind the processed track when an
  // effect is on). Effects wanted on Getting ready whose engine had not started by the hand-off
  // go on now.
  useEffect(() => {
    if (!stream) return;
    watch('audio', stream.getAudioTracks()[0]);
    cameraRef.current ??= stream.getVideoTracks()[0] ?? null;
    watch('video', cameraRef.current);
    void sync();
  }, [stream, watch, sync]);

  useEffect(() => {
    goneRef.current = false;
    const refresh = () => void listDevices().then(next => {
      if (goneRef.current) return;
      setLists(next);
      setSpeakerId(id => (id && !next.speakers.some(d => d.deviceId === id) ? '' : id));
      // A chosen device plugged back in after the call fell back from it: go back to it.
      for (const kind of ['audio', 'video'] as const) {
        const wanted = preferredDevice(kind);
        const list = kind === 'audio' ? next.mics : next.cameras;
        if (autoRef.current[kind] && wanted && list.some(d => d.deviceId === wanted)) void switchDevice(kind, wanted);
      }
    });
    refresh();
    const devices = navigator.mediaDevices;
    devices?.addEventListener?.('devicechange', refresh);
    return () => {
      goneRef.current = true;
      devices?.removeEventListener?.('devicechange', refresh);
    };
  }, [switchDevice]);

  const pickSpeaker = useCallback((deviceId: string) => {
    setSpeakerId(deviceId);
    rememberDevice('speaker', deviceId);
  }, []);

  return { ...lists, cameraId, micId, speakerId, switchDevice, pickSpeaker, effects, setEffects };
}
