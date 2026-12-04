'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { clipBehaviors, clipDate, incidentHref, parseClip, readClipOrigin, type ClipEvidence } from './clip-playback-contract';
import { canRetryRead, GateProblem, type GateRequest } from './session-contract';

type Playback = 'checking' | 'ready' | 'fetching' | 'retry' | 'terminal' | 'gone';

function secondsLabel(seconds: number) {
  const elapsed = Math.floor(seconds);
  return Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0');
}

export function ClipPlayer({ clipId, accountId, authorityId, active, request, media }: {
  clipId: string | null;
  accountId: string;
  authorityId: string;
  active: boolean;
  request: GateRequest;
  media: (path: string, signal: AbortSignal) => Promise<Blob>;
}) {
  const [clip, setClip] = useState<ClipEvidence | null>(null);
  const [phase, setPhase] = useState<Playback>('checking');
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [retryAt, setRetryAt] = useState(0);
  const [online, setOnline] = useState(true);
  const [origin, setOrigin] = useState<ReturnType<typeof readClipOrigin>>(null);
  const video = useRef<HTMLVideoElement>(null);
  const unavailableHeading = useRef<HTMLHeadingElement>(null);
  const objectUrl = useRef<string | null>(null);
  const scope = useRef<AbortController | null>(null);
  const transfer = useRef<AbortController | null>(null);
  const current = useRef<ClipEvidence | null>(null);
  const terminal = useRef(false);
  const metadata = useEffectEvent((path: string, signal: AbortSignal) => request(path, signal));
  const clipPath = '/clips/' + clipId;

  function clearMedia() {
    transfer.current?.abort();
    transfer.current = null;
    const previousUrl = objectUrl.current;
    objectUrl.current = null;
    const player = video.current;
    if (previousUrl) {
      player?.pause();
      player?.removeAttribute('src');
      player?.load();
      URL.revokeObjectURL(previousUrl);
    }
  }

  function stopPlayback(next: Playback) {
    clearMedia();
    setPlaying(false);
    setBuffering(false);
    setPosition(0);
    setDuration(0);
    setPhase(next);
  }

  function loseAccess() {
    current.current = null;
    terminal.current = true;
    scope.current?.abort();
    stopPlayback('gone');
    setClip(null);
  }

  function failed(error: unknown) {
    const status = error instanceof GateProblem ? error.status : undefined;
    if (status === 401 || status === 403 || status === 404 || status === 410) {
      loseAccess();
    } else if (canRetryRead(error)) {
      setRetryAt(error instanceof GateProblem ? error.retryAt : 0);
      stopPlayback('retry');
    } else {
      stopPlayback('terminal');
    }
  }

  function acceptMetadata(data: Record<string, unknown>) {
    const next = parseClip(data);
    if (next.clipId !== clipId || Date.parse(next.expiresAt) <= Date.now()) {
      loseAccess();
      return null;
    }
    const prior = current.current;
    // The identifier and publication metadata stay immutable while a video is in memory.
    if (prior?.state === 'available' && (prior.incidentId !== next.incidentId
      || prior.sessionId !== next.sessionId || prior.byteLength !== next.byteLength)) {
      loseAccess();
      return null;
    }
    current.current = next;
    setClip(next);
    if (next.state !== 'available') stopPlayback('ready');
    return next;
  }

  const resetForVisit = useEffectEvent(() => {
    clearMedia();
    current.current = null;
    terminal.current = false;
    setOrigin(readClipOrigin(accountId, authorityId));
    setClip(null);
    setPlaying(false);
    setBuffering(false);
    setPosition(0);
    setDuration(0);
    setRetryAt(0);
    setPhase('checking');
    setOnline(navigator.onLine);
  });

  useLayoutEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    scope.current = controller;
    const signal = controller.signal;
    let expiryTimer = 0;
    let inFlight = false;
    // Clear playback context before painting a reauthorized visit.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    resetForVisit();

    async function check(first = false) {
      if (signal.aborted || inFlight || !navigator.onLine) return;
      inFlight = true;
      try {
        const result = await metadata(clipPath + '/playback', signal);
        if (signal.aborted || !navigator.onLine) return;
        const next = acceptMetadata(result);
        if (next) {
          window.clearTimeout(expiryTimer);
          expiryTimer = window.setTimeout(loseAccess, Math.max(0, Date.parse(next.expiresAt) - Date.now()));
          if (first) {
            setPhase('ready');
            setRetryAt(0);
          }
        }
      } catch (error) {
        if (!signal.aborted) failed(error);
      } finally {
        inFlight = false;
      }
    }

    const hide = () => {
      controller.abort();
      clearMedia();
    };
    const offline = () => {
      setOnline(false);
      if (!terminal.current) stopPlayback('retry');
    };
    const reconnected = () => {
      setOnline(true);
      void check();
    };
    const visibility = () => { if (document.hidden) hide(); };
    if (!clipId) loseAccess();
    else if (navigator.onLine) void check(true);
    else stopPlayback('retry');
    const timer = window.setInterval(() => void check(), 10_000);
    window.addEventListener('offline', offline);
    window.addEventListener('online', reconnected);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      hide();
      window.clearInterval(timer);
      window.clearTimeout(expiryTimer);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', reconnected);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', visibility);
      if (scope.current === controller) scope.current = null;
    };
    // Each effect owns the read, timer and object URL for this visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipPath, clipId, active, accountId, authorityId]);

  useEffect(() => {
    if (phase === 'gone') unavailableHeading.current?.focus();
  }, [phase]);

  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setTimeout(() => setRetryAt(0), Math.min(2_147_483_647, Math.max(0, retryAt - Date.now())));
    return () => window.clearTimeout(timer);
  }, [retryAt]);

  async function play(revalidate: boolean) {
    const parent = scope.current;
    if (!parent || parent.signal.aborted || transfer.current || terminal.current || !online || retryAt) return;
    const player = video.current;
    if (!revalidate && player && objectUrl.current) {
      try {
        if (player.ended) player.currentTime = 0;
        await player.play();
      } catch (error) {
        if (!parent.signal.aborted) failed(error);
      }
      return;
    }
    const controller = new AbortController();
    transfer.current = controller;
    const signal = AbortSignal.any([controller.signal, parent.signal]);
    setPhase('fetching');
    try {
      const authorized = revalidate ? acceptMetadata(await request(clipPath + '/playback', signal)) : current.current;
      signal.throwIfAborted();
      if (!authorized) {
        if (!terminal.current) setPhase('ready');
        return;
      }
      if (authorized.state !== 'available') {
        setPhase('ready');
        return;
      }
      if (Date.parse(authorized.expiresAt) <= Date.now()) {
        loseAccess();
        return;
      }
      const bytes = await media(clipPath + '/content', signal);
      signal.throwIfAborted();
      if (Date.parse(authorized.expiresAt) <= Date.now()) {
        loseAccess();
        return;
      }
      if (bytes.size !== authorized.byteLength || !video.current) {
        stopPlayback('terminal');
        return;
      }
      objectUrl.current = URL.createObjectURL(bytes);
      video.current.src = objectUrl.current;
      setPhase('ready');
      await video.current.play();
    } catch (error) {
      if (!signal.aborted) failed(error);
    } finally {
      if (transfer.current === controller) transfer.current = null;
    }
  }

  function seek(time: number) {
    const player = video.current;
    if (!player || !objectUrl.current || !duration) return;
    player.currentTime = Math.min(duration, Math.max(0, time));
    setPosition(player.currentTime);
  }

  const from = origin?.clipId === clipId ? origin : null;
  const fromIncident = from?.kind === 'incident';
  const backLink = fromIncident
    ? incidentHref(from.sessionId, from.incidentId) : privatePath('clips');
  const back = <Link href={backLink} prefetch={false}>{fromIncident ? 'Back to incident' : 'Back to Clips'}</Link>;
  if (!active || phase === 'checking') return <p role="status">Checking clip access…</p>;
  if (phase === 'gone') return <section>
    <h2 ref={unavailableHeading} tabIndex={-1}>This item is unavailable.</h2>
    {back}
  </section>;

  const playable = clip?.state === 'available' && phase !== 'terminal';
  const status = phase === 'retry' ? 'Playback could not load. Try again when connected.'
    : phase === 'terminal' || clip?.state === 'unavailable' ? 'Playback unavailable.'
      : clip?.state === 'pending' ? 'Clip pending.'
        : phase === 'fetching' ? 'Loading video…' : buffering ? 'Buffering…' : '';
  return <section className="clip-replay">
    {back}
    {clip && <div>
      <h2>{clip.behaviors.map((behavior) => clipBehaviors[behavior]).join(' and ') || 'Recorded clip'}</h2>
      {clip.incidentStartedAt ? <p>Incident at {clipDate(clip.incidentStartedAt)}</p>
        : clip.incidentEndedAt ? <p>Incident ended at {clipDate(clip.incidentEndedAt)}</p> : <p>Incident time unavailable</p>}
      <p>Captured {clipDate(clip.capturedAt)} · {secondsLabel(clip.durationMs / 1000)} · {clip.state === 'pending' ? 'Queue expires' : 'Expires'} {clipDate(clip.expiresAt)}</p>
      {clip.truncated && <p>Available first segment</p>}
      <Link href={incidentHref(clip.sessionId, clip.incidentId)} prefetch={false}>View incident evidence</Link>
    </div>}
    <p className="clip-playback-status" role="status">{status}</p>
    {(playable || (phase === 'fetching' && !clip)) && <video ref={video} playsInline preload="none" muted
      aria-label="Silent incident recording"
      onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
      onLoadedMetadata={(event) => {
        const measured = event.currentTarget.duration;
        setDuration(Number.isFinite(measured) ? Math.min(30, measured) : (current.current?.durationMs ?? 0) / 1000);
      }}
      onWaiting={() => { if (objectUrl.current) setBuffering(true); }}
      onPlaying={() => { setBuffering(false); setPlaying(true); }}
      onPause={() => { setPlaying(false); setBuffering(false); }}
      onEnded={() => { setPlaying(false); setBuffering(false); }}
      onSeeked={() => setBuffering(false)}
      onError={() => { if (objectUrl.current) stopPlayback('terminal'); }} />}
    {playable && phase !== 'retry' && <div className="clip-controls" aria-label="Playback controls" role="group">
      <button type="button" aria-disabled={phase === 'fetching'} onClick={() => {
        if (playing) video.current?.pause();
        else void play(false);
      }}>{playing ? 'Pause' : 'Play'}</button>
      <button type="button" aria-disabled={!duration} onClick={() => {
        if (duration) { seek(0); void play(false); }
      }}>Replay</button>
      <button type="button" disabled={!duration} onClick={() => seek(position - 5)}>Back 5 seconds</button>
      <button type="button" disabled={!duration} onClick={() => seek(position + 5)}>Forward 5 seconds</button>
      <label>Playback position <input type="range" min={0} max={duration || 1} step="any" value={position}
        disabled={!duration} aria-valuetext={secondsLabel(position) + ' of ' + secondsLabel(duration)}
        onChange={(event) => seek(event.currentTarget.valueAsNumber)} /></label>
      <span>{secondsLabel(position)} / {secondsLabel(duration || (clip?.durationMs ?? 0) / 1000)}</span>
    </div>}
    {phase === 'retry' && <button type="button" disabled={!online || Boolean(retryAt)} onClick={() => void play(true)}>
      Retry playback
    </button>}
  </section>;
}
