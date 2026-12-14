'use client';

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PenIcon } from '../pen/icons';

export type CameraState = 'unchecked' | 'requesting' | 'checking' | 'ready' | 'denied' | 'busy'
  | 'missing' | 'unavailable' | 'unsupported' | 'unusable';

/** Known reason for an unusable view, when the local image check can identify one. */
export type CameraCause = 'lighting' | 'obstruction';

export type CameraReadiness = { state: CameraState; message: string; cause?: CameraCause };

const messages: Record<CameraState, string> = {
  unchecked: 'Camera is off. Enable it while stationary to check the live view.',
  requesting: 'Waiting for camera permission. Keep this page open and stay stationary.',
  checking: 'Checking camera view…',
  ready: 'Camera view is usable. A face and upper body fit inside the guide.',
  denied: 'Camera permission was denied or the prompt was dismissed. Allow camera access in Chrome site permissions and Windows camera settings, then recheck.',
  busy: 'The built-in camera is busy. Close other camera apps and recheck.',
  missing: 'No usable built-in camera was found. Enable the camera and recheck.',
  unavailable: 'Camera access is unavailable in this browser.',
  unsupported: 'This setup does not support monitoring. Use Windows 11 with a supported Chrome build and a built-in camera, then return here.',
  unusable: 'The preview is too dark, obstructed or small. Improve the view and recheck.',
};

type CameraOptions = {
  fixture?: boolean;
  assessVision?: ((bitmap: ImageBitmap) => Promise<boolean>) | null;
  initialStream?: MediaStream;
};

function supportedCameraSetup() {
  return window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function'
    && typeof window.Worker === 'function' && typeof window.OffscreenCanvas === 'function'
    && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function'
    && typeof HTMLVideoElement.prototype.cancelVideoFrameCallback === 'function'
    && typeof window.createImageBitmap === 'function' && typeof window.WebAssembly === 'object'
    && typeof window.crypto?.subtle?.digest === 'function' && typeof window.indexedDB?.open === 'function';
}

const subscribeToSetup = () => () => {};
const serverSetup = () => true;

function outcome(state: CameraState, message = messages[state], cause?: CameraCause): CameraReadiness {
  return cause ? { state, message, cause } : { state, message };
}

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

async function waitForFrame(video: HTMLVideoElement, signal: AbortSignal) {
  if (signal.aborted || video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, 800);
    video.addEventListener('loadeddata', finish, { once: true });
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function inspectView(video: HTMLVideoElement, stream: MediaStream, signal: AbortSignal,
  assessVision?: CameraOptions['assessVision']): Promise<CameraReadiness> {
  const track = stream.getVideoTracks()[0];
  if (!track || track.readyState !== 'live' || track.muted) {
    return outcome('unavailable', 'The camera stopped supplying a live image. Recheck the camera.');
  }
  await waitForFrame(video, signal);
  signal.throwIfAborted();
  const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
  const width = video.videoWidth || settings.width || 0;
  const height = video.videoHeight || settings.height || 0;
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    return outcome('unusable', 'No live image is available yet. Check that the camera is uncovered and recheck the view.');
  }
  if (width < 640 || height < 480) {
    return outcome('unusable', 'The camera image is too small. Check the built-in camera settings and recheck the view.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 120;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return outcome('unusable');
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
    if (mean < 25) return outcome('unusable', 'The image is too dark. Move into better light and recheck the view.', 'lighting');
    if (mean > 230) return outcome('unusable', 'The image is too bright. Reduce glare and recheck the view.', 'lighting');
    if (deviation < 12) return outcome('unusable', 'The image has too little detail. Uncover the camera and keep your face evenly lit.', 'obstruction');
  } catch {
    return outcome('unusable');
  }

  if (assessVision === null) {
    return outcome('checking', 'Camera connected. The framing check is waiting for monitoring setup.');
  }
  if (!assessVision) return outcome('ready');

  const bitmap = await createImageBitmap(video);
  if (signal.aborted) {
    bitmap.close();
    signal.throwIfAborted();
  }
  return await assessVision(bitmap)
    ? outcome('ready', 'Camera view is usable. Your face fits inside the guide. Keep your upper body visible.')
    : outcome('unusable', 'Position your face inside the guide and keep your upper body in view, then recheck the view.');
}

export function useCameraReadiness(preferredDeviceId?: string | null, { fixture, assessVision, initialStream }: CameraOptions = {}) {
  const [readiness, setReadiness] = useState<CameraReadiness>(outcome('unchecked'));
  const [preview, setPreview] = useState<MediaStream | null>(null);
  const [checkAttempt, setCheckAttempt] = useState(0);
  const stream = useRef<MediaStream | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const mounted = useRef(true);
  const busy = useRef(false);
  const generation = useRef(0);
  const trackEvents = useRef<AbortController | null>(null);
  const assessment = useRef<AbortController | null>(null);
  const checkMute = fixture === false || assessVision !== undefined;
  const hasMonitoringCapabilities = useSyncExternalStore(subscribeToSetup, supportedCameraSetup, serverSetup);
  const unsupported = fixture === false && !hasMonitoringCapabilities;

  const detach = useCallback(() => {
    generation.current += 1;
    trackEvents.current?.abort();
    assessment.current?.abort();
    const detached = stream.current;
    stream.current = null;
    if (video.current) video.current.srcObject = null;
    busy.current = false;
    return detached;
  }, []);

  const release = useCallback(() => {
    for (const track of detach()?.getTracks() ?? []) track.stop();
  }, [detach]);

  const stop = useCallback(() => {
    release();
    setPreview(null);
    setReadiness(outcome('unchecked'));
  }, [release]);

  const takeStream = useCallback(() => {
    const current = stream.current;
    const track = current?.getVideoTracks()[0];
    if (!track || track.readyState !== 'live' || track.muted) return null;
    const transferred = detach();
    setPreview(null);
    setReadiness(outcome('unchecked'));
    return transferred;
  }, [detach]);

  const attach = useCallback((acquired: MediaStream, currentGeneration: number) => {
    const stale = () => !mounted.current || generation.current !== currentGeneration || stream.current !== acquired;
    const { signal } = trackEvents.current = new AbortController();
    stream.current = acquired;
    for (const track of acquired.getVideoTracks()) {
      track.addEventListener('ended', () => {
        if (stale()) return;
        release();
        setPreview(null);
        setReadiness(outcome('unavailable', 'The camera disconnected. Reconnect the built-in camera and recheck.'));
      }, { once: true, signal });
      if (checkMute) track.addEventListener('mute', () => {
        if (stale()) return;
        assessment.current?.abort();
        setReadiness(outcome('unavailable', 'The live camera image is unavailable. Restore the camera and recheck the view.'));
      }, { signal });
    }
    if (video.current) {
      video.current.srcObject = acquired;
      void video.current.play().catch(() => undefined);
    }
    setReadiness(outcome('checking'));
    setPreview(acquired);
  }, [checkMute, release]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      release();
    };
  }, [release]);

  useLayoutEffect(() => {
    if (initialStream?.getVideoTracks().some((track) => track.readyState === 'live') && !stream.current) {
      attach(initialStream, ++generation.current);
    }
  }, [attach, initialStream]);

  useEffect(() => {
    const element = video.current;
    if (!preview || !element) return;
    const controller = new AbortController();
    assessment.current = controller;
    const current = () => !controller.signal.aborted && stream.current === preview;
    const fail = () => {
      if (current()) setReadiness(outcome('unusable', 'The framing check couldn’t finish. Recheck the camera view.'));
    };
    void inspectView(element, preview, controller.signal, assessVision).then((view) => {
      if (current()) setReadiness(view);
    }, fail);
    return () => controller.abort();
  }, [preview, checkAttempt, assessVision]);

  async function enable() {
    if (busy.current || stream.current) return;
    if (fixture === false && !supportedCameraSetup()) {
      setReadiness(outcome('unsupported'));
      return;
    }
    const currentGeneration = ++generation.current;
    const stale = () => !mounted.current || generation.current !== currentGeneration;
    busy.current = true;
    setReadiness(outcome('requesting'));
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new TypeError('MediaDevices.getUserMedia is unavailable');
      }
      const available = !preferredDeviceId || await savedDeviceAvailable(preferredDeviceId);
      if (stale()) return;
      if (!available) {
        setReadiness(outcome('missing', 'The saved camera is unavailable. Reconnect it or choose Automatic in Monitoring settings, then recheck.'));
        return;
      }
      const videoConstraints: MediaTrackConstraints = preferredDeviceId
        ? { deviceId: { exact: preferredDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 720 } };
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
      if (stale()) {
        for (const track of acquired.getTracks()) track.stop();
        return;
      }
      attach(acquired, currentGeneration);
    } catch (error) {
      if (!stale()) setReadiness(outcome(cameraFailure(error)));
    } finally {
      if (generation.current === currentGeneration) busy.current = false;
    }
  }

  function recheck() {
    if (busy.current) return;
    if ((fixture !== undefined || assessVision !== undefined)
      && stream.current?.getVideoTracks().some((track) => track.readyState === 'live')) {
      assessment.current?.abort();
      setReadiness(outcome('checking'));
      setCheckAttempt((attempt) => attempt + 1);
      return;
    }
    if (stream.current) stop();
    return enable();
  }

  const validateBeforeStart = useCallback(async (signal: AbortSignal) => {
    const current = stream.current;
    if (!current || !video.current) return false;
    const result = await inspectView(video.current, current, signal, assessVision);
    if (signal.aborted || stream.current !== current) return false;
    setReadiness(result);
    const track = current.getVideoTracks()[0];
    return result.state === 'ready' && track?.readyState === 'live' && !track.muted;
  }, [assessVision]);

  return {
    readiness: unsupported ? unsupportedReadiness : readiness, videoRef: video, enable, recheck, stop, takeStream, validateBeforeStart,
  };
}

const unsupportedReadiness = outcome('unsupported');

export function CameraPreview({ preferredDeviceId, onChange, registerStop, registerTakeStream, registerVideo, registerValidation, setup,
  fixture, assessVision, initialStream, disabled = false }: {
  preferredDeviceId?: string | null;
  onChange: (value: CameraReadiness) => void;
  registerStop?: (stop: () => void) => void;
  /** The receiver owns and stops a stream detached by this callback. */
  registerTakeStream?: (take: () => MediaStream | null) => void;
  registerVideo?: (video: HTMLVideoElement | null) => void;
  registerValidation?: (validate: (signal: AbortSignal) => Promise<boolean>) => void;
  disabled?: boolean;
  /** D02 setup keeps its actions in place. D03 shows them only when the view needs attention. */
  setup?: boolean;
} & CameraOptions) {
  const { readiness: view, videoRef, enable, recheck, stop, takeStream, validateBeforeStart } = useCameraReadiness(preferredDeviceId, {
    fixture, assessVision, initialStream,
  });
  const notify = useEffectEvent((value: CameraReadiness) => onChange(value));
  const register = useEffectEvent((value: () => void) => registerStop?.(value));
  const registerTake = useEffectEvent((take: () => MediaStream | null) => registerTakeStream?.(take));
  const registerElement = useEffectEvent((element: HTMLVideoElement | null) => registerVideo?.(element));
  const registerCheck = useEffectEvent((validate: typeof validateBeforeStart) => registerValidation?.(validate));
  useLayoutEffect(() => {
    notify(view);
  }, [view]);
  useLayoutEffect(() => {
    registerCheck(validateBeforeStart);
  }, [validateBeforeStart]);
  useLayoutEffect(() => {
    register(stop);
    registerTake(takeStream);
    registerElement(videoRef.current);
    return () => registerElement(null);
  }, [stop, takeStream, videoRef]);

  const requesting = view.state === 'requesting';
  const checking = view.state === 'checking';
  const ready = view.state === 'ready';
  const unsupported = view.state === 'unsupported';
  const stateText = useRef<HTMLParagraphElement>(null);
  const usedAction = useRef(false);
  useLayoutEffect(() => {
    // The used action leaves once the view is ready, so keep the keyboard position on its result.
    if (!ready || !usedAction.current) return;
    usedAction.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      stateText.current?.focus({ preventScroll: true });
    }
  }, [ready]);

  if (!setup) {
    const live = ready || checking || view.state === 'unusable';
    return <section className="monitor-card monitor-camera" aria-labelledby="camera-view-heading">
      <h2 id="camera-view-heading" className="monitor-label" aria-label="Camera view">
        <PenIcon name="video" size={19} />Camera preview</h2>
      <div className="camera-frame" data-state={view.state}>
        <video ref={videoRef} muted playsInline autoPlay aria-label="Live camera preview" />
        {live ? <div className="monitor-guide" aria-hidden="true"><span /><span /><span /><span /></div>
          : <p className="monitor-camera-off" aria-hidden="true"><PenIcon name="video-off" size={28} />
            {view.state === 'unchecked' || requesting ? 'Camera off' : 'Camera unavailable'}</p>}
      </div>
      <p ref={stateText} id="camera-view-state" className="monitor-camera-state" role="status" tabIndex={-1}>{view.message}</p>
      <p className="monitor-detail">Live preview stays on this device</p>
      {!ready && <div className="monitor-actions" onClick={() => { usedAction.current = true; }}>
        {!live && <button className="monitor-button" type="button" aria-disabled={disabled || requesting || unsupported}
          onClick={() => { if (!disabled && !unsupported) void enable(); }}>Enable camera</button>}
        <button className="monitor-button" type="button" aria-disabled={disabled || requesting || unsupported || checking}
          onClick={() => { if (!disabled && !unsupported && !checking) void recheck(); }}>Recheck view</button>
      </div>}
    </section>;
  }

  return <section className="camera-section" aria-labelledby="camera-view-heading">
    <h2 id="camera-view-heading" aria-label="Camera view">Camera preview</h2>
    <div className="camera-frame" data-state={view.state}>
      <video ref={videoRef} muted playsInline autoPlay aria-label="Live camera preview" />
      <div className="camera-guide" aria-hidden="true">
        <span className="camera-guide-face" />
        <span className="camera-guide-shoulders" />
      </div>
    </div>
    <p id="camera-view-state" className="camera-state" role="status">{view.message}</p>
    <p>Sit so your face and upper body are visible. Keep your face evenly lit.</p>
    <div className="session-actions">
      <button className="entry-action" type="button" aria-disabled={disabled || requesting || ready || unsupported || checking}
        onClick={() => { if (!disabled && !unsupported) void enable(); }}>Enable camera</button>
      <button className="entry-action entry-secondary" type="button" aria-disabled={disabled || requesting || unsupported || checking}
        onClick={() => { if (!disabled && !unsupported && !checking) void recheck(); }}>Recheck view</button>
    </div>
    <p className="preview-privacy">Live preview stays on this device</p>
  </section>;
}
