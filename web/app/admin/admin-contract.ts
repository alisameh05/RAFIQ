export type AdminPermission = 'viewMetrics' | 'accountSupport' | 'suspension';
export type AdminRole = 'owner' | 'staff';
export type AdminEntryState =
  | 'invitationRequired'
  | 'enrollmentRequired'
  | 'challengeRequired'
  | 'active'
  | 'accessRevoked';

export type AdminSection = 'health' | 'adoption' | 'support' | 'staff';

export type AdminEntry = {
  state: AdminEntryState;
  adminId: string | null;
  role: AdminRole | null;
  permissions: AdminPermission[];
};

export type AdminSessionContext = {
  adminId: string;
  role: AdminRole;
  permissions: AdminPermission[];
  freshMfa: boolean;
};

export type Enrollment = {
  enrollmentId: string;
  setupUri: string;
  expiresAt: string;
};

export type StaffPrincipal = {
  adminId: string;
  role: AdminRole;
  state: 'active' | 'enrollmentRequired' | 'revoked';
  permissions: AdminPermission[];
  version?: number;
};

export type StaffPage = {
  items: StaffPrincipal[];
  nextCursor: string | null;
};

export type AdminInvite = {
  inviteId: string;
  expiresAt: string;
  invitationPath: string;
};

export type SupportAccount = {
  accountId: string;
  registeredEmail: string;
  verificationStatus: 'verified' | 'unverified';
  accountStatus: 'active' | 'restricted';
  signedUpAt: string;
};

export type SupportMessageKind = 'verification' | 'recovery';

export type SupportMessageStatus = {
  state: 'accepted';
};

export class AdminProblem extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly title: string,
    readonly retryAt = 0,
    readonly retryAfterSeconds = 0,
    readonly current: unknown = undefined,
    readonly fieldErrors: Array<{ pointer: string; code: string }> = [],
  ) {
    super(title);
  }
}

export type AdminRequest = <T = Record<string, unknown>>(
  path: string,
  signal: AbortSignal,
  method?: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{ data: T; headers: Headers }>;

export const adminSectionTitles: Record<AdminSection, string> = {
  health: 'Service Health',
  adoption: 'Adoption',
  support: 'Account Support',
  staff: 'Staff Access',
};

export const adminPermissionLabels: Record<AdminPermission, string> = {
  viewMetrics: 'View metrics',
  accountSupport: 'Account support',
  suspension: 'Suspension',
};

export function firstPermittedAdminSection(entry: AdminEntry): AdminSection | null {
  if (entry.role === 'owner' || entry.permissions.includes('viewMetrics')) return 'health';
  if (entry.permissions.includes('accountSupport')) return 'support';
  return null;
}

export function canAccessAdminSection(entry: AdminEntry, section: AdminSection): boolean {
  if (entry.state !== 'active') return false;
  if (entry.role === 'owner') return true;
  if (section === 'health' || section === 'adoption') return entry.permissions.includes('viewMetrics');
  if (section === 'support') return entry.permissions.includes('accountSupport');
  return false;
}

export type AdoptionRange =
  | { kind: 'last7Days' }
  | { kind: 'last30Days' }
  | { kind: 'allHistory' }
  | { kind: 'custom'; from: string; through: string };

export type AdoptionRequest = {
  timeZone: string;
  range: AdoptionRange;
};

export type AdoptionMetric = {
  status: 'available' | 'unavailable' | 'suppressed' | 'incomplete';
  value: number | null;
  unit: string;
  denominator: number | null;
  sampleSize: number | null;
  reason: string | null;
};

export type AdoptionCards = {
  signups: AdoptionMetric;
  verified: AdoptionMetric;
  firstSession: AdoptionMetric;
  activeDrivers: AdoptionMetric;
  completedSessions: AdoptionMetric;
};

export type AdoptionFunnel = {
  verificationConversion: AdoptionMetric;
  firstSessionConversion: AdoptionMetric;
};

export type AdoptionPoint = {
  from: string;
  through: string;
  activeDrivers: AdoptionMetric;
  completedSessions: AdoptionMetric;
};

export type Adoption = {
  timeZone: string;
  from: string | null;
  through: string | null;
  publicationRevision: string | null;
  coverageThrough: string | null;
  cohortComplete: boolean;
  cards: AdoptionCards;
  funnel: AdoptionFunnel;
  trend: AdoptionPoint[];
};

export function parseRetryAfterSeconds(header: string | null): { retryAt: number; seconds: number } {
  if (!header) return { retryAt: 0, seconds: 0 };
  const numeric = Number(header);
  if (Number.isFinite(numeric) && numeric >= 0) {
    const secs = Math.ceil(numeric);
    return { retryAt: Date.now() + secs * 1000, seconds: secs };
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const secs = Math.max(1, Math.ceil((dateMs - Date.now()) / 1000));
    return { retryAt: dateMs, seconds: secs };
  }
  return { retryAt: 0, seconds: 0 };
}

const adminChannelName = 'rafiq-admin-access';
export type AdminAccessBroadcast =
  | { type: 'signedOut' | 'revoked'; adminId?: string }
  | { type: 'identityChanged'; sessionId: string };

export function notifyAdminAccess(message: AdminAccessBroadcast) {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(adminChannelName);
  channel.postMessage(message);
  channel.close();
}

export function listenForAdminAccess(listener: (message: AdminAccessBroadcast) => void) {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(adminChannelName);
  const handler = (event: MessageEvent<AdminAccessBroadcast>) => listener(event.data);
  channel.addEventListener('message', handler);
  return () => {
    channel.removeEventListener('message', handler);
    channel.close();
  };
}
