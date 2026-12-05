import { useCallback, useEffect, useRef, useState } from 'react';
import { anyEffect, attachEffects, effectsSupported, loadEffects, NO_EFFECTS } from './cameraEffects';
import type { CallEngineClass, Effects, Pipeline } from './cameraEffects';
import { fallbackDevice, firstConstraints, listDevices, openCamera, preferredDevice, rememberDevice, switchConstraints, trackDevice } from './devices';
import { firstFrame } from './firstFrame';
import type { DeviceKind, DeviceLists } from './devices';

export type PreJoinStatus = 'asking' | 'ready' | 'blocked' | 'failed';
export type { DeviceKind };

const tracksOf = (stream: MediaStream, kind: DeviceKind) =>
  kind === 'audio' ? stream.getAudioTracks() : stream.getVideoTracks();

function closeContext(context: AudioContext | null) {
  if (context && context.state !== 'closed') void context.close();
}

// The stream's one video track is the camera's own or, with an effect on, the processed
// track made from it. Whichever goes in takes the other's place in the same stream.
function showVideo(media: MediaStream, track: MediaStreamTrack) {
  for (const old of media.getVideoTracks()) if (old !== track) media.removeTrack(old);
  if (!media.getVideoTracks().includes(track)) media.addTrack(track);
}

/**
 * The pre-join's camera and mic: one stream, asked for once, that the call
 * takes over at Start or Knock. Both start resting (product picture, First
 * run). The toggles only disable a track, so the call
 * still sends one audio and one video track. Until it is handed off the stream
 * is the pre-join's, and leaving stops every track in it. With an effect on, the
 * stream's video track is the processed one and the camera stays behind it.
 */
export function usePreJoinMedia() {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PreJoinStatus>('asking');
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [mic, setMicOn] = useState(false);
  const [camera, setCameraOn] = useState(false);
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [speakers, setSpeakers] = useState<MediaDeviceInfo[]>([]);
  const [cameraId, setCameraId] = useState('');
  const [micId, setMicId] = useState('');
  const [speakerId, setSpeakerId] = useState('');
  const [noise, setNoiseOn] = useState(true);
  const [level, setLevel] = useState(0);
  const [canEffects] = useState(effectsSupported);
  const [effects, setEffectsShown] = useState<Effects>(NO_EFFECTS);
  // Moves on each time the stream's video track changes, so the preview can pick it up.
  const [videoKey, setVideoKey] = useState(0);
  const cameraRef = useRef<MediaStreamTrack | null>(null);
  const engineRef = useRef<CallEngineClass | null>(null);
  const pipeRef = useRef<Pipeline | null>(null);
  const wantEffectsRef = useRef<Effects>(NO_EFFECTS);
  // One attach at a time: a toggle made while the engine loads is picked up when it lands.
  const attachingRef = useRef(false);
  const syncRef = useRef<() => Promise<void>>(async () => {});
  const streamRef = useRef<MediaStream | null>(null);
  const handedRef = useRef(false);
  const contextRef = useRef<AudioContext | null>(null);
  const wantRef = useRef<Record<DeviceKind, boolean>>({ audio: false, video: false });
  const noiseRef = useRef(true);
  // Set below, once pick exists: a device unplugged here moves to the next one (Slice 1, §A).
  const lostRef = useRef<(kind: DeviceKind, gone: string) => void>(() => {});
  // Set below too: the first camera, closed because it showed nothing, asked for again at 1280x720.
  const reopenRef = useRef<(deviceId: string) => void>(() => {});

  const showLists = useCallback((lists: DeviceLists) => {
    setCameras(lists.cameras);
    setMics(lists.mics);
    setSpeakers(lists.speakers);
    // A speaker that has gone, or was never here, plays through the default.
    setSpeakerId(id => (id && lists.speakers.some(d => d.deviceId === id) ? id : ''));
  }, []);

  // Only a device going away ends a live track (stop() never fires ended), so this is the unplug.
  const watch = useCallback((kind: DeviceKind, track: MediaStreamTrack | undefined) => {
    if (!track) return;
    const gone = trackDevice(track);
    track.onended = () => lostRef.current(kind, gone);
  }, []);

  useEffect(() => {
    let current = true;
    setStatus('asking');
    navigator.mediaDevices.getUserMedia(firstConstraints()).then(
      media => {
        // An answer that lands after the pre-join has gone is nobody's stream.
        if (!current) { media.getTracks().forEach(t => t.stop()); return; }
        streamRef.current = media;
        cameraRef.current = media.getVideoTracks()[0] ?? null;
        for (const kind of ['audio', 'video'] as const) {
          tracksOf(media, kind).forEach(t => { t.enabled = wantRef.current[kind]; });
        }
        setStream(media);
        const audio = media.getAudioTracks()[0]?.getSettings();
        setMicId(audio?.deviceId ?? '');
        // The browser's own default; the switch below changes it on the live track.
        noiseRef.current = audio?.noiseSuppression ?? true;
        setNoiseOn(noiseRef.current);
        setCameraId(media.getVideoTracks()[0]?.getSettings().deviceId ?? '');
        watch('audio', media.getAudioTracks()[0]);
        watch('video', media.getVideoTracks()[0]);
        setStatus('ready');
        // A camera that opened but shows nothing (devices.ts openCamera) is closed first, since
        // one still open is handed out again as it is, and then asked for at 1280x720.
        const video = media.getVideoTracks()[0];
        if (video) {
          void firstFrame(video).then(shown => {
            if (shown || !current || handedRef.current || cameraRef.current !== video) return;
            const deviceId = trackDevice(video);
            video.stop();
            reopenRef.current(deviceId);
          });
        }
        void listDevices().then(lists => {
          if (!current) return;
          // The speaker chosen last time, if it is here; the default otherwise.
          setSpeakerId(preferredDevice('speaker'));
          showLists(lists);
        });
      },
      (error: unknown) => {
        if (!current) return;
        setStatus((error as { name?: string } | null)?.name === 'NotAllowedError' ? 'blocked' : 'failed');
      },
    );
    return () => {
      current = false;
      const media = streamRef.current;
      streamRef.current = null;
      // With an effect on, stopping the processed track stops the camera behind it.
      if (media && !handedRef.current) media.getTracks().forEach(t => t.stop());
    };
  }, [attempt]);

  // A headset or camera plugged in or out: the lists follow (ondevicechange).
  useEffect(() => {
    if (status !== 'ready') return;
    const devices = navigator.mediaDevices;
    if (!devices?.addEventListener) return;
    const refresh = () => {
      if (!handedRef.current) void listDevices().then(lists => { if (!handedRef.current) showLists(lists); });
    };
    devices.addEventListener('devicechange', refresh);
    return () => devices.removeEventListener('devicechange', refresh);
  }, [status, showLists]);

  // The level bar: a fresh source per stream or mic, since a source keeps the
  // track it was made from. The AudioContext is made once and closed on the way out.
  useEffect(() => {
    if (!stream || !mic || handedRef.current) { setLevel(0); return; }
    const Context = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
    if (!Context || stream.getAudioTracks().length === 0) return;
    const context = contextRef.current ?? (contextRef.current = new Context());
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    let frame = 0;
    const tick = () => {
      analyser.getByteTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128));
      setLevel(Math.round((peak / 128) * 10) / 10);
      frame = requestAnimationFrame(tick);
    };
    if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(tick);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      source.disconnect();
      analyser.disconnect();
    };
  }, [stream, mic, micId]);

  useEffect(() => () => {
    closeContext(contextRef.current);
    contextRef.current = null;
  }, []);

  const setMic = useCallback((on: boolean) => {
    wantRef.current.audio = on;
    streamRef.current?.getAudioTracks().forEach(t => { t.enabled = on; });
    setMicOn(on);
  }, []);

  const setCamera = useCallback((on: boolean) => {
    wantRef.current.video = on;
    streamRef.current?.getVideoTracks().forEach(t => { t.enabled = on; });
    setCameraOn(on);
  }, []);

  // A switch asks for that kind only and swaps the track inside the same
  // stream, so the preview and the hand-off keep one stream object.
  // A camera comes only once it has shown a frame (devices.ts openCamera); `retryOnly` asks for
  // it at 1280x720 straight away.
  const pick = useCallback(async (kind: DeviceKind, deviceId: string, retryOnly = false) => {
    const media = streamRef.current;
    if (!media) return;
    const track = kind === 'video'
      ? await openCamera(deviceId, retryOnly)
      : (await navigator.mediaDevices.getUserMedia({ audio: switchConstraints(kind, deviceId, noiseRef.current) })).getAudioTracks()[0];
    if (!track || streamRef.current !== media || handedRef.current) {
      track?.stop();
      return;
    }
    track.enabled = wantRef.current[kind];
    watch(kind, track);
    rememberDevice(kind, deviceId);
    if (kind === 'audio') {
      for (const old of media.getAudioTracks()) {
        media.removeTrack(old);
        old.stop();
      }
      media.addTrack(track);
      setMicId(deviceId);
      return;
    }
    const oldCamera = cameraRef.current;
    cameraRef.current = track;
    setCameraId(deviceId);
    // With an effect on, the old processed track stays in the stream until the new camera's
    // is ready, so the preview never shows the new camera unprocessed; sync stops the old one.
    if (pipeRef.current || attachingRef.current) { await syncRef.current(); return; }
    showVideo(media, track);
    setVideoKey(n => n + 1);
    oldCamera?.stop();
  }, [watch]);

  lostRef.current = (kind, gone) => {
    if (handedRef.current || !streamRef.current) return;
    void listDevices().then(lists => {
      if (handedRef.current) return;
      showLists(lists);
      const next = fallbackDevice(kind === 'audio' ? lists.mics : lists.cameras, gone, preferredDevice(kind));
      // pick() asks for the device, so a fallback that fails leaves the dead track as it was.
      if (next) pick(kind, next).catch(() => {});
    });
  };
  reopenRef.current = deviceId => pick('video', deviceId, true).catch(() => {});

  const pickSpeaker = useCallback((deviceId: string) => {
    setSpeakerId(deviceId);
    rememberDevice('speaker', deviceId);
  }, []);

  // Brings the stream's video track to the wanted effects: the camera as it is with none on,
  // else a processed track made from the current camera. One run at a time; a toggle or a
  // camera switch made while the engine loads is picked up when it lands. A hand-off while
  // the engine loads gets the camera as it is, and the call puts the effects on from there.
  const sync = useCallback(async () => {
    if (attachingRef.current) return;
    attachingRef.current = true;
    try {
      for (;;) {
        const media = streamRef.current;
        const camera = cameraRef.current;
        if (!media || !camera || handedRef.current) return;
        const want = wantEffectsRef.current;
        const pipe = pipeRef.current;
        const shown = media.getVideoTracks();
        // Every raw camera this run takes out of the stream, other than the current one.
        const retire = (old: Pipeline | null) => {
          for (const t of [...shown, old?.input]) if (t && t !== camera && t !== old?.track) t.stop();
        };
        if (!anyEffect(want)) {
          showVideo(media, camera);
          setVideoKey(n => n + 1);
          pipeRef.current = null;
          pipe?.detach();
          retire(pipe);
          setEffectsShown(want);
          return;
        }
        if (pipe && pipe.input === camera) {
          pipe.update(want);
          setEffectsShown(want);
          return;
        }
        let next: Pipeline;
        try {
          engineRef.current ??= await loadEffects();
          next = await attachEffects(engineRef.current, camera, want);
        } catch {
          // The engine will not load or start: every effect goes off, and the loop shows the camera.
          wantEffectsRef.current = NO_EFFECTS;
          setEffectsShown(NO_EFFECTS);
          continue;
        }
        if (handedRef.current || streamRef.current !== media) { next.detach(); return; }
        // The camera changed while this one loaded: go round again for the new one.
        if (cameraRef.current !== camera) {
          next.detach();
          if (pipeRef.current?.input !== camera) camera.stop();
          continue;
        }
        next.track.enabled = wantRef.current.video;
        pipeRef.current = next;
        showVideo(media, next.track);
        setVideoKey(n => n + 1);
        pipe?.detach();
        retire(pipe);
        // Round again, so a change made while it loaded reaches the new engine.
      }
    } finally {
      attachingRef.current = false;
    }
  }, []);
  syncRef.current = sync;

  // The switches read what the stream carries: an effect reads on only once the processed track
  // is in the stream (or the running engine has it), as blur did before.
  const setEffects = useCallback(async (next: Effects) => {
    if (!streamRef.current || handedRef.current) return;
    wantEffectsRef.current = next;
    await sync();
  }, [sync]);
  // What the call should go on with: the effects asked for, even if the engine is still loading.
  const wantedEffects = useCallback(() => wantEffectsRef.current, []);

  // Reduce background noise: the browser's noise suppression on the live mic track, which the
  // call takes over as it is. A browser that refuses the change keeps the switch where it was.
  const setNoise = useCallback(async (on: boolean) => {
    const track = streamRef.current?.getAudioTracks()[0];
    if (!track || handedRef.current) return;
    try {
      await track.applyConstraints({ ...track.getConstraints(), noiseSuppression: on });
    } catch {
      return;
    }
    noiseRef.current = on;
    setNoiseOn(on);
  }, []);

  const retry = useCallback(() => setAttempt(n => n + 1), []);

  // The camera itself: with an effect on, the stream's video track is the processed one in front of it.
  const liveCamera = useCallback(() => cameraRef.current, []);
  // The processed track's pipeline, which the call goes on updating, or null with no effect on.
  const livePipeline = useCallback(() => pipeRef.current, []);

  // From here the tracks are the call's: the pre-join's teardown leaves them live.
  const handOff = useCallback(() => {
    handedRef.current = true;
    closeContext(contextRef.current);
    contextRef.current = null;
    return streamRef.current;
  }, []);

  return {
    status, stream, mic, camera, setMic, setCamera, cameras, mics, cameraId, micId, pick, level, retry, handOff, liveCamera,
    livePipeline, wantedEffects, canEffects, effects, setEffects, videoKey, noise, setNoise, speakers, speakerId, pickSpeaker,
  };
}
