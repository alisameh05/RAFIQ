'use client';

import {
  clipNeedsTransfer, clipQueueExpired, clipQueueRemaining, decryptQueuedClip, queuedClips, updateClipTransfer,
} from './clip-private-store';
import type { KeyHandle, KeyRegistration } from './private-store';
import { pendingRecordingWithdrawal } from './recording-consent';
import { GateProblem, type GateRequest } from './session-contract';

export async function syncQueuedClips({ accountId, sessionId, deviceId, request, signal, unlock }: {
  accountId: string;
  sessionId: string;
  deviceId: string;
  request: GateRequest;
  signal: AbortSignal;
  unlock: (registration?: KeyRegistration) => Promise<KeyHandle>;
}) {
  if (!navigator.onLine || pendingRecordingWithdrawal(accountId)) return;
  for (const clip of await queuedClips(accountId, sessionId)) {
    signal.throwIfAborted();
    if (!clipNeedsTransfer(clip) || clip.deviceId !== deviceId || (clip.retryAt ?? 0) > Date.now()) continue;
    if (pendingRecordingWithdrawal(accountId)) return;
    const path = '/clips/' + clip.clipId;
    const expired = clip.state === 'checkingExpiry' || clipQueueExpired(clip);
    try {
      if (expired) {
        // A lost acknowledgment may already have committed a clip. Check
        // metadata without unlocking or sending footage beyond the queue window.
        await queuedClips(accountId, sessionId);
        const status = await request(path, signal);
        signal.throwIfAborted();
        if (status.state === 'available') await updateClipTransfer(clip.clipId, 'published', null);
        else await updateClipTransfer(clip.clipId, 'unavailable', 'expired');
        continue;
      }
      if (clip.behaviors?.length) {
        const query = new URLSearchParams({ behaviors: clip.behaviors.join(',') });
        if (clip.incidentStartMs !== undefined) query.set('startMs', String(clip.incidentStartMs));
        await request('/sessions/' + sessionId + '/incidents/' + clip.incidentId + '?' + query, signal, 'PUT');
      }
      const registered = await request(path, signal, 'PUT', {
        incidentId: clip.incidentId,
        consentRevision: clip.consentRevision,
        capturedAt: clip.capturedAt,
        durationMs: clip.durationMs,
        byteLength: clip.byteLength,
        truncated: clip.truncated,
      });
      if (registered.state === 'unavailable') {
        await updateClipTransfer(clip.clipId, 'unavailable', String(registered.unavailableReason ?? 'transferRejected'));
        continue;
      }
      if (registered.state === 'available') {
        await updateClipTransfer(clip.clipId, 'published', null);
        continue;
      }
      if (clipQueueExpired(clip)) {
        await queuedClips(accountId, sessionId);
        continue;
      }
      const handle = await unlock(clip.keyRegistration);
      if (clipQueueExpired(clip)) {
        await queuedClips(accountId, sessionId);
        continue;
      }
      if (handle.deviceId !== deviceId || (clip.keyRegistration && handle.keyId !== clip.keyRegistration.keyId)) {
        throw new Error('The driver and device key does not match the queued clip');
      }
      const blob = await decryptQueuedClip(handle.key, clip);
      signal.throwIfAborted();
      if (pendingRecordingWithdrawal(accountId)) return;
      const remaining = clipQueueRemaining(clip);
      if (remaining <= 0) {
        await queuedClips(accountId, sessionId);
        continue;
      }
      const transfer = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(remaining))]);
      const result = await request(path + '/content', transfer, 'PUT', blob);
      signal.throwIfAborted();
      if (result.state === 'available') await updateClipTransfer(clip.clipId, 'published', null);
      else if (result.state === 'unavailable') {
        await updateClipTransfer(clip.clipId, 'unavailable', String(result.unavailableReason ?? 'transferRejected'));
      } else {
        throw new Error('The clip publication response was incomplete');
      }
    } catch (error) {
      if (signal.aborted || pendingRecordingWithdrawal(accountId)) return;
      if (!expired && clipQueueExpired(clip)) {
        await queuedClips(accountId, sessionId);
        continue;
      }
      if (error instanceof GateProblem && ['authentication_required', 'verification_required',
        'account_restricted', 'controlled_use_required'].includes(error.code)) return;
      const status = error instanceof GateProblem ? error.status : undefined;
      const incidentPending = error instanceof GateProblem && error.code === 'incident_pending';
      const permanent = !incidentPending && status !== undefined
        && status >= 400 && status < 500 && ![408, 425, 429].includes(status);
      const reason = expired ? 'expired' : error instanceof GateProblem ? error.code : 'transferInterrupted';
      await updateClipTransfer(clip.clipId, permanent ? 'unavailable' : 'retryable', reason,
        error instanceof GateProblem ? error.retryAt : undefined);
    }
  }
}
