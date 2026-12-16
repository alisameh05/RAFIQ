export type AdminPermission = 'viewMetrics' | 'accountSupport' | 'suspension';
export type AdminRole = 'owner' | 'staff';
export type AdminEntryState =
  | 'invitationRequired'
  | 'enrollmentRequired'
  | 'challengeRequired'
  | 'active'
  | 'accessRevoked';

export type AdminSection = 'health' | 'adoption' | 'support' | 'staff' | 'audit';
export type AdminRouteSection = AdminSection | 'release-readiness' | 'recovery';

export type HealthWindow = '1h' | '24h' | '7d' | '30d';
export type HealthStatus = 'healthy' | 'degraded' | 'unavailable' | 'unknown';
export type SignalName =
  | 'frontendAvailability'
  | 'apiAvailability'
  | 'apiLatencyP95'
  | 'apiErrorRate'
  | 'queueDepth'
  | 'oldestPendingJob'
  | 'uploadOutcomes'
  | 'syncOutcomes'
  | 'storageUsed'
  | 'storageLimit'
  | 'backupLag'
  | 'purgeOverdue'
  | 'reportQueueDepth'
  | 'lastSuccessfulBackup'
  | 'workerAvailability';

export type AvailableMetric = {
  status: 'available';
  value: number;
  unit: string;
  denominator: number | null;
  sampleSize: number;
  reason: null;
};

export type UnavailableMetric = {
  status: 'unavailable' | 'suppressed' | 'incomplete';
  value: null;
  unit: string;
  denominator: null;
  sampleSize: null;
  reason: string;
};

export type HealthMetric = AvailableMetric | UnavailableMetric;

export type HealthPoint = {
  at: string;
  reading: HealthMetric;
};

export type HealthSignal = {
  signal: SignalName;
  status: HealthStatus;
  windowStart: string;
  windowEnd: string;
  lastSampleAt: string | null;
  reading: HealthMetric;
  asOf: string | null;
  series: HealthPoint[];
};

export type DeliveryCounts = {
  pending: number;
  accepted: number;
  delivered: number;
  failed: number;
  unconfirmed: number;
};

export type HealthDelivery = {
  channel: 'email';
  qualification: 'qualified' | 'notQualified';
  counts: DeliveryCounts | null;
};

export type ServiceHealthResponse = {
  cutoff: string;
  signals: HealthSignal[];
  delivery: HealthDelivery[];
};

export type ReleaseGate = {
  gateId: string;
  status: 'passed' | 'failed' | 'pending';
  lastVerifiedAt: string | null;
  evidenceReference: string | null;
  supportingDetail?: string | null;
};

export type ReleaseReadinessResponse = {
  gates: ReleaseGate[];
};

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
  passwordOnly?: boolean;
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

export type SupportLifecycleAction = 'suspend' | 'reinstate';

export type SupportLifecycleReasonOption = {
  code: string;
  label: string;
};

export const APPROVED_LIFECYCLE_REASONS: Record<SupportLifecycleAction, readonly SupportLifecycleReasonOption[]> = {
  suspend: [
    { code: 'controlledUseEligibility', label: 'Controlled-use conditions or eligibility breach' },
    { code: 'safetyBoundaryViolation', label: 'Supervised or safety operating boundary breach' },
    { code: 'accountSecurityRisk', label: 'Account security or unauthorized access risk' },
    { code: 'misuseOrAbuse', label: 'Service misuse or policy violation' },
  ],
  reinstate: [
    { code: 'eligibilityVerified', label: 'Controlled-use eligibility confirmed' },
    { code: 'securityResolved', label: 'Security review completed and cleared' },
    { code: 'administrativeCorrection', label: 'Administrative review or restriction lifted' },
  ],
};

export type SupportLifecycleRequest = {
  action: SupportLifecycleAction;
  reasonCode: string;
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
  audit: 'Audit',
};

export const adminPermissionLabels: Record<AdminPermission, string> = {
  viewMetrics: 'View metrics',
  accountSupport: 'Account support',
  suspension: 'Suspension',
};

export function formatAdminUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}:${ss} UTC`;
}

export function isAdminMetricsAccessLoss(err: unknown): err is AdminProblem {
  return (
    err instanceof AdminProblem &&
    (err.status === 401 ||
      (err.status === 403 &&
        ['staff_access_revoked', 'staff_access_required', 'insufficient_admin_permissions', 'owner_required'].includes(
          err.code,
        )))
  );
}

export function firstPermittedAdminSection(entry: AdminEntry): AdminSection | null {
  if (entry.role === 'owner' || entry.permissions.includes('viewMetrics')) return 'health';
  if (entry.permissions.includes('accountSupport')) return 'support';
  return null;
}

export function canAccessAdminSection(entry: AdminEntry, section: AdminSection | 'release-readiness'): boolean {
  if (entry.state !== 'active') return false;
  if (entry.role === 'owner') return true;
  if (section === 'health' || section === 'release-readiness' || section === 'adoption') return entry.permissions.includes('viewMetrics');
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

export type AuditOutcome = 'succeeded' | 'failed' | 'denied';

export type AuditEvent = {
  actorId: string;
  action: string;
  outcome: AuditOutcome;
  at: string;
  requestId: string;
  targetReference: string | null;
  reasonCode: string | null;
};

export type AuditPage = {
  items: AuditEvent[];
  nextCursor: string | null;
};

export type AuditActorOption = {
  actorId: string;
  role: AdminRole | null;
  state: 'active' | 'enrollmentRequired' | 'revoked' | null;
};

export type AuditActionOption = {
  action: string;
  label: string;
};

export type AuditOptions = {
  actors: AuditActorOption[];
  actions: AuditActionOption[];
};

export const DEFAULT_AUDIT_ACTIONS: readonly AuditActionOption[] = [
  { action: 'admin_bootstrap_owner', label: 'Bootstrap first Owner' },
  { action: 'admin_invite_create', label: 'Create staff invitation' },
  { action: 'admin_invite_redeem', label: 'Redeem staff invitation' },
  { action: 'admin_mfa_enroll_start', label: 'Start authenticator setup' },
  { action: 'admin_mfa_enroll_verify', label: 'Complete authenticator setup' },
  { action: 'admin_mfa_verify', label: 'Verify authenticator code' },
  { action: 'admin_mfa_recover', label: 'Recover admin MFA' },
  { action: 'admin_staff_mfa_reset', label: 'Reset staff authenticator' },
  { action: 'admin_operator_mfa_recover', label: 'Recover last Owner MFA via operator CLI' },
  { action: 'admin_staff_access_update', label: 'Update staff access' },
  { action: 'admin_staff_revoke', label: 'Revoke staff access' },
  { action: 'admin_support_lookup', label: 'Look up driver account' },
  { action: 'admin_support_message', label: 'Send driver support message' },
  { action: 'admin_support_suspend', label: 'Suspend driver account' },
  { action: 'admin_support_reinstate', label: 'Reinstate driver account' },
  { action: 'admin_adoption_read', label: 'Read adoption aggregates' },
  { action: 'admin_audit_read', label: 'Read audit history' },
  { action: 'admin_access_denied', label: 'Access denied' },
];

export const APPROVED_AUDIT_REASON_LABELS: Record<string, string> = {
  ...Object.fromEntries(APPROVED_LIFECYCLE_REASONS.suspend.map((item) => [item.code, item.label])),
  ...Object.fromEntries(APPROVED_LIFECYCLE_REASONS.reinstate.map((item) => [item.code, item.label])),
  verification: 'Verification message requested',
  recovery: 'Recovery message requested',
  not_found: 'Target not found',
  rate_limited: 'Rate limit reached',
  invalid_recovery_code: 'Recovery code rejected',
  recovery_code_used: 'Recovery code already used',
  idempotency_conflict: 'Idempotency key conflict',
  not_eligible: 'Account not eligible',
  lifecycle_conflict: 'Account status conflict',
  invalid_reason_code: 'Reason code rejected',
  owner_required: 'Owner access required',
  insufficient_admin_permissions: 'Missing required permission',
  fresh_mfa_required: 'Fresh authenticator verification required',
  mfa_required: 'Authenticator verification required',
  mfa_enrollment_required: 'Authenticator setup required',
  staff_access_revoked: 'Staff access revoked',
  staff_access_conflict: 'Staff permissions version conflict',
  owner_mfa_required: 'Authenticator setup required for Owner role',
  last_owner_required: 'Last active Owner protected',
  cannot_reset_own_mfa: 'Cannot reset own authenticator',
  resource_unavailable: 'Target resource unavailable',
  target_unavailable: 'Target administrator unavailable',
  admin_already_exists: 'Administrator already exists',
  enrollment_expired: 'Authenticator setup expired',
  enrollment_unavailable: 'Authenticator setup superseded or unavailable',
  enrollment_already_completed: 'Authenticator setup already completed',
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
