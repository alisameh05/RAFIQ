// Starts the built web app in RAFIQ_MODE=local-live with synthetic Clerk keys, then runs Playwright against it.
// Usage: node scripts/local-live-e2e.mjs [playwright args...]
// Requires a prior `npm run build`. Synthetic values only; no real credentials or camera data.
import { spawn } from 'node:child_process';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const port = Number(process.env.RAFIQ_LOCAL_LIVE_PORT ?? 3135);
const origin = 'http://localhost:' + port;
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();

const server = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '--hostname', 'localhost', '--port', String(port)], {
  env: {
    ...process.env,
    RAFIQ_MODE: 'local-live',
    // local-live must ignore the fixture flag; keeping it set proves the override.
    RAFIQ_MONITORING_FIXTURE: '1',
    RAFIQ_ACCOUNT_ENTRY: 'true',
    RAFIQ_ACCOUNT_API_ORIGIN: 'https://accounts.example.test',
    RAFIQ_CLERK_PROFILE_ENABLED: 'true',
    RAFIQ_WEB_ORIGIN: origin,
    CLERK_SECRET_KEY: 'sk_fixture-only',
    CLERK_JWT_KEY: publicKey,
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live_' + Buffer.from('clerk.example.test$').toString('base64'),
    NEXT_TELEMETRY_DISABLED: '1',
    CLERK_TELEMETRY_DISABLED: '1',
  },
  stdio: 'inherit',
});

function stop(code) {
  server.kill();
  process.exit(code);
}

server.on('exit', (code) => {
  console.error('local-live server exited early with code ' + code);
  process.exit(1);
});

let healthy = false;
for (let attempt = 0; attempt < 120 && !healthy; attempt++) {
  try {
    healthy = (await fetch(origin + '/healthz')).ok;
  } catch {
    // The server is still starting.
  }
  if (!healthy) await new Promise((resolve) => setTimeout(resolve, 250));
}
if (!healthy) {
  console.error('local-live server did not become healthy at ' + origin);
  stop(1);
}

const args = process.argv.slice(2);
const playwright = spawn(process.execPath, [require.resolve('@playwright/test/cli'), 'test', ...(args.length ? args : ['vision-upgrade.spec.ts'])], {
  env: {
    ...process.env,
    RAFIQ_LANDING_LOCAL: '',
    RAFIQ_LANDING_PENDING_ORIGIN: '',
    RAFIQ_LOCAL_LIVE_ORIGIN: origin,
    RAFIQ_LOCAL_CLERK_KEY: privateKey,
  },
  stdio: 'inherit',
});
playwright.on('exit', (code) => {
  server.removeAllListeners('exit');
  stop(code ?? 1);
});
