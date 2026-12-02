'use client';

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { verifyVisionAssets, type AssetCheck } from '../../account/vision-assets';
import { createVisionClient, type VisionClient } from '../../account/vision-client';
import bundlePin from '../../account/vision-bundle-pin.json';
import { POLICY_VERSION } from '../../account/warning-policy';
import manifest from '../../../public/vision/cpu-v1/manifest.json';
import { captureStudyVideo, type CaptureStatus } from './capture';
import { samplePeriodMs, type WarningPresentation } from './trace';

type Versions = Extract<AssetCheck, { state: 'verified' }>['versions'];
type Capture = ReturnType<typeof captureStudyVideo>;
type Study = {
  controller: AbortController;
  client?: VisionClient;
  versions?: Versions;
  source?: string;
  capture?: Capture;
  durationMs?: number;
};

const labels = {
  drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use',
  eating: 'Eating', drinking: 'Drinking',
};

const statusMessages: Record<CaptureStatus, string> = {
  waiting: 'Waiting for the first observation.',
  active: 'Analyzing video on this device.',
  loss: 'Observation lost. Analysis is paused while playback continues.',
  restored: 'View restored. Select Resume to continue analysis.',
  paused: 'Analysis paused. Playback continues.',
  pauseWithoutView: 'Analysis paused. Resume is available when the view is usable.',
};

function release(study: Study | null, video: HTMLVideoElement | null) {
  if (!study) return;
  study.controller.abort();
  study.capture?.stop();
  study.client?.close();
  if (study.source) URL.revokeObjectURL(study.source);
  if (video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
}

export function StudyTrace() {
  const [phase, setPhase] = useState<'setup' | 'initializing' | 'ready' | 'running' | 'complete'>('setup');
  const [sourceReady, setSourceReady] = useState(false);
  const [error, setError] = useState('');
  const [captureStatus, setCaptureStatus] = useState<CaptureStatus>('waiting');
  const [warning, setWarning] = useState<WarningPresentation | null>(null);
  const [trace, setTrace] = useState<object | null>(null);
  const study = useRef<Study | null>(null);
  const player = useRef<HTMLVideoElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const warningRegion = useRef<HTMLElement>(null);

  function clear(message = '') {
    const current = study.current;
    study.current = null;
    release(current, player.current);
    if (picker.current) picker.current.value = '';
    setError(message);
    setSourceReady(false);
    setWarning(null);
    setTrace(null);
    setPhase('setup');
  }

  useEffect(() => {
    const video = player.current;
    return () => {
      const current = study.current;
      study.current = null;
      release(current, video);
    };
  }, []);

  useEffect(() => {
    function interrupt() {
      if (document.visibilityState !== 'visible' && study.current?.capture) {
        clear('Capture stopped when the study tab was hidden. Keep the tab visible during a run.');
      }
    }
    document.addEventListener('visibilitychange', interrupt);
    return () => document.removeEventListener('visibilitychange', interrupt);
  }, []);

  useEffect(() => {
    if (!warning?.warningId) return;
    const run = study.current?.capture;
    let afterRender = 0;
    // The first callback follows the React commit. Allow a paint before sampling media time.
    const beforeRender = requestAnimationFrame(() => {
      afterRender = requestAnimationFrame(() => {
        const bounds = warningRegion.current?.getBoundingClientRect();
        if (run === study.current?.capture && document.visibilityState === 'visible'
          && bounds && bounds.height > 0 && bounds.bottom > 0 && bounds.top < window.innerHeight) {
          run?.markVisible(warning);
        }
      });
    });
    return () => {
      cancelAnimationFrame(beforeRender);
      cancelAnimationFrame(afterRender);
    };
  }, [warning]);

  async function initialize() {
    if (study.current) return;
    const current: Study = { controller: new AbortController() };
    study.current = current;
    setError('');
    setPhase('initializing');
    try {
      const { signal } = current.controller;
      if (typeof HTMLVideoElement.prototype.requestVideoFrameCallback !== 'function') {
        throw new Error('Video frame callbacks are unavailable');
      }
      const result = await verifyVisionAssets(false, signal);
      if (result.state !== 'verified') throw new Error('Bundle verification failed');
      const client = await createVisionClient(result.assets, signal);
      if (study.current !== current || signal.aborted) {
        client.close();
        return;
      }
      current.client = client;
      current.versions = result.versions;
      setPhase('ready');
    } catch {
      if (study.current === current) clear('The shipped CPU bundle could not be verified and initialized.');
    }
  }

  function selectSource(event: ChangeEvent<HTMLInputElement>) {
    const current = study.current;
    const video = player.current;
    if (!current?.client || !video || current.capture) return;
    const file = event.target.files?.[0];
    if (!file) return;
    if (current.source) URL.revokeObjectURL(current.source);
    setSourceReady(false);
    if (!file.size || (file.type && !file.type.startsWith('video/'))) {
      current.source = undefined;
      video.removeAttribute('src');
      video.load();
      event.target.value = '';
      setError('Select a readable video from the approved study store.');
      return;
    }
    setError('');
    current.source = URL.createObjectURL(file);
    video.src = current.source;
    video.load();
  }

  function sourceLoaded() {
    const current = study.current;
    const video = player.current;
    if (!current?.source || !video || current.capture || video.currentSrc !== current.source) return;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    const valid = video.videoWidth > 0 && Number.isFinite(video.duration) && Math.round(video.duration * 1000) > 0;
    setSourceReady(valid);
    setError(valid ? '' : 'Select a video with a known duration and a supported video track.');
  }

  function start() {
    const current = study.current;
    const video = player.current;
    if (!sourceReady || !current?.source || !current.client || !video || current.capture
      || video.currentSrc !== current.source || video.currentTime !== 0 || video.playbackRate !== 1) return;
    if (document.visibilityState !== 'visible') {
      setError('Keep the study tab visible during a run.');
      return;
    }
    current.durationMs = Math.round(video.duration * 1000);
    const capture = captureStudyVideo(video, current.client, { onStatus: setCaptureStatus, onWarning: setWarning });
    current.capture = capture;
    setCaptureStatus('waiting');
    setPhase('running');
    void video.play().catch(() => {
      if (study.current === current) clear('The selected video could not be played.');
    });
  }

  function finish() {
    const current = study.current;
    if (!player.current?.ended || !current?.capture || !current.durationMs || !current.versions) return;
    const result = current.capture.finish(current.durationMs);
    const { model, policy, catalog } = current.versions;
    study.current = null;
    release(current, player.current);
    if (picker.current) picker.current.value = '';
    setWarning(null);
    setSourceReady(false);
    setPhase('complete');
    setTrace({
      captureMethod: 'local-video-current-time-v1',
      samplePeriodMs,
      durationMs: current.durationMs,
      versions: {
        bundle: bundlePin.directory,
        model,
        policy,
        policyImplementation: POLICY_VERSION,
        catalog,
        runtime: `CPU MediaPipe ${manifest.runtimes['@mediapipe/tasks-vision'].version} + ONNX Runtime Web ${manifest.runtimes['onnxruntime-web'].version}`,
      },
      ...result,
    });
  }

  function download() {
    if (!trace) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(trace, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'rafiq-study-trace.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  return <main className="session-workspace">
    <h1>Local study trace</h1>
    <p>Use a video from the approved study store. Playback is muted and only video frames are analyzed. The selected media stays on this device.</p>
    <p>This trace uses playback time and the shared CPU vision and warning policy. Browser scheduling and display timing during playback differ from the reference-device camera procedure.</p>
    {error && <p role="alert">{error}</p>}
    <p role="status">{phase === 'initializing' ? 'Verifying and initializing the shipped CPU bundle…'
      : phase === 'ready' ? sourceReady ? 'Video ready.' : 'Shipped CPU bundle initialized. Select a study video.'
        : phase === 'running' ? statusMessages[captureStatus]
          : phase === 'complete' ? 'Trace ready to download.' : 'Initialize the shipped CPU bundle to begin.'}</p>
    {warning && <section key={warning.warningId} ref={warningRegion} className="live-status" data-warning-level={warning.level}
      role="alert" style={{ position: 'sticky', top: 0, zIndex: 1 }}>
      <p className="warning-cue">{warning.level === 2 ? 'Strong warning' : 'Warning'}</p>
      <p>{warning.behaviors.map((code) => labels[code]).join(' and ')}{warning.kind === 'repeat' ? ' · repeated after cooldown' : ''}</p>
    </section>}
    <div className="profile-actions">
      {phase === 'setup' && <button type="button" onClick={initialize}>Initialize shipped bundle</button>}
      {(phase === 'ready' || phase === 'running') && <label>
        Study video <input type="file" ref={picker} accept="video/*" disabled={phase === 'running'} onChange={selectSource} />
      </label>}
      {phase === 'ready' && <button type="button" disabled={!sourceReady} onClick={start}>Start capture</button>}
      {phase === 'running' && <>
        <button type="button" disabled={captureStatus !== 'active'} onClick={() => study.current?.capture?.pause()}>Pause analysis</button>
        <button type="button" disabled={captureStatus !== 'paused' && captureStatus !== 'restored'} onClick={() => study.current?.capture?.resume()}>Resume</button>
        {warning && <button type="button" onClick={() => study.current?.capture?.acknowledge()}>Acknowledge warning</button>}
      </>}
      {(phase === 'ready' || phase === 'running' || phase === 'initializing') && <button type="button" onClick={() => clear()}>Cancel</button>}
      {trace && <>
        <button type="button" onClick={download}>Download trace</button>
        <button type="button" onClick={() => clear()}>Discard trace</button>
      </>}
    </div>
    <video ref={player} muted playsInline preload="auto" hidden={phase !== 'ready' && phase !== 'running'}
      aria-label="Local study video" style={{ display: phase === 'ready' || phase === 'running' ? 'block' : 'none', maxWidth: '100%' }}
      onLoadedData={sourceLoaded} onDurationChange={sourceLoaded} onEnded={finish}
      onError={() => { if (study.current?.source && player.current?.error) clear('The selected video could not be read.'); }}
      onPause={() => {
        if (study.current?.capture && !player.current?.ended) clear('Capture stopped because video playback was interrupted.');
      }}
      onSeeking={() => { if (study.current?.capture) clear('Capture stopped because playback position changed.'); }}
      onRateChange={() => {
        if (study.current?.capture && player.current?.playbackRate !== 1) clear('Capture stopped because playback speed changed.');
      }} />
  </main>;
}
