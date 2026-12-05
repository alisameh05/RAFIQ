export type PrivateAccessChange =
  | { type: 'identityChanged' | 'signedOut' | 'authorityExpired'; sessionId: string }
  | { type: 'restricted'; userId: string; sessionId: string; supportContact?: string }
  | { type: 'accountDeleted'; userId: string; accountId: string }
  | { type: 'sessionDeleted' | 'clipDeleted'; accountId: string; resourceId: string };

const channelName = 'rafiq-private-access';
const localChangeEvent = channelName + ':change';
const signingOutPrefix = channelName + ':sign-out:';
let receiver: BroadcastChannel | undefined;
let listeners = 0;

export function hasPendingSignOut(sessionId: string) {
  const key = signingOutPrefix + sessionId;
  let sharedStorageAvailable = false;
  try {
    if (localStorage.getItem(key) !== null) return true;
    sharedStorageAvailable = true;
  } catch {
    // The initiating or notified tab may still have its own marker.
  }
  try {
    return sessionStorage.getItem(key) !== null;
  } catch {
    return !sharedStorageAvailable;
  }
}

export function rememberPendingSignOut(sessionId: string, pending: boolean) {
  const key = signingOutPrefix + sessionId;
  try {
    if (pending) sessionStorage.setItem(key, '1');
    else sessionStorage.removeItem(key);
  } catch {
    // Private content has already been cleared in this document.
  }
}

export function setPendingSignOut(sessionId: string, pending: boolean) {
  const key = signingOutPrefix + sessionId;
  try {
    if (pending) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch {
    // BroadcastChannel still fences other open tabs.
  }
  rememberPendingSignOut(sessionId, pending);
}

export function notifyPrivateAccess(change: PrivateAccessChange) {
  // Identity changes re-key the gate and can drop its BroadcastChannel listener
  // before delivery, so that one change is also delivered in this document.
  if (change.type === 'identityChanged') {
    window.dispatchEvent(new CustomEvent(localChangeEvent, { detail: change }));
  }
  const channel = receiver ?? new BroadcastChannel(channelName);
  channel.postMessage(change);
  if (!receiver) channel.close();
}

export function listenForPrivateAccess(listener: (change: PrivateAccessChange) => void) {
  const channel = receiver ??= new BroadcastChannel(channelName);
  listeners++;
  const receive = (event: MessageEvent<PrivateAccessChange>) => listener(event.data);
  const receiveLocal = (event: Event) => listener((event as CustomEvent<PrivateAccessChange>).detail);
  channel.addEventListener('message', receive);
  window.addEventListener(localChangeEvent, receiveLocal);
  function storageChanged(event: StorageEvent) {
    if (event.key?.startsWith(signingOutPrefix) && event.newValue === '1') {
      listener({ type: 'signedOut', sessionId: event.key.slice(signingOutPrefix.length) });
    }
  }
  window.addEventListener('storage', storageChanged);
  return () => {
    window.removeEventListener('storage', storageChanged);
    window.removeEventListener(localChangeEvent, receiveLocal);
    channel.removeEventListener('message', receive);
    if (--listeners === 0) {
      channel.close();
      receiver = undefined;
    }
  };
}
