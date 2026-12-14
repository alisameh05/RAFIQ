'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedDisclosure, CompactArcLoader, FaceScannerLoader, PenIcon } from '../pen';
import {
  chatConnectionPath,
  chatProviderName,
  hasApprovedDisclosure,
  isChatProvider,
  listenForChatLifecycle,
  notifyChatLifecycle,
  parseChatConnections,
  parseChatReply,
  rememberReturnProvider,
  type ChatConnection,
  type ChatProvider,
} from './chat-connection-contract';
import {
  GateProblem,
  parseSessionList,
  sessionHref,
  type GateRequest,
  type SessionRecord,
} from './session-contract';
import { PendingLine } from './pending-line';
import { listenForPrivateAccess } from './private-access';

const MAX_MESSAGE_LENGTH = 8000;
const STARTER_EXAMPLES = [
  'What stood out in my most recent completed session?',
  'How has my recorded incident rate changed over the last 30 days?',
] as const;

type AccessGateState =
  | { kind: 'loading' }
  | { kind: 'loadFailed' }
  | { kind: 'ready'; item: ChatConnection }
  | { kind: 'unqualified' }
  | { kind: 'unavailable' }
  | { kind: 'disconnected' }
  | { kind: 'expired' }
  | { kind: 'consentRequired'; revoked: boolean }
  | { kind: 'allowanceExhausted'; retryAt: number }
  | { kind: 'cleared'; reason: 'closed' | 'revoked' | 'disconnected' };

type UserTurn = {
  id: string;
  kind: 'user';
  text: string;
  status: 'complete' | 'sending' | 'waiting' | 'failedRetryable' | 'failedAmbiguous';
  errorText?: string;
};

type ReplyTurn = {
  id: string;
  kind: 'reply';
  text: string;
  scope: string[];
  generatedAt: string;
  animateReveal: boolean;
  isReportBoundary: boolean;
};

type ChatTurn = UserTurn | ReplyTurn;

function createUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');
}

function isReportIntent(text: string): boolean {
  return /\breport\b/i.test(text)
    && /\b(write|create|author|generate|submit|make|export|draft|build)\b/i.test(text);
}

function formatSessionLabel(session: SessionRecord): string {
  const started = new Date(session.startedAt);
  const dateText = Number.isNaN(started.getTime())
    ? session.startedAt
    : new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(started);
  if (!session.endedAt) return dateText;
  const durationMs = Date.parse(session.endedAt) - Date.parse(session.startedAt);
  if (!Number.isFinite(durationMs) || durationMs < 0) return dateText;
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${dateText} · ${totalSec} s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs ? `${dateText} · ${mins} min ${secs} s` : `${dateText} · ${mins} min`;
}

function formatResetTime(retryAt: number): string {
  if (retryAt <= 0 || !Number.isFinite(retryAt)) return '';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(retryAt));
}

function describeAccessGate(
  access: Exclude<AccessGateState, { kind: 'loading' | 'loadFailed' | 'ready' }>,
  name: string,
): {
  heading: string;
  body: string;
  role: 'status' | 'alert';
  d25Action?: 'Reconnect' | 'Connect' | 'Review sharing';
  canCheckAvailability?: boolean;
  availabilityDisabled?: boolean;
} {
  switch (access.kind) {
    case 'unqualified':
      return {
        heading: `${name} is not yet available in RAFIQ`,
        body: 'Chat requires a qualified provider and an eligible subscription.',
        role: 'alert',
      };
    case 'unavailable':
      return {
        heading: `${name} is unavailable`,
        body: 'The provider is temporarily unavailable. You can check its status or return to Connections.',
        role: 'alert',
        canCheckAvailability: true,
      };
    case 'expired':
      return {
        heading: 'Your connection has expired',
        body: `Reconnect ${name}, then return to Connections to open a new chat.`,
        role: 'alert',
        d25Action: 'Reconnect',
      };
    case 'disconnected':
      return {
        heading: `Connect ${name}`,
        body: `Connect your ${name} subscription and allow sharing before starting a temporary chat.`,
        role: 'alert',
        d25Action: 'Connect',
      };
    case 'consentRequired':
      return {
        heading: access.revoked ? 'Sharing turned off' : 'Review sharing before chatting',
        body: `Driving-data sharing is off for ${name}. Review and allow sharing before sending questions.`,
        role: 'alert',
        d25Action: 'Review sharing',
      };
    case 'allowanceExhausted': {
      const retryPending = access.retryAt > 0;
      const resetLabel = retryPending ? formatResetTime(access.retryAt) : '';
      return {
        heading: 'Chat allowance reached',
        body: `${name} has reached the allowance for your subscription.${
          resetLabel ? ` Available again ${resetLabel}.` : ''
        } You can check your connection in Connections or try again later.`,
        role: 'alert',
        canCheckAvailability: true,
        availabilityDisabled: retryPending,
      };
    }
    case 'cleared':
      return {
        heading:
          access.reason === 'revoked'
            ? 'Sharing turned off'
            : access.reason === 'disconnected'
              ? `${name} disconnected`
              : 'Chat closed',
        body: 'RAFIQ closed this chat and cleared the conversation and your draft.',
        role: 'status',
        d25Action: access.reason === 'revoked' ? 'Review sharing' : undefined,
      };
  }
}

function gateFromConnection(item: ChatConnection): AccessGateState {
  if (item.qualification === 'notQualified') return { kind: 'unqualified' };
  if (item.connection === 'unavailable') return { kind: 'unavailable' };
  if (item.connection === 'disconnected') return { kind: 'disconnected' };
  if (item.connection === 'expired') return { kind: 'expired' };
  if (item.consent !== 'granted' || !hasApprovedDisclosure(item)) {
    return { kind: 'consentRequired', revoked: item.consent === 'revoked' };
  }
  return { kind: 'ready', item };
}

function DataScopeContent({
  name,
  onNavigateConnections,
}: {
  name: string;
  onNavigateConnections: () => void;
}) {
  return (
    <div className="chat-scope-body">
      <div className="chat-scope-group">
        <h3>Shared with {name}</h3>
        <p>
          Your question and relevant data from your own eligible sessions: session IDs, timestamps, duration,
          usable coverage, incident and behavior counts, validated metrics with units and methods, and event metadata.
        </p>
      </div>
      <div className="chat-scope-group">
        <h3>Always excluded</h3>
        <p>
          Camera media, clips and clip links, contact details, precise location, raw measurement series,
          finished reports, and other drivers’ data.
        </p>
      </div>
      <p className="chat-scope-consent" data-state="ready">
        <PenIcon name="circle-check" />Data sharing is on
      </p>
      <div className="chat-scope-links">
        <Link
          className="entry-action entry-secondary"
          href={privatePath('connections')}
          prefetch={false}
          onClick={onNavigateConnections}
        >
          <PenIcon name="settings" />Manage sharing
        </Link>
        <p className="connections-note">
          In-app chat cannot start or submit reports.{' '}
          <Link href={privatePath('connections')} prefetch={false} onClick={onNavigateConnections}>
            Report setup
          </Link>
        </p>
      </div>
    </div>
  );
}

export function TemporaryChat({
  accountId,
  provider,
  active,
  generation,
  request,
  closeActionRef,
}: {
  accountId?: string;
  provider?: string;
  active: boolean;
  generation: number;
  request: GateRequest;
  closeActionRef?: MutableRefObject<(() => void) | null>;
}) {
  const router = useRouter();
  const validProvider: ChatProvider | null = isChatProvider(provider) ? provider : null;
  const name = validProvider ? chatProviderName(validProvider) : 'chat provider';

  const [access, setAccess] = useState<AccessGateState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState('');
  const [starterNote, setStarterNote] = useState('');
  const [inFlightTurnId, setInFlightTurnId] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [sessionsById, setSessionsById] = useState<Record<string, SessionRecord>>({});
  const [isWideLayout, setIsWideLayout] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const conversationIdRef = useRef<string>(createUuid());
  const chatEpochRef = useRef(0);
  const inFlightRef = useRef(false);
  const draftRef = useRef('');
  const turnsRef = useRef<ChatTurn[]>([]);
  const sendControllerRef = useRef<AbortController | null>(null);
  const activeDisclosureVersionRef = useRef<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const prevTurnCountRef = useRef(0);

  const resetVolatileConversation = () => {
    chatEpochRef.current += 1;
    inFlightRef.current = false;
    sendControllerRef.current?.abort();
    sendControllerRef.current = null;
    conversationIdRef.current = createUuid();
    draftRef.current = '';
    turnsRef.current = [];
    setTurns([]);
    setDraft('');
    setStarterNote('');
    setInFlightTurnId(null);
    setShowJumpToLatest(false);
  };

  const clearIfVolatile = () => {
    if (turnsRef.current.length > 0 || draftRef.current.length > 0 || inFlightRef.current) {
      resetVolatileConversation();
    }
  };

  const wipeVolatileMemory = (reason: 'closed' | 'revoked' | 'disconnected') => {
    resetVolatileConversation();
    setLiveAnnouncement(
      reason === 'revoked'
        ? `Sharing turned off for ${name}. Temporary conversation cleared.`
        : reason === 'disconnected'
          ? `${name} disconnected. Temporary conversation cleared.`
          : 'Temporary chat closed and cleared.',
    );
    setAccess({ kind: 'cleared', reason });
  };

  useEffect(() => {
    const query = window.matchMedia('(min-width: 68.0625rem)');
    const update = () => setIsWideLayout(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    return () => {
      chatEpochRef.current += 1;
      inFlightRef.current = false;
      sendControllerRef.current?.abort();
      sendControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!validProvider) return;
    return listenForChatLifecycle((event) => {
      if (event.provider !== validProvider) return;
      if (event.type === 'revoked') wipeVolatileMemory('revoked');
      else if (event.type === 'disconnected') wipeVolatileMemory('disconnected');
      else if (event.type === 'closed') wipeVolatileMemory('closed');
      else if (event.type === 'reconnected') {
        resetVolatileConversation();
        setAttempt((value) => value + 1);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validProvider, name]);

  useEffect(() => {
    return listenForPrivateAccess((change) => {
      if (change.type !== 'sessionDeleted') return;
      if (accountId && change.accountId !== accountId) return;
      const deletedId = change.resourceId.toLowerCase();
      setSessionsById((prev) => {
        if (!(deletedId in prev)) return prev;
        const next = { ...prev };
        delete next[deletedId];
        return next;
      });
    });
  }, [accountId]);

  useEffect(() => {
    if (access.kind !== 'allowanceExhausted' || access.retryAt <= 0) return;
    const delayMs = Math.max(0, access.retryAt - Date.now());
    const timer = window.setTimeout(() => {
      setAccess((current) =>
        current.kind === 'allowanceExhausted' ? { kind: 'allowanceExhausted', retryAt: 0 } : current,
      );
    }, Math.min(2_147_483_647, delayMs));
    return () => window.clearTimeout(timer);
  }, [access]);

  const refreshSessionsList = async (signal?: AbortSignal) => {
    try {
      const page = parseSessionList(await request('/sessions?limit=50', signal ?? AbortSignal.timeout(10_000)));
      if (signal?.aborted) return;
      const nextMap: Record<string, SessionRecord> = {};
      for (const row of page.items) {
        nextMap[row.sessionId.toLowerCase()] = row;
      }
      setSessionsById(nextMap);
    } catch {
      // Session labels remain optional when history read fails or is unavailable.
    }
  };

  const fetchAccess = useEffectEvent(async (signal: AbortSignal) => {
    if (!validProvider) return;
    setAccess((current) => (current.kind === 'ready' ? current : { kind: 'loading' }));
    try {
      const providers = parseChatConnections(await request('/connections/chat', signal));
      if (signal.aborted) return;
      const item = providers.find((entry) => entry.provider === validProvider);
      if (!item) {
        activeDisclosureVersionRef.current = null;
        clearIfVolatile();
        setAccess({ kind: 'unqualified' });
        return;
      }
      const nextGate = gateFromConnection(item);
      if (nextGate.kind !== 'ready') {
        activeDisclosureVersionRef.current = null;
        clearIfVolatile();
        setAccess(nextGate);
        return;
      }
      if (
        activeDisclosureVersionRef.current !== null
        && activeDisclosureVersionRef.current !== item.disclosureVersion
      ) {
        resetVolatileConversation();
      }
      activeDisclosureVersionRef.current = item.disclosureVersion;
      setAccess(nextGate);
      await refreshSessionsList(signal);
    } catch {
      if (!signal.aborted) setAccess({ kind: 'loadFailed' });
    }
  });

  useEffect(() => {
    if (!active || !validProvider) return;
    if (access.kind === 'cleared') return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void fetchAccess(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // Recheck access on mount, session recovery generation, or explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, validProvider, generation, attempt]);

  const handleCloseChat = () => {
    if (!validProvider) {
      router.push(privatePath('connections'));
      return;
    }
    const closingId = conversationIdRef.current;
    wipeVolatileMemory('closed');
    notifyChatLifecycle({ type: 'closed', provider: validProvider });
    rememberReturnProvider(validProvider);

    const closeSignal = AbortSignal.timeout(400);
    void Promise.race([
      request(`/connections/chat/${validProvider}/conversations/${closingId}`, closeSignal, 'DELETE').catch(() => undefined),
      new Promise<void>((resolve) => window.setTimeout(resolve, 400)),
    ]).finally(() => {
      router.push(privatePath('connections'));
    });
  };

  useEffect(() => {
    if (!closeActionRef) return;
    closeActionRef.current = handleCloseChat;
    return () => {
      closeActionRef.current = null;
    };
  });

  useLayoutEffect(() => {
    const node = transcriptRef.current;
    if (!node) return;
    const added = turns.length > prevTurnCountRef.current;
    prevTurnCountRef.current = turns.length;
    if (!added) return;
    if (stickToBottomRef.current) {
      node.scrollTop = node.scrollHeight;
      setShowJumpToLatest(false);
    } else {
      setShowJumpToLatest(true);
    }
  }, [turns]);

  function handleTranscriptScroll() {
    const node = transcriptRef.current;
    if (!node) return;
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    const nearBottom = distanceFromBottom <= 32;
    stickToBottomRef.current = nearBottom;
    if (nearBottom && showJumpToLatest) {
      setShowJumpToLatest(false);
    }
  }

  function jumpToLatest() {
    const node = transcriptRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    const lastTurn = node?.querySelector<HTMLElement>('[data-chat-turn]:last-of-type');
    lastTurn?.focus({ preventScroll: true });
  }

  function updateTurns(updater: (prev: ChatTurn[]) => ChatTurn[]) {
    setTurns((prev) => {
      const next = updater(prev);
      turnsRef.current = next;
      return next;
    });
  }

  function updateDraft(value: string) {
    draftRef.current = value;
    setDraft(value);
  }

  function markTurnFailed(turnId: string, status: 'failedRetryable' | 'failedAmbiguous', errorText: string) {
    updateTurns((prev) =>
      prev.map((turn) =>
        turn.id === turnId && turn.kind === 'user' ? { ...turn, status, errorText } : turn,
      ),
    );
  }

  function selectExample(example: string) {
    if (draft.trim().length > 0) {
      setStarterNote('Your current draft was kept. Clear it to insert an example question.');
      composerRef.current?.focus();
      return;
    }
    setStarterNote('');
    updateDraft(example);
    composerRef.current?.focus();
  }

  async function executeTurn(turnId: string, questionText: string, appendUserTurn: boolean) {
    if (!validProvider || inFlightRef.current) return;
    inFlightRef.current = true;
    const activeEpoch = chatEpochRef.current;
    const activeConversationId = conversationIdRef.current;
    const controller = new AbortController();
    sendControllerRef.current = controller;

    setInFlightTurnId(turnId);
    setStarterNote('');
    if (appendUserTurn) {
      updateTurns((prev) => [
        ...prev.map((turn) => (turn.kind === 'reply' ? { ...turn, animateReveal: false } : turn)),
        { id: turnId, kind: 'user', text: questionText, status: 'sending' },
      ]);
    } else {
      updateTurns((prev) =>
        prev.map((turn) =>
          turn.id === turnId && turn.kind === 'user'
            ? { ...turn, status: 'sending', errorText: undefined }
            : turn.kind === 'reply'
              ? { ...turn, animateReveal: false }
              : turn,
        ),
      );
    }

    try {
      const raw = await request(
        `/connections/chat/${validProvider}/messages`,
        controller.signal,
        'POST',
        { conversationId: activeConversationId, message: questionText },
        {
          onDispatched: () => {
            if (chatEpochRef.current !== activeEpoch || controller.signal.aborted) return;
            updateTurns((prev) =>
              prev.map((turn) =>
                turn.id === turnId && turn.kind === 'user' && turn.status === 'sending'
                  ? { ...turn, status: 'waiting' }
                  : turn,
              ),
            );
          },
        },
      );
      if (chatEpochRef.current !== activeEpoch || controller.signal.aborted) return;

      const parsed = parseChatReply(raw, activeConversationId);
      const reportBoundary =
        isReportIntent(questionText) || parsed.reply.toLowerCase().includes('cannot start or submit reports');
      updateTurns((prev) => [
        ...prev.map((turn) =>
          turn.id === turnId && turn.kind === 'user'
            ? { ...turn, status: 'complete' as const }
            : turn.kind === 'reply'
              ? { ...turn, animateReveal: false }
              : turn,
        ),
        {
          id: `${turnId}-reply`,
          kind: 'reply',
          text: parsed.reply,
          scope: parsed.scope,
          generatedAt: parsed.generatedAt,
          animateReveal: true,
          isReportBoundary: reportBoundary,
        },
      ]);
      setLiveAnnouncement(`${name} reply: ${parsed.reply}`);
      void refreshSessionsList(controller.signal);
    } catch (error) {
      if (chatEpochRef.current !== activeEpoch || controller.signal.aborted) return;

      if (error instanceof GateProblem) {
        if (
          error.code === 'authentication_required'
          || error.code === 'verification_required'
          || error.code === 'account_restricted'
          || error.code === 'controlled_use_required'
        ) {
          resetVolatileConversation();
          return;
        }
        if (error.code === 'provider_not_qualified') {
          resetVolatileConversation();
          setAccess({ kind: 'unqualified' });
          setLiveAnnouncement(`${name} is not yet available in RAFIQ.`);
          return;
        }
        if (error.code === 'provider_connection_expired' || error.code === 'connection_expired') {
          resetVolatileConversation();
          setAccess({ kind: 'expired' });
          setLiveAnnouncement(`Your ${name} connection expired.`);
          return;
        }
        if (error.code === 'connection_required') {
          wipeVolatileMemory('disconnected');
          return;
        }
        if (error.code === 'consent_revoked') {
          wipeVolatileMemory('revoked');
          return;
        }
        if (error.code === 'consent_required' || error.code === 'disclosure_version_changed') {
          resetVolatileConversation();
          setAccess({ kind: 'consentRequired', revoked: false });
          setLiveAnnouncement(`Driving-data sharing review is required for ${name}.`);
          return;
        }
        if (error.code === 'conversation_closed' || error.code === 'conversation_invalidated') {
          wipeVolatileMemory('closed');
          return;
        }
        if (error.code === 'provider_allowance_exhausted') {
          markTurnFailed(turnId, 'failedRetryable', `${name} chat allowance reached.`);
          setAccess({ kind: 'allowanceExhausted', retryAt: error.retryAt });
          return;
        }
        if (error.code === 'resource_unavailable') {
          void refreshSessionsList();
          markTurnFailed(
            turnId,
            'failedRetryable',
            'A session in your scope is no longer available. Retry to answer using currently eligible sessions.',
          );
          return;
        }
        if (error.code === 'dependency_timeout' || error.status === 504 || error.status === 408) {
          markTurnFailed(
            turnId,
            'failedAmbiguous',
            `We couldn’t confirm the result. ${name} may have received your question.`,
          );
          return;
        }
        if (error.code === 'provider_unavailable' || error.code === 'dependency_error' || (error.status !== undefined && error.status >= 500)) {
          const message =
            error.code === 'provider_unavailable' || error.status === 503
              ? `${name} is temporarily unavailable.`
              : 'The provider didn’t receive this question.';
          markTurnFailed(turnId, 'failedRetryable', message);
          return;
        }
      }

      markTurnFailed(
        turnId,
        'failedAmbiguous',
        `We couldn’t confirm the result. ${name} may have received your question.`,
      );
    } finally {
      if (sendControllerRef.current === controller) {
        sendControllerRef.current = null;
      }
      if (chatEpochRef.current === activeEpoch) {
        inFlightRef.current = false;
        setInFlightTurnId(null);
      }
    }
  }

  function submitDraft() {
    if (access.kind !== 'ready' || inFlightRef.current || inFlightTurnId) return;
    const question = draft;
    if (!question.trim() || question.length > MAX_MESSAGE_LENGTH) return;
    updateDraft('');
    void executeTurn(createUuid(), question, true);
  }

  function retryTurn(turnId: string) {
    if (access.kind !== 'ready' || inFlightRef.current || inFlightTurnId) return;
    const failed = turns.find((turn) => turn.id === turnId && turn.kind === 'user');
    if (!failed || failed.kind !== 'user') return;
    void executeTurn(turnId, failed.text, false);
  }

  if (!active) return <p role="status">Checking account status…</p>;

  if (!validProvider) {
    return (
      <div className="temporary-chat-shell">
        <p role="alert">Choose a chat provider from Connections.</p>
        <p>
          <Link className="entry-action entry-secondary" href={privatePath('connections')} prefetch={false}>
            Back to Connections
          </Link>
        </p>
      </div>
    );
  }

  const navigateConnections = () => rememberReturnProvider(validProvider);

  if (access.kind === 'loading') {
    return (
      <div className="temporary-chat-shell">
        <p className="chat-provider-identity"><PenIcon name="message-circle" size={18} />{name}</p>
        <PendingLine label="Checking chat access…" />
      </div>
    );
  }

  if (access.kind === 'loadFailed') {
    return (
      <div className="temporary-chat-shell">
        <p className="chat-provider-identity"><PenIcon name="message-circle" size={18} />{name}</p>
        <p role="alert">Couldn’t check chat access.</p>
        <div className="profile-actions">
          <button
            type="button"
            className="entry-action entry-secondary"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry
          </button>
          <Link
            className="entry-action entry-secondary"
            href={privatePath('connections')}
            prefetch={false}
            onClick={navigateConnections}
          >
            Back to Connections
          </Link>
        </div>
      </div>
    );
  }

  if (access.kind !== 'ready') {
    const gate = describeAccessGate(access, name);
    return (
      <div className="temporary-chat-shell">
        <p className="chat-provider-identity"><PenIcon name="message-circle" size={18} />{name}</p>
        <section className="chat-gate-panel" aria-labelledby="chat-gate-heading">
          <h2 id="chat-gate-heading">{gate.heading}</h2>
          <p role={gate.role}>{gate.body}</p>
          <div className="profile-actions">
            {gate.canCheckAvailability && (
              <button
                type="button"
                className="entry-action entry-secondary"
                aria-disabled={gate.availabilityDisabled || undefined}
                onClick={() => {
                  if (!gate.availabilityDisabled) setAttempt((value) => value + 1);
                }}
              >
                Check availability
              </button>
            )}
            {gate.d25Action && (
              <Link className="entry-action" href={chatConnectionPath(validProvider)} prefetch={false}>
                {gate.d25Action}
              </Link>
            )}
            <Link
              className="entry-action entry-secondary"
              href={privatePath('connections')}
              prefetch={false}
              onClick={navigateConnections}
            >
              Back to Connections
            </Link>
          </div>
        </section>
      </div>
    );
  }

  const canSend = !inFlightTurnId && draft.trim().length > 0 && draft.length <= MAX_MESSAGE_LENGTH;

  return (
    <div className="temporary-chat-shell">
      <header className="chat-session-header">
        <p className="chat-provider-identity"><PenIcon name="message-circle" size={18} />{name}</p>
        <p className="connections-note">RAFIQ clears this conversation when you close it.</p>
        <p className="chat-handling-row">
          <Link href={chatConnectionPath(validProvider)} prefetch={false}>
            <PenIcon name="info" />Provider data handling
          </Link>
          <span className="connections-note">
            {' '}· RAFIQ’s clearing applies to its own conversation; provider handling follows the disclosed policy.
          </span>
        </p>
      </header>

      <p className="sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </p>

      <div className="chat-workspace-grid">
        {!isWideLayout && (
          <AnimatedDisclosure native chevron className="chat-scope-disclosure" label={<>
            <span className="chat-scope-summary-title">Data scope</span>
            <span className="chat-scope-summary-note">
              Data sharing is on. Excludes camera media, clips, contacts, location, raw measurements, and reports.
            </span>
          </>}>
            <DataScopeContent name={name} onNavigateConnections={navigateConnections} />
          </AnimatedDisclosure>
        )}

        <div className="chat-conversation-column">
          <div
            ref={transcriptRef}
            className="chat-transcript"
            role="log"
            aria-label="Temporary conversation"
            tabIndex={0}
            onScroll={handleTranscriptScroll}
          >
            {turns.length === 0 ? (
              <section className="chat-empty-state" aria-labelledby="chat-empty-heading">
                <h2 id="chat-empty-heading">Ask about your sessions</h2>
                <p className="connections-note">Choose a question to edit, or write your own.</p>
                <div className="chat-starter-list">
                  {STARTER_EXAMPLES.map((example) => (
                    <button
                      key={example}
                      type="button"
                      className="chat-starter-button"
                      onClick={() => selectExample(example)}
                    >
                      <span>{example}</span>
                      <PenIcon name="corner-down-left" />
                    </button>
                  ))}
                </div>
              </section>
            ) : (
              turns.map((turn) =>
                turn.kind === 'user' ? (
                  <article key={turn.id} className="chat-turn chat-user-turn" data-chat-turn="user" tabIndex={-1}>
                    <p className="chat-speaker">You</p>
                    <p className="chat-message-text">{turn.text}</p>
                    {turn.status === 'sending' && (
                      <p className="chat-turn-status"><CompactArcLoader decorative />Sending…</p>
                    )}
                    {turn.status === 'waiting' && (
                      <div className="chat-pending-reply">
                        <FaceScannerLoader label={`Waiting for ${name}`} />
                        <p className="chat-turn-status">Waiting for {name}…</p>
                      </div>
                    )}
                    {turn.status === 'failedRetryable' && (
                      <div className="chat-turn-error">
                        <p role="alert">{turn.errorText}</p>
                        <button
                          type="button"
                          className="entry-action entry-secondary"
                          aria-disabled={Boolean(inFlightTurnId)}
                          onClick={() => {
                            if (!inFlightTurnId) retryTurn(turn.id);
                          }}
                        >
                          <PenIcon name="rotate-ccw" />Retry
                        </button>
                      </div>
                    )}
                    {turn.status === 'failedAmbiguous' && (
                      <p role="alert" className="chat-turn-status">
                        {turn.errorText}
                      </p>
                    )}
                  </article>
                ) : (
                  <article
                    key={turn.id}
                    className={turn.animateReveal ? 'chat-turn chat-reply-turn chat-reply-enter' : 'chat-turn chat-reply-turn'}
                    data-chat-turn="reply"
                    tabIndex={-1}
                  >
                    <p className="chat-speaker">{name} reply</p>
                    <p className="chat-message-text">{turn.text}</p>
                    {turn.isReportBoundary && (
                      <div className="chat-report-boundary">
                        <p>
                          In-app chat can’t start or submit reports. A connected external MCP agent authors reports;
                          RAFIQ handles authorized review and export.
                        </p>
                        <Link
                          className="entry-action entry-secondary"
                          href={privatePath('connections')}
                          prefetch={false}
                          onClick={navigateConnections}
                        >
                          Report setup
                        </Link>
                      </div>
                    )}
                    <AnimatedDisclosure native chevron className="chat-sessions-used" label="Sessions used">
                      {turn.scope.length === 0 ? (
                        <p className="connections-note">
                          No eligible completed sessions were included for this reply.
                        </p>
                      ) : (
                        <ul className="chat-scope-session-list">
                          {turn.scope.map((sid) => {
                            const session = sessionsById[sid.toLowerCase()];
                            return (
                              <li key={sid}>
                                {session ? (
                                  <Link href={sessionHref('detail', session.sessionId)} prefetch={false}>
                                    {formatSessionLabel(session)}
                                  </Link>
                                ) : (
                                  <span>Session {sid.slice(0, 8)} (details unavailable)</span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </AnimatedDisclosure>
                  </article>
                ),
              )
            )}
          </div>

          {showJumpToLatest && (
            <div className="chat-jump-row">
              <button type="button" className="entry-action entry-secondary" onClick={jumpToLatest}>
                Jump to latest
              </button>
            </div>
          )}

          <div className="chat-composer">
            <label htmlFor="chat-question-input">Your question</label>
            <textarea
              id="chat-question-input"
              ref={composerRef}
              rows={3}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder="Write a question…"
              value={draft}
              onChange={(event) => {
                setStarterNote('');
                updateDraft(event.target.value);
              }}
            />
            {starterNote && (
              <p className="connections-note" role="status">
                {starterNote}
              </p>
            )}
            <div className="chat-composer-footer">
              <span className="connections-note">
                {draft.length.toLocaleString()} / {MAX_MESSAGE_LENGTH.toLocaleString()}
                {inFlightTurnId ? ' · Waiting for reply before sending another message.' : ''}
              </span>
              <button
                type="button"
                className="entry-action"
                aria-disabled={!canSend}
                onClick={() => {
                  if (canSend) submitDraft();
                }}
              >
                <PenIcon name="arrow-up" />Send
              </button>
            </div>
          </div>
        </div>

        {isWideLayout && (
          <aside className="chat-scope-rail" aria-label="Data scope">
            <h2>Data scope</h2>
            <DataScopeContent name={name} onNavigateConnections={navigateConnections} />
          </aside>
        )}
      </div>
    </div>
  );
}
