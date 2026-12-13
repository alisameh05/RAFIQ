export type RuntimeEnv = Record<string, string | undefined>;

export function isLocalLiveMode(env: RuntimeEnv = process.env): boolean {
  return env.RAFIQ_MODE === 'local-live';
}

export function resolveAccountApiOrigin(env: RuntimeEnv = process.env): string | null {
  const origin = env.RAFIQ_ACCOUNT_API_ORIGIN;
  if (origin === 'http://127.0.0.1:8000' && (env.NODE_ENV !== 'production' || isLocalLiveMode(env))) {
    return origin;
  }
  try {
    const url = new URL(origin ?? '');
    return url.protocol === 'https:' && url.origin === origin ? origin : null;
  } catch {
    return null;
  }
}

/**
 * In local-live mode, monitoring must always default to the live laptop webcam
 * and verified cpu-v1 vision bundle rather than synthetic cue fixtures.
 */
export function monitoringFixtureEnabled(env: RuntimeEnv = process.env): boolean {
  if (isLocalLiveMode(env)) return false;
  return env.RAFIQ_MONITORING_FIXTURE === '1';
}
