export type PrivateDestination = 'dashboard' | 'readiness' | 'session' | 'summary' | 'detail' | 'profile' | 'monitoring'
  | 'emergency-contacts' | 'sessions' | 'privacy' | 'connections' | 'chat-connection' | 'chat' | 'clips' | 'replay'
  | 'overview' | 'analysis' | 'what-if' | 'studio' | 'benchmark';
export type EntryContext = 'account' | PrivateDestination | undefined;

export const privateTitles: Record<PrivateDestination, string> = {
  dashboard: 'Dashboard',
  overview: 'Personal Overview',
  readiness: 'Stationary readiness',
  session: 'Monitoring session',
  summary: 'Session ended',
  detail: 'Session detail',
  profile: 'Profile',
  monitoring: 'Monitoring settings',
  'emergency-contacts': 'Emergency contacts',
  sessions: 'Sessions',
  privacy: 'Privacy',
  connections: 'Connections',
  'chat-connection': 'Chat connection and consent',
  chat: 'Temporary chat',
  clips: 'Clips',
  replay: 'Clip replay',
  analysis: 'Analysis',
  'what-if': 'What-If',
  studio: 'Experiment Studio',
  benchmark: 'Benchmark',
};

export function privateDestination(value: unknown): PrivateDestination | undefined {
  switch (value) {
    case 'dashboard':
    case 'overview':
    case 'readiness':
    case 'session':
    case 'summary':
    case 'detail':
    case 'profile':
    case 'monitoring':
    case 'emergency-contacts':
    case 'sessions':
    case 'privacy':
    case 'connections':
    case 'chat-connection':
    case 'chat':
    case 'clips':
    case 'replay':
    case 'analysis':
    case 'what-if':
    case 'studio':
    case 'benchmark':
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

export function whatIfRunReference(entry: EntryContext, value: unknown) {
  return entry === 'what-if' && typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

export function signInPath(entry: EntryContext, recover = false, runId?: string) {
  const query = new URLSearchParams();
  if (entry) query.set('entry', entry);
  const comparison = whatIfRunReference(entry, runId);
  if (comparison) query.set('runId', comparison);
  return (recover ? '/sign-in/recover' : '/sign-in') + (query.size ? '?' + query : '');
}

export function accountPath(entry: EntryContext, verified = false) {
  const query = new URLSearchParams();
  if (entry) query.set('entry', entry);
  if (verified) query.set('verified', '1');
  return '/account' + (query.size ? '?' + query : '');
}
