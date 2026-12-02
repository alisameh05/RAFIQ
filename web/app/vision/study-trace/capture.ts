import { observeCamera, type VisionClient } from '../../account/vision-client';
import { createWarningPolicy, LIVE_OBSERVATION_TIMING } from '../../account/warning-policy';
import { createStudyTimeline, presentWarning, samplePeriodMs, type WarningPresentation } from './trace';

export type CaptureStatus = 'waiting' | 'active' | 'loss' | 'restored' | 'paused' | 'pauseWithoutView';

export function captureStudyVideo(video: HTMLVideoElement, client: VisionClient, callbacks: {
  onStatus: (status: CaptureStatus) => void;
  onWarning: (warning: WarningPresentation | null) => void;
}) {
  const policy = createWarningPolicy(undefined, LIVE_OBSERVATION_TIMING);
  const timeline = createStudyTimeline();
  const clock = () => Math.max(0, Math.round(video.currentTime * 1000));
  let generation = 0;
  let frameId = 0;
  let lastFrameMs = -1;
  let stopped = false;
  let forcedLoss = false;
  let deliberate = false;
  let currentViewUsable = false;
  let status: CaptureStatus = 'waiting';
  let warning: WarningPresentation | null = null;

  function updateStatus(next: CaptureStatus) {
    if (next !== status) {
      status = next;
      callbacks.onStatus(next);
    }
  }

  function updateWarning(events: Parameters<typeof presentWarning>[1]) {
    const next = presentWarning(policy.snapshot(), events, warning);
    if (next !== warning) {
      warning = next;
      callbacks.onWarning(next);
    }
  }

  function recordMissingFrames(atMs: number) {
    if (lastFrameMs >= 0 && atMs - lastFrameMs > LIVE_OBSERVATION_TIMING.maxContinuousGapMs
      && !deliberate && !policy.snapshot().paused) {
      const firstMissingSample = (Math.floor(lastFrameMs / samplePeriodMs) + 1) * samplePeriodMs;
      timeline.record(firstMissingSample, 'observationLoss');
    }
  }

  const stopObservation = observeCamera(video, client, {
    clock,
    generation: () => generation,
    onObservation(frame, cues) {
      if (stopped || video.ended || frame.capturedAtMs <= lastFrameMs) return;
      recordMissingFrames(frame.capturedAtMs);
      lastFrameMs = frame.capturedAtMs;
      currentViewUsable = cues.feedUsable;
      if (deliberate) {
        updateStatus(currentViewUsable ? 'paused' : 'pauseWithoutView');
        return;
      }

      if (forcedLoss && cues.feedUsable) {
        policy.restoreObservation(frame.capturedAtMs);
        forcedLoss = false;
      }
      const events = policy.ingest({ ...frame, frameId: ++frameId, cues });
      const snapshot = policy.snapshot();
      if (events.some((event) => event.type === 'loss')) generation += 1;
      timeline.record(frame.capturedAtMs, snapshot.paused ? 'observationLoss' : 'usable', cues);
      updateStatus(snapshot.paused ? snapshot.viewUsable ? 'restored' : 'loss' : 'active');
      updateWarning(events);
    },
    onLoss() {
      if (stopped || video.ended) return;
      currentViewUsable = false;
      if (deliberate) {
        updateStatus('pauseWithoutView');
        return;
      }
      if (forcedLoss) return;
      forcedLoss = true;
      const atMs = clock();
      recordMissingFrames(atMs);
      const events = policy.forceObservationLoss(atMs);
      generation += 1;
      timeline.record(atMs, 'observationLoss');
      updateStatus('loss');
      updateWarning(events);
    },
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    generation += 1;
    stopObservation();
  }

  return {
    pause() {
      if (stopped || !currentViewUsable || status !== 'active') return;
      const atMs = clock();
      const events = policy.pause('deliberate', atMs);
      if (!events.length) return;
      deliberate = true;
      generation += 1;
      timeline.record(atMs, 'deliberatePause');
      updateStatus('paused');
      updateWarning(events);
    },
    resume() {
      if (stopped || !currentViewUsable || (status !== 'restored' && status !== 'paused')) return;
      const atMs = clock();
      const events = policy.resume(atMs);
      if (!events.length) return;
      deliberate = false;
      generation += 1;
      timeline.record(atMs, 'usable');
      updateStatus('active');
      updateWarning(events);
    },
    acknowledge() {
      const incident = policy.snapshot().activeIncident;
      if (!stopped && incident && warning) policy.acknowledge(incident.id, clock());
    },
    markVisible(presentation: WarningPresentation) {
      if (!stopped && !video.paused && warning === presentation) timeline.visible(presentation, clock());
    },
    stop,
    finish(durationMs: number) {
      stop();
      return timeline.finish(durationMs);
    },
  };
}
