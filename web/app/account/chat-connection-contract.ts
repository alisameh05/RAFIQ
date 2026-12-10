import { GateProblem } from './session-contract';

export type ChatProvider = 'chatgpt' | 'claude';
export type ChatQualification = 'qualified' | 'notQualified';
export type ChatConnectionStatus = 'connected' | 'disconnected' | 'expired' | 'unavailable';
export type ChatConsentStatus = 'required' | 'granted' | 'revoked';

export type ChatConnection = {
  provider: ChatProvider;
  qualification: ChatQualification;
  connection: ChatConnectionStatus;
  consent: ChatConsentStatus;
  disclosureVersion: string | null;
  disclosure: string | null;
};

export type LinkStart = {
  authorizationUrl: string;
  expiresAt: string;
};

const providerNames: Record<ChatProvider, string> = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
};

export function isChatProvider(value: unknown): value is ChatProvider {
  return value === 'chatgpt' || value === 'claude';
}

export function chatProviderName(provider: ChatProvider): string {
  return providerNames[provider];
}

export function parseChatConnection(value: unknown): ChatConnection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid chat connection');
  }
  const item = value as Record<string, unknown>;
  const { provider, qualification, connection, consent, disclosureVersion, disclosure } = item;
  if (
    Object.keys(item).length !== 6
    || !isChatProvider(provider)
    || (qualification !== 'qualified' && qualification !== 'notQualified')
    || (connection !== 'connected' && connection !== 'disconnected' && connection !== 'expired' && connection !== 'unavailable')
    || (consent !== 'required' && consent !== 'granted' && consent !== 'revoked')
    || (disclosureVersion !== null && (typeof disclosureVersion !== 'string' || disclosureVersion.length < 1 || disclosureVersion.length > 64))
    || (disclosure !== null && (typeof disclosure !== 'string' || disclosure.length < 1 || disclosure.length > 1000))
  ) {
    throw new Error('Invalid chat connection');
  }
  return {
    provider,
    qualification,
    connection,
    consent,
    disclosureVersion: disclosureVersion as string | null,
    disclosure: disclosure as string | null,
  };
}

export function parseChatConnections(value: unknown): ChatConnection[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid chat connections');
  }
  const body = value as Record<string, unknown>;
  if (Object.keys(body).length !== 1 || !Array.isArray(body.providers) || body.providers.length > 2) {
    throw new Error('Invalid chat connections');
  }
  return body.providers.map(parseChatConnection);
}

export function parseLinkStart(value: unknown): LinkStart {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid link start');
  }
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).length !== 2
    || typeof body.authorizationUrl !== 'string'
    || typeof body.expiresAt !== 'string'
    || !body.expiresAt
  ) {
    throw new Error('Invalid link start');
  }
  const url = new URL(body.authorizationUrl);
  const allowedHttp = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if (url.protocol !== 'https:' && !allowedHttp) {
    throw new Error('Unsafe authorization URL');
  }
  return { authorizationUrl: url.toString(), expiresAt: body.expiresAt };
}

export type ChatReply = {
  conversationId: string;
  reply: string;
  scope: string[];
  generatedAt: string;
};

export type ChatLifecycleEvent = {
  type: 'revoked' | 'disconnected' | 'closed' | 'reconnected';
  provider: ChatProvider;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_LIFECYCLE_CHANNEL = 'rafiq-chat-lifecycle';

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function parseChatReply(value: unknown, expectedConversationId?: string): ChatReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid chat reply');
  }
  const body = value as Record<string, unknown>;
  const { conversationId, reply, scope, generatedAt } = body;
  if (
    Object.keys(body).length !== 4
    || !isUuid(conversationId)
    || (expectedConversationId && conversationId.toLowerCase() !== expectedConversationId.toLowerCase())
    || typeof reply !== 'string'
    || reply.length < 1
    || reply.length > 24000
    || !Array.isArray(scope)
    || !scope.every((id) => isUuid(id))
    || typeof generatedAt !== 'string'
    || !generatedAt
    || Number.isNaN(Date.parse(generatedAt))
  ) {
    throw new Error('Invalid chat reply');
  }
  return {
    conversationId,
    reply,
    scope: scope.map((id) => id.toLowerCase()),
    generatedAt,
  };
}

export function chatConnectionPath(provider: ChatProvider): string {
  return '/account/chat-connection?' + new URLSearchParams({ provider });
}

export function chatPath(provider: ChatProvider): string {
  return '/account/chat?' + new URLSearchParams({ provider });
}

export function notifyChatLifecycle(event: ChatLifecycleEvent): void {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(CHAT_LIFECYCLE_CHANNEL);
    channel.postMessage(event);
    channel.close();
  } catch {
    // Ephemeral broadcast may be restricted; server authority remains enforced.
  }
}

export function listenForChatLifecycle(onEvent: (event: ChatLifecycleEvent) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  try {
    const channel = new BroadcastChannel(CHAT_LIFECYCLE_CHANNEL);
    const handle = (message: MessageEvent<unknown>) => {
      const data = message.data as Partial<ChatLifecycleEvent> | null;
      if (
        data
        && typeof data === 'object'
        && (data.type === 'revoked' || data.type === 'disconnected' || data.type === 'closed' || data.type === 'reconnected')
        && isChatProvider(data.provider)
      ) {
        onEvent({ type: data.type, provider: data.provider });
      }
    };
    channel.addEventListener('message', handle);
    return () => {
      channel.removeEventListener('message', handle);
      channel.close();
    };
  } catch {
    return () => {};
  }
}

export const CHAT_RETURN_PROVIDER_KEY = 'rafiq-chat-return-provider';

export function hasApprovedDisclosure(item: ChatConnection): boolean {
  return Boolean(item.disclosureVersion?.trim() && item.disclosure?.trim());
}

export function needsChatReconciliation(error: unknown): boolean {
  if (!(error instanceof GateProblem) || error.status === undefined) return true;
  return [404, 408, 409, 425, 429].includes(error.status) || error.status >= 500;
}

export function rememberReturnProvider(provider: ChatProvider): void {
  try {
    sessionStorage.setItem(CHAT_RETURN_PROVIDER_KEY, provider);
  } catch {
    // Storage may be unavailable; navigation remains unaffected.
  }
}
