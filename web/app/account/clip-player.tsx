'use client';

import Link from 'next/link';
import {
  useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref,
} from 'react';
import { privatePath, privateTitles } from '../account-entry/return';
import { CompactArcLoader, FaceScannerLoader, PenIcon, Skeleton, type PenIconName } from '../pen';
import {
  clipBehaviorLabel, clipLength, clipMoment, clipZone, incidentHref, parseClip, readClipOrigin, rememberClipDeleted,
  type ClipEvidence,
} from './clip-playback-contract';
import { canRetryRead, GateProblem, sessionHref, type GateRequest } from './session-contract';
import { DeleteAction } from './delete-action';
import { clearLocalClips } from './clip-private-store';
import { notifyPrivateAccess } from './private-access';
import { SettingsLayout } from './settings-layout';
import './clip-review.css';

type Playback = 'checking' | 'ready' | 'fetching' | 'retry' | 'terminal' | 'gone';

const secondsLabel = (seconds: number) => clipLength(seconds * 1000);

const unavailableReasons: Record<string, string> = {
  storageLimit: 'A storage limit prevented this video from being kept.',
  revoked: 'Recording consent changed before this video was kept.',
};

function momentLabel(value: string) {
  return Object.values(clipMoment(value)).join(' · ');
}

function Evidence({ label, value, children }: { label: string; value: ReactNode; children: ReactNode }) {
  return <div><p>{label}</p>{value}{children}</div>;
}

function ViewportStatus({ icon, title, children, action }: {
  icon: PenIconName; title: string; children: ReactNode; action?: ReactNode;
}) {
  return <div className="clip-stage">
    <PenIcon name={icon} size={26} />
    <p className="clip-stage-title">{title}</p>
    <p>{children}</p>
    {action}
  </div>;
}

/** Account checks and clip checks share one static loading state (Pen KQfHe). */
export function ClipPlaceholder() {
  return <div className="clip-replay">
    <p role="status" className="sr-only">Checking clip access…</p>
    <div aria-hidden="true" className="clip-replay-placeholder">
      <div className="clip-evidence">{[0, 1, 2, 3].map((column) => <div key={column}><Skeleton /><Skeleton /></div>)}</div>
      <div className="clip-viewport" />
    </div>
  </div>;
}

export function ClipPlayer({ clipId, accountId, authorityId, active, generation, request, media, heading, onUnavailable }: {
  heading: Ref<HTMLHeadingElement>;
  onUnavailable: () => void;
  clipId: string | null;
  accountId: string;
  authorityId: string;
  active: boolean;
  generation: number;
  request: GateRequest;
  media: (path: string, signal: AbortSignal) => Promise<Blob>;
}) {
  const [clip, setClip] = useState<ClipEvidence | null>(null);
  const [phase, setPhase] = useState<Playback>('checking');
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [seekRange, setSeekRange] = useState<{ start: number; end: number } | null>(null);
  const [retryAt, setRetryAt] = useState(0);
  const [online, setOnline] = useState(true);
  const [deleted, setDeleted] = useState(false);
  const [origin, setOrigin] = useState<ReturnType<typeof readClipOrigin>>(null);
  const video = useRef<HTMLVideoElement>(null);
  const unavailableHeading = useRef<HTMLHeadingElement>(null);
  const objectUrl = useRef<string | null>(null);
  const transport = useRef<HTMLButtonElement>(null);
  const scrubbing = useRef(false);
  const confirmingDeletion = useRef(false);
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
    if (next === 'terminal') terminal.current = true;
    scrubbing.current = false;
    setPlaying(false);
    setBuffering(false);
    setPosition(0);
    setDuration(0);
    setSeekRange(null);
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
    } else if (!terminal.current && canRetryRead(error)) {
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
    setDeleted(false);
    setClip(null);
    setPlaying(false);
    setBuffering(false);
    setPosition(0);
    setDuration(0);
    setSeekRange(null);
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
      if (signal.aborted || inFlight || confirmingDeletion.current || !navigator.onLine) return;
      inFlight = true;
      try {
        const result = await metadata(clipPath + '/playback', signal);
        if (signal.aborted || confirmingDeletion.current || !navigator.onLine) return;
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
        if (!signal.aborted && !confirmingDeletion.current) failed(error);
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
  }, [clipPath, clipId, active, accountId, authorityId, generation]);

  useEffect(() => {
    if (phase === 'gone') {
      if (deleted) unavailableHeading.current?.focus();
      else onUnavailable();
    }
  }, [phase, deleted, onUnavailable]);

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
    if (!player || !objectUrl.current || !seekRange) return;
    player.currentTime = Math.min(seekRange.end, Math.max(seekRange.start, time));
    setPosition(player.currentTime);
  }

  function updateMediaRange(player: HTMLVideoElement) {
    const measured = player.duration;
    const total = Number.isFinite(measured) ? Math.min(30, measured) : (current.current?.durationMs ?? 0) / 1000;
    setDuration(total);
    const ranges = player.seekable;
    if (total > 0 && ranges.length) {
      const start = ranges.start(0);
      const end = Math.min(total, ranges.end(ranges.length - 1));
      if (start < end) setSeekRange({ start, end });
    }
  }

  const from = origin?.clipId === clipId ? origin : null;
  const fromIncident = from?.kind === 'incident';
  const backLink = fromIncident
    ? incidentHref(from.sessionId, from.incidentId) : privatePath('clips');
  const checking = !active || phase === 'checking';
  const layout = (content: ReactNode) => <SettingsLayout current="clips" navigation={fromIncident ? 'sessions' : undefined}
    heading={heading} title={checking ? 'Loading clip' : privateTitles.replay}
    beforeHeading={<Link className="review-back" href={backLink} prefetch={false}>
      <PenIcon name="arrow-left" />{fromIncident ? 'Back to incident' : 'Back to clips'}</Link>}>{content}</SettingsLayout>;
  if (checking) return layout(<ClipPlaceholder />);
  if (phase === 'gone' && !deleted) return null;
  if (phase === 'gone') return layout(<section className="clip-replay">
    <h2 ref={unavailableHeading} tabIndex={-1}>Clip deleted</h2>
  </section>);

  const playable = clip?.state === 'available' && phase !== 'terminal';
  const fetching = phase === 'fetching';
  const waiting = fetching ? 'Loading video…' : buffering ? 'Buffering…' : '';
  const status = waiting || (phase === 'retry' ? 'Playback could not load. Try again when connected.'
    : phase === 'terminal' || clip?.state === 'unavailable' ? 'Playback unavailable.'
      : clip?.state === 'pending' ? 'Clip pending.' : '');
  const atEnd = Boolean(seekRange && !playing && position >= seekRange.end - 0.05);
  const total = duration || (clip?.durationMs ?? 0) / 1000;
  const progress = seekRange ? (position - seekRange.start) / (seekRange.end - seekRange.start) * 100 : 0;
  const title = clip ? clipBehaviorLabel(clip.behaviors, ' and ') : '';

  function changePlayback(clicks: number) {
    if (fetching) {
      // The second click of a double-click lands on Cancel in the same place.
      if (clicks < 2) stopPlayback(current.current ? 'ready' : 'retry');
    } else if (playing) video.current?.pause();
    else {
      if (atEnd && seekRange) seek(seekRange.start);
      void play(false);
    }
  }

  return layout(<div className="clip-replay">
    {clip && <section className="clip-evidence" aria-label="Clip evidence">
      <Evidence label="Incident" value={<h2>{title}</h2>}>
        <p>{clip.incidentStartedAt ? momentLabel(clip.incidentStartedAt) + ' · ' + clipZone(clip.incidentStartedAt)
          : clip.incidentEndedAt ? 'Ended ' + momentLabel(clip.incidentEndedAt) + ' · ' + clipZone(clip.incidentEndedAt)
            : 'Incident time unavailable'}</p>
        <Link href={incidentHref(clip.sessionId, clip.incidentId)} prefetch={false}>View incident evidence</Link>
      </Evidence>
      <Evidence label={'Captured · ' + clipZone(clip.capturedAt)} value={<strong>{momentLabel(clip.capturedAt)}</strong>}>
        <p>{secondsLabel(clip.durationMs / 1000)} {clip.truncated ? <>· <span>Available first segment</span></> : 'recorded'}</p>
      </Evidence>
      <Evidence label="Source session" value={<strong>{momentLabel(clip.sessionStartedAt)}</strong>}>
        <Link href={sessionHref('detail', clip.sessionId)} prefetch={false}>View source session</Link>
      </Evidence>
      <Evidence label={clip.state === 'pending' ? 'Queue expires' : 'Expires'} value={<strong>{momentLabel(clip.expiresAt)}</strong>}>
        <p>{clipZone(clip.expiresAt)}</p>
      </Evidence>
    </section>}
    <p className="clip-video-only"><PenIcon name="video" size={19} />Video only</p>
    <div className="clip-viewport" data-waiting={Boolean(waiting) || undefined}>
      {(playable || (fetching && !clip)) && <video ref={video} playsInline preload="none" muted
        aria-label="Incident recording, video only"
        onTimeUpdate={(event) => {
          if (!scrubbing.current) setPosition(event.currentTarget.currentTime);
        }}
        onLoadedMetadata={(event) => updateMediaRange(event.currentTarget)}
        onLoadedData={(event) => updateMediaRange(event.currentTarget)}
        onProgress={(event) => updateMediaRange(event.currentTarget)}
        onWaiting={() => { if (objectUrl.current) setBuffering(true); }}
        onPlaying={() => { setBuffering(false); setPlaying(true); }}
        onPause={() => { setPlaying(false); setBuffering(false); }}
        onEnded={() => { setPlaying(false); setBuffering(false); }}
        onSeeked={() => setBuffering(false)}
        onError={() => { if (objectUrl.current) stopPlayback('terminal'); }} />}
      {phase === 'retry' ? <ViewportStatus icon="video-off" title="Video could not load" action={
        <button type="button" className="clip-button clip-primary" disabled={!online || Boolean(retryAt)} onClick={() => {
          void play(true);
          // Retry gives way to the playback controls, so focus follows them.
          requestAnimationFrame(() => transport.current?.focus());
        }}>Retry playback</button>}>{online ? 'The video transfer was interrupted.' : 'Reconnect to load this video.'}</ViewportStatus>
        : phase === 'terminal' || clip?.state === 'unavailable' ? <ViewportStatus icon="video-off" title="Playback unavailable">
          {unavailableReasons[clip?.unavailableReason ?? ''] ?? 'This video cannot be played.'}</ViewportStatus>
          : clip?.state === 'pending' ? <ViewportStatus icon="clock-3" title="Clip pending">The clip is waiting to upload.</ViewportStatus>
            : waiting ? <div className="clip-loader" aria-hidden="true"><FaceScannerLoader label={waiting} /></div>
              : !duration && <div className="clip-poster"><PenIcon name="video" size={36} /></div>}
    </div>
    {(playable || fetching) && phase !== 'retry' && <div className="clip-controls" aria-label="Playback controls" role="group">
      <button type="button" ref={transport} className={fetching ? 'clip-button' : 'clip-button clip-primary'}
        onClick={(event) => changePlayback(event.detail)}>
        {fetching ? 'Cancel' : playing ? <><PenIcon name="pause" size={18} />Pause</>
          : atEnd ? <><PenIcon name="rotate-ccw" size={18} />Replay</> : <><PenIcon name="play" size={18} />Play</>}</button>
      <div>
        <button type="button" className="clip-button" disabled={!seekRange} onClick={() => seek(position - 5)}>
          <PenIcon name="undo" size={18} />Back 5 seconds</button>
        <button type="button" className="clip-button" disabled={!seekRange} onClick={() => seek(position + 5)}>
          <PenIcon name="redo" size={18} />Forward 5 seconds</button>
      </div>
      <div className="clip-seek">
        <label htmlFor="clip-position">Playback position</label>
        <span>{secondsLabel(position)} / {secondsLabel(total)}</span>
        <input id="clip-position" type="range" min={seekRange?.start ?? 0} max={seekRange?.end ?? 1} step="any"
          value={position} disabled={!seekRange} aria-valuetext={secondsLabel(position) + ' of ' + secondsLabel(total)}
          style={{ '--clip-progress': progress + '%' } as CSSProperties}
          onPointerDown={() => { scrubbing.current = true; }}
          onPointerUp={(event) => {
            scrubbing.current = false;
            seek(event.currentTarget.valueAsNumber);
          }}
          onPointerCancel={() => {
            scrubbing.current = false;
            setPosition(video.current?.currentTime ?? 0);
          }}
          onKeyDown={(event) => {
            const move = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
            if (Object.hasOwn(move, event.key)) {
              event.preventDefault();
              seek(position + move[event.key as keyof typeof move]);
            }
          }}
          onChange={(event) => {
            const value = event.currentTarget.valueAsNumber;
            if (scrubbing.current) setPosition(value);
            else seek(value);
          }} />
      </div>
    </div>}
    <p className={waiting ? 'clip-playback-status' : 'sr-only'} role="status">
      {waiting && <CompactArcLoader decorative />}{status}</p>
    {clip && <div className="clip-secondary"><DeleteAction scope="clip" title="Delete this clip?" onOpen={() => {
      confirmingDeletion.current = true;
      // Playback stops while deletion is confirmed. An unplayable clip stays unplayable afterwards.
      if (!terminal.current) stopPlayback('ready');
    }} onClose={() => { confirmingDeletion.current = false; }}
      submit={async (signal) => { await request(clipPath, signal, 'DELETE'); }}
      check={async (signal) => (await request(clipPath + '/deletion', signal)).state === 'deleted'}
      onDeleted={() => {
        loseAccess();
        setDeleted(true);
        rememberClipDeleted(accountId, fromIncident ? clip.incidentId : undefined);
        try { notifyPrivateAccess({ type: 'clipDeleted', accountId, resourceId: clip.clipId }); } catch { /* optional */ }
        void clearLocalClips(accountId, clip.sessionId, clip.clipId).catch(() => undefined)
          .then(() => window.location.replace(backLink));
      }}>
      <p className="clip-dialog-subject"><strong>{title}</strong>
        <span>{momentLabel(clip.incidentStartedAt ?? clip.capturedAt)} · {clipZone(clip.incidentStartedAt ?? clip.capturedAt)}</span></p>
      <p>This removes replay and access through clip links. Your session and incident record remain. RAFIQ withdraws any hosted report
        that depends on this clip.</p>
    </DeleteAction></div>}
  </div>);
}
