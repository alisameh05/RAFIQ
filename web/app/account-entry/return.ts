export type PrivateDestination = 'dashboard' | 'readiness' | 'session' | 'summary' | 'detail' | 'profile' | 'monitoring'
  | 'emergency-contacts' | 'sessions' | 'privacy' | 'clips' | 'replay';
export type EntryContext = 'account' | PrivateDestination | undefined;

export const privateTitles: Record<PrivateDestination, string> = {
  dashboard: 'Dashboard',
  readiness: 'Stationary readiness',
  session: 'Monitoring session',
  summary: 'Session ended',
  detail: 'Session detail',
  profile: 'Profile',
  monitoring: 'Monitoring settings',
  'emergency-contacts': 'Emergency contacts',
  sessions: 'Sessions',
  privacy: 'Privacy',
  clips: 'Clips',
  replay: 'Clip replay',
};

export function privateDestination(value: unknown): PrivateDestination | undefined {
  switch (value) {
    case 'dashboard':
    case 'readiness':
    case 'session':
    case 'summary':
    case 'detail':
    case 'profile':
    case 'monitoring':
    case 'emergency-contacts':
    case 'sessions':
    case 'privacy':
    case 'clips':
    case 'replay':
      return value;
    default:
      return undefined;
  }
}

export function entryContext(value: string | string[] | undefined): EntryContext {
  return value === 'account' ? value : privateDestination(value);
}

export function privatePath(destination: PrivateDestination) {
  return '/account/' + destination;
}

export function signInPath(entry: EntryContext, recover = false) {
  return (recover ? '/sign-in/recover' : '/sign-in') + (entry ? '?' + new URLSearchParams({ entry }) : '');
}

export function accountPath(entry: EntryContext, verified = false) {
  const query = new URLSearchParams();
  if (entry) query.set('entry', entry);
  if (verified) query.set('verified', '1');
  return '/account' + (query.size ? '?' + query : '');
}
