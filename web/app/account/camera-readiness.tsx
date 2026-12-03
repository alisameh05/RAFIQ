'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';

export type CameraState = 'unchecked' | 'requesting' | 'ready' | 'denied' | 'busy'
  | 'missing' | 'unavailable' | 'unsupported' | 'unusable';

export type CameraReadiness = { state: CameraState; message: string };

const messages: Record<CameraState, string> = {
  unchecked: 'Camera is off. Enable it while stationary to check the live view.',
  requesting: 'Waiting for camera permission. Keep this page open and stay stationary.',
  ready: 'Camera view is usable. A face and upper body fit inside the guide.',
  denied: 'Camera permission was denied. Allow camera access in Chrome site permissions and Windows camera settings, then recheck.',
  busy: 'The built-in camera is busy. Close other camera apps and recheck.',
  missing: 'No usable built-in camera was found. Enable the camera and recheck.',
  unavailable: 'Camera access is unavailable in this browser.',
  unsupported: 'This setup does not support monitoring. Use Windows 11 with a supported Chrome build and a built-in camera, then return here.',
  unusable: 'The preview is too dark, obstructed or small. Improve the view and recheck.',
};

function cameraFailure(error: unknown): CameraState {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return 'denied';
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') return 'missing';
    if (error.name === 'NotReadableError' || error.name === 'AbortError') return 'busy';
  }
  if (error instanceof TypeError) return 'unsupported';
  return 'unavailable';
}

async function savedDeviceAvailable(deviceId: string) {
  const devicesApi = navigator.mediaDevices;
  if (!devicesApi || typeof devicesApi.enumerateDevices !== 'function') return true;
  try {
    const devices = await devicesApi.enumerateDevices();
    return devices.some((device) => device.kind === 'videoinput' && device.deviceId === deviceId);
  } catch {
    return true;
  }
}

async function waitForFrame(video: HTMLVideoElement | null) {
  if (!video || video.videoWidth > 0) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, 800);
    video.addEventListener('loadeddata', finish, { once: true });
  });
}

async function inspectView(video: HTMLVideoElement | null, stream: MediaStream): Promise<CameraState> {
  const track = stream.getVideoTracks()[0];
  if (!track || track.readyState !== 'live') return 'unavailable';
  await waitForFrame(video);
  const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
  const width = video?.videoWidth || settings.width || 0;
  const height = video?.videoHeight || settings.height || 0;
  if (width < 640 || height < 480) return 'unusable';
  if (!video) return 'unusable';
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 120;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return 'unusable';
  try {
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let total = 0;
    let squares = 0;
    const count = pixels.length / 4;
    for (let index = 0; index < pixels.length; index += 4) {
      const luminance = 0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2];
      total += luminance;
      squares += luminance * luminance;
    }
    const mean = total / count;
    const deviation = Math.sqrt(Math.max(0, squares / count - mean * mean));
    if (mean < 25 || mean > 230 || deviation < 12) return 'unusable';
    return 'ready';
  } catch {
    return 'unusable';
  }
}

export function useCameraReadiness(preferredDeviceId?: string | null) {
  const [readiness, setReadiness] = useState<CameraReadiness>({ state: 'unchecked', message: messages.unchecked });
  const stream = useRef<MediaStream | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const mounted = useRef(true);
  const busy = useRef(false);
  const generation = useRef(0);

  const stop = useCallback(() => {
    generation.current += 1;
    if (stream.current) {
      for (const track of stream.current.getTracks()) track.stop();
      stream.current = null;
    }
    if (video.current) video.current.srcObject = null;
    busy.current = false;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stop();
    };
  }, [stop]);

  async function enable() {
    if (busy.current || stream.current) return;
    const currentGeneration = ++generation.current;
    busy.current = true;
    setReadiness({ state: 'requesting', message: messages.requesting });
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new TypeError('MediaDevices.getUserMedia is unavailable');
      }
      if (preferredDeviceId && !await savedDeviceAvailable(preferredDeviceId)) {
        if (mounted.current && generation.current === currentGeneration) {
          setReadiness({ state: 'missing', message: messages.missing });
        }
        return;
      }
      const videoConstraints: MediaTrackConstraints = preferredDeviceId
        ? { deviceId: { exact: preferredDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 720 } };
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
      const stale = () => !mounted.current || generation.current !== currentGeneration;
      if (stale()) {
        for (const track of acquired.getTracks()) track.stop();
        return;
      }
      stream.current = acquired;
      for (const track of acquired.getVideoTracks()) {
        track.addEventListener('ended', () => {
          if (stale() || stream.current !== acquired) return;
          setReadiness({ state: 'unavailable', message: messages.unavailable });
        }, { once: true });
      }
      if (video.current) {
        video.current.srcObject = acquired;
        await video.current.play().catch(() => undefined);
      }
      const state = await inspectView(video.current, acquired);
      if (!stale() && stream.current === acquired) {
        setReadiness({ state, message: messages[state] });
      }
    } catch (error) {
      if (mounted.current && generation.current === currentGeneration) {
        const state = cameraFailure(error);
        setReadiness({ state, message: messages[state] });
      }
    } finally {
      if (generation.current === currentGeneration) busy.current = false;
    }
  }

  function recheck() {
    stop();
    setReadiness({ state: 'unchecked', message: messages.unchecked });
    return enable();
  }

  return { readiness, videoRef: video, streamRef: stream, enable, recheck, stop };
}

export function CameraPreview({ preferredDeviceId, onChange, registerStop, registerStream }: {
  preferredDeviceId?: string | null;
  onChange: (value: CameraReadiness) => void;
  registerStop?: (stop: () => void) => void;
  registerStream?: (stream: MediaStream | null) => void;
}) {
  const { readiness: view, videoRef, streamRef, enable, recheck, stop } = useCameraReadiness(preferredDeviceId);
  const notify = useEffectEvent((value: CameraReadiness) => onChange(value));
  const register = useEffectEvent((value: () => void) => registerStop?.(value));
  const registerMedia = useEffectEvent((value: MediaStream | null) => registerStream?.(value));
  useEffect(() => {
    notify(view);
  }, [view]);
  useEffect(() => {
    register(stop);
  }, [stop]);
  useEffect(() => {
    registerMedia(streamRef.current);
  }, [view, streamRef]);

  const requesting = view.state === 'requesting';
  const ready = view.state === 'ready';
  return <section className="camera-section" aria-labelledby="camera-view-heading">
    <h2 id="camera-view-heading">Camera view</h2>
    <div className="camera-frame" data-state={view.state}>
      <video ref={videoRef} muted playsInline autoPlay aria-label="Live camera preview" />
      <div className="camera-guide" aria-hidden="true">
        <span className="camera-guide-face" />
        <span className="camera-guide-shoulders" />
      </div>
    </div>
    <p id="camera-view-state" className="camera-state" role="status">{view.message}</p>
    <div className="session-actions">
      <button className="entry-action" type="button" aria-disabled={requesting || ready}
        onClick={() => void enable()}>Enable camera</button>
      <button className="entry-action entry-secondary" type="button" aria-disabled={requesting}
        onClick={() => void recheck()}>Recheck view</button>
    </div>
  </section>;
}
