import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureApi as api,
  analysisFixtureOrigin as origin,
  corsHeaders,
  installAnalysisAccount,
  respondToPreflight,
  signInFixture,
} from './analysis-fixture';

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

async function checkViewportReflow(page: Page, width: number, zoom = 1) {
  await page.setViewportSize({ width, height: 800 });
  if (zoom !== 1) {
    await page.evaluate((value) => {
      document.body.style.zoom = String(value);
    }, zoom);
  }
  try {
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(width);
    await page.getByRole('heading', { level: 1 }).focus();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.matches(':focus-visible'))).toBe(true);
    await expect(page.locator(':focus-visible')).toBeInViewport();
  } finally {
    if (zoom !== 1) {
      await page.evaluate(() => {
        document.body.style.zoom = '';
      });
    }
  }
}

const syntheticEmail = 'synthetic.driver@example.test';

async function installAccountWithEmail(page: Page) {
  const accountId = await installAnalysisAccount(page);
  // Registered later, so it takes precedence over the shared /account route.
  await page.route(api + '/account', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({
        headers: corsHeaders,
        json: {
          accountId, acceptedVersion: 'controlled-use-1', status: 'active',
          verified: true, registeredEmail: syntheticEmail, displayName: null,
        },
      }));
}

test('D23 Local MCP Client Gallery switches clients by keyboard, validates tunnel URLs, copies snippets, and revokes grants independently', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signInFixture(page, 'mcp-gallery');
  await installAccountWithEmail(page);
  const driverNavigation = page.getByRole('navigation', { name: 'Driver workspace' });

  let grants = [
    {
      grantId: 'grant-read-1',
      clientId: 'https://reference-client.example/metadata.json',
      clientName: 'RAFIQ Reference Client',
      scope: 'driving:read',
      grantedAt: '2026-12-13T18:00:00Z',
    },
    {
      grantId: 'grant-author-1',
      clientId: 'https://reference-client.example/metadata.json',
      clientName: 'RAFIQ Reference Client',
      scope: 'reports:author',
      grantedAt: '2026-12-13T18:00:00Z',
    },
  ];

  await page.route(api + '/connections/chat', (route) =>
    route.request().method() === 'OPTIONS'
      ? respondToPreflight(route)
      : route.fulfill({ headers: corsHeaders, json: { providers: [] } }),
  );
  await page.route(api + '/connections/mcp**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.pathname === '/api/v1/connections/mcp') {
      return route.fulfill({
        headers: corsHeaders,
        json: {
          endpoint: 'http://127.0.0.1:8000/mcp',
          tunnelEndpoint: null,
          availableScopes: ['driving:read', 'reports:author'],
          grants,
        },
      });
    }
    if (route.request().method() === 'DELETE' && url.pathname.startsWith('/api/v1/connections/mcp/grants/')) {
      const id = url.pathname.split('/').pop()!;
      grants = grants.filter((entry) => entry.grantId !== id);
      return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, json: { code: 'resource_unavailable' } });
  });

  await page.goto(origin + '/account/connections');
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(driverNavigation).toBeVisible();
  await expect(page.locator('.driver-identity')).toHaveCount(0);

  const gallery = page.getByRole('region', { name: 'Local MCP Client Gallery' });
  await expect(gallery).toContainText('http://127.0.0.1:8000/mcp');

  // Keyboard tablist traversal across all 5 clients
  const claudeTab = gallery.getByRole('tab', { name: 'Claude Desktop' });
  await claudeTab.focus();
  await expect(gallery.getByRole('tabpanel')).toContainText('mcp-remote');
  await expect(gallery.getByRole('tabpanel')).toContainText('"http://127.0.0.1:8000/mcp", "--protocol", "auto"');

  await page.keyboard.press('ArrowRight');
  await expect(gallery.getByRole('tab', { name: 'Cursor' })).toBeFocused();
  await expect(gallery.getByRole('tabpanel')).toContainText('.cursor/mcp.json');

  await page.keyboard.press('ArrowRight');
  await expect(gallery.getByRole('tab', { name: 'VS Code' })).toBeFocused();
  await expect(gallery.getByRole('tabpanel')).toContainText('"type": "http"');

  await page.keyboard.press('ArrowRight');
  await expect(gallery.getByRole('tab', { name: 'MCP Inspector' })).toBeFocused();
  await expect(gallery.getByRole('tabpanel')).toContainText('mcp_reference_client.py');

  await page.keyboard.press('ArrowRight');
  await expect(gallery.getByRole('tab', { name: 'Remote / Tunnel' })).toBeFocused();
  await expect(gallery.getByRole('tabpanel')).toContainText('cloudflared tunnel --url http://127.0.0.1:8000');

  // Tunnel URL validation and dynamic snippet update
  const tunnelInput = gallery.getByLabel('Optional HTTPS dev-tunnel URL (for remote MCP clients)');
  await tunnelInput.fill('http://insecure.example');
  await expect(gallery.getByRole('alert')).toContainText('https://');
  await tunnelInput.fill('https://demo-tunnel.trycloudflare.com');
  await expect(gallery.getByRole('tabpanel')).toContainText('https://demo-tunnel.trycloudflare.com/mcp');

  await gallery.getByRole('button', { name: 'Copy Remote / Tunnel config' }).click().catch(() => {});
  await expect(gallery.getByText(/Remote \/ Tunnel config copied|Couldn’t copy\./)).toBeVisible();

  await gallery.getByRole('button', { name: 'Reset tunnel URL' }).click();
  await expect(tunnelInput).toHaveValue('');

  // Independent grant revocation with Escape restore and focus move to surviving grant then heading
  const readRevoke = page.getByRole('button', { name: 'Revoke read access for RAFIQ Reference Client' });
  await readRevoke.click();
  const readDialog = page.getByRole('alertdialog', { name: 'Revoke read access for RAFIQ Reference Client?' });
  await expect(readDialog).toBeVisible();
  await expect(readDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(readDialog).toBeHidden();
  await expect(readRevoke).toBeFocused();

  await readRevoke.click();
  await readDialog.getByRole('button', { name: 'Revoke read access' }).click();
  await expect(page.locator('#mcp-revocation-status')).toContainText('Read driving data revoked for RAFIQ Reference Client.');
  const authorRevoke = page.getByRole('button', { name: 'Revoke report authoring for RAFIQ Reference Client' });
  await expect(authorRevoke).toBeFocused();

  await authorRevoke.click();
  const authorDialog = page.getByRole('alertdialog', { name: 'Revoke report authoring for RAFIQ Reference Client?' });
  await authorDialog.getByRole('button', { name: 'Revoke report authoring' }).click();
  await expect(page.getByText('No MCP clients have access.')).toBeVisible();
  await expect(page.locator('#connections-mcp-heading')).toBeFocused();

  await checkViewportReflow(page, 320);
  await checkViewportReflow(page, 640, 2);
});

test('D24 MCP consent recovery, D17 reports list, and D18 PDF/Word export plus withdrawal clearing', async ({ page }) => {
  await signInFixture(page, 'mcp-d24-d18');
  await installAccountWithEmail(page);
  const driverNavigation = page.getByRole('navigation', { name: 'Driver workspace' });

  let consentState = {
    ticket: 'ticket-synthetic-1234567890',
    clientId: 'https://reference-client.example/metadata.json',
    clientName: 'RAFIQ Reference Client',
    clientHost: 'reference-client.example',
    redirectUri: 'http://127.0.0.1:8766/callback',
    requestedScopes: ['driving:read', 'reports:author'],
    attempt: 0,
    decision: null as 'allow' | 'decline' | null,
    confirmedScopes: [] as string[],
    hasCode: false,
  };
  let failFirstDecision = true;
  let reportWithdrawn = false;
  let pdfReady = false;
  let docxReady = false;

  const reportId = '44444444-4444-4444-8444-444444444444';
  const snapshot = {
    reportId,
    kind: 'session',
    title: 'Session report',
    createdAt: '2026-12-13T18:00:00Z',
    expiresAt: '2027-01-12T18:00:00Z',
    version: 'report-snapshot-1',
    templateVersion: 'session-1',
    inputVersion: 'report-input-1',
    scope: { from: '2026-12-13', through: '2026-12-13', timeZone: 'UTC' },
    findings: [
      {
        claim: 'Usable observation coverage describes the share of monitored time.',
        evidenceIds: ['ev-1'],
        figures: [
          {
            label: 'Usable observation coverage',
            metric: { status: 'available', value: 0.9, unit: 'ratio', sampleSize: 1, denominator: 100000, reason: null },
            provenance: {
              inputRevision: 'sha256:abc',
              methodVersion: 'session-summary-v1',
              analysisVersion: 'session-summary-result-v1',
              observationUnit: 'session',
            },
            method: 'Share of monitored time with usable observation.',
            denominatorUnit: 'ms',
            sourceSessionIds: ['11111111-1111-4111-8111-111111111111'],
          },
        ],
      },
    ],
    sources: [
      {
        label: 'Selected controlled session',
        sessionId: '11111111-1111-4111-8111-111111111111',
        inputRevision: 'sha256:abc',
        methodVersion: 'session-summary-v1',
      },
    ],
    limitations: ['This report describes one controlled session.'],
    benchmark: {
      releaseId: 'synthetic-controlled-release-v1',
      scope: 'Synthetic controlled stationary evaluation',
      datasetVersion: 'synthetic-controlled-v1',
      warningDelayP95Ms: { status: 'available', value: 950, unit: 'ms' },
      overallCoverage: { status: 'available', value: 0.833, unit: 'ratio' },
      classes: [
        {
          behavior: 'drowsiness',
          precision: { status: 'available', value: 0.9, unit: 'ratio' },
          recall: { status: 'available', value: 0.818, unit: 'ratio' },
          f1: { status: 'available', value: 0.857, unit: 'ratio' },
        },
      ],
      limitations: ['Synthetic controlled benchmark for the local fixture only.'],
    },
  };

  await page.route(api + '/mcp/consent/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET') {
      return route.fulfill({ headers: corsHeaders, json: consentState });
    }
    if (url.pathname.endsWith('/resolve')) {
      consentState = { ...consentState, attempt: consentState.attempt + 1 };
      return route.fulfill({ headers: corsHeaders, json: { attempt: consentState.attempt } });
    }
    if (url.pathname.endsWith('/return')) {
      return route.fulfill({ headers: corsHeaders, json: { status: 'ready', redirectUri: consentState.redirectUri } });
    }
    if (failFirstDecision) {
      failFirstDecision = false;
      return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'request_failed' } });
    }
    const body = route.request().postDataJSON() as { decision: 'allow' | 'decline'; scopes: string[] };
    consentState = {
      ...consentState,
      decision: body.decision,
      confirmedScopes: body.scopes,
      hasCode: true,
    };
    return route.fulfill({
      headers: corsHeaders,
      json: { ...consentState, returnUrl: 'http://127.0.0.1:8766/callback?code=ok&state=s&iss=http%3A%2F%2F127.0.0.1%3A8000' },
    });
  });

  await page.route(api + '/reports**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    if (url.pathname === '/api/v1/reports') {
      return route.fulfill({
        headers: corsHeaders,
        json: {
          items: [
            {
              job: { jobId: 'job-1', state: reportWithdrawn ? 'withdrawn' : 'ready', reasonCode: null, updatedAt: '2026-12-13T18:01:00Z' },
              reportId: reportWithdrawn ? null : reportId,
              kind: 'session',
              createdAt: '2026-12-13T18:00:00Z',
              expiresAt: reportWithdrawn ? null : '2027-01-12T18:00:00Z',
            },
          ],
          nextCursor: null,
        },
      });
    }
    if (url.pathname === `/api/v1/reports/${reportId}`) {
      if (reportWithdrawn) {
        return route.fulfill({ status: 404, headers: corsHeaders, json: { code: 'report_withdrawn' } });
      }
      return route.fulfill({ headers: corsHeaders, json: snapshot });
    }
    if (url.pathname === `/api/v1/reports/${reportId}/exports` && route.request().method() === 'POST') {
      const { format } = route.request().postDataJSON() as { format: 'pdf' | 'docx' };
      return route.fulfill({
        status: 202,
        headers: corsHeaders,
        json: {
          job: { jobId: `exp-${format}`, state: 'queued', updatedAt: '2026-12-13T18:02:00Z', reasonCode: null },
          statusPath: `/api/v1/reports/${reportId}/exports/exp-${format}?requestKey=req-${format}`,
        },
      });
    }
    if (url.pathname.endsWith('/exports/exp-pdf')) {
      const ready = pdfReady;
      pdfReady = true;
      return route.fulfill({
        headers: corsHeaders,
        json: {
          exportId: 'exp-pdf',
          format: 'pdf',
          job: { jobId: 'exp-pdf', state: ready ? 'ready' : 'processing', updatedAt: '2026-12-13T18:02:05Z', reasonCode: null },
          download: ready ? { path: `/api/v1/reports/${reportId}/exports/exp-pdf/downloads/dl-pdf`, expiresAt: '2026-12-13T18:07:05Z' } : null,
        },
      });
    }
    if (url.pathname.endsWith('/exports/exp-docx')) {
      const ready = docxReady;
      docxReady = true;
      return route.fulfill({
        headers: corsHeaders,
        json: {
          exportId: 'exp-docx',
          format: 'docx',
          job: { jobId: 'exp-docx', state: ready ? 'ready' : 'processing', updatedAt: '2026-12-13T18:02:05Z', reasonCode: null },
          download: ready ? { path: `/api/v1/reports/${reportId}/exports/exp-docx/downloads/dl-docx`, expiresAt: '2026-12-13T18:07:05Z' } : null,
        },
      });
    }
    if (url.pathname.endsWith('/downloads/dl-pdf')) {
      return route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/pdf' },
        body: Buffer.from('%PDF-1.4\n%synthetic\n'),
      });
    }
    if (url.pathname.endsWith('/downloads/dl-docx')) {
      return route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        body: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, json: { code: 'resource_unavailable' } });
  });

  // D24 consent flow + interrupted decision recovery
  await page.goto(origin + '/account/mcp-authorize?ticket=ticket-synthetic-1234567890');
  await expect(page.getByText('Review access for RAFIQ Reference Client')).toBeVisible();
  // D24 uses the compact identity header (E6xoN): wordmark only, no workspace navigation.
  await expect(driverNavigation).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Skip to content' })).toHaveCount(0);
  const identityHeader = page.locator('header.driver-identity');
  await expect(identityHeader).toContainText('RAFIQ');
  await expect(identityHeader).not.toContainText(syntheticEmail);
  await expect(page.getByRole('main')).toContainText(syntheticEmail);
  await expect(identityHeader.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(page.getByText('Always private')).toBeVisible();
  const allowBtn = page.getByRole('button', { name: 'Allow selected' });
  await expect(allowBtn).toHaveAttribute('aria-disabled', 'true');

  await page.getByLabel('Read driving data').check();
  await expect(allowBtn).toHaveAttribute('aria-disabled', 'false');
  await allowBtn.click();
  await expect(page.locator('p.entry-error[role="alert"]')).toContainText('Check decision status');
  await page.getByRole('button', { name: 'Check decision status' }).click();
  // c5uNw: the status check confirmed the attempt was not saved, so the selection is kept for a retry.
  await expect(page.getByText('Your selection is preserved. Try saving your decision again.')).toBeVisible();
  await expect(page.getByLabel('Read driving data')).toBeChecked();
  await page.getByRole('button', { name: 'Retry saving decision' }).click();
  await expect(page.getByRole('heading', { name: 'Permissions approved for RAFIQ Reference Client' })).toBeVisible();

  // D17 Reports -> D18 Report review -> PDF & Word downloads -> withdrawal clearing
  await page.goto(origin + '/account/reports');
  await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
  await expect(driverNavigation).toBeVisible();
  await expect(page.locator('.driver-identity')).toHaveCount(0);
  await page.getByRole('link', { name: /Review report/ }).click();
  await expect(page.getByRole('heading', { name: 'Session report', level: 2 })).toBeVisible();
  await expect(page.getByText('Downloaded files stay under your control.')).toBeVisible();

  // Expand evidence disclosure (including source link) & verify benchmark summary section
  await page.getByText('Show evidence').click();
  await expect(page.getByText('session-summary-v1').first()).toBeVisible();
  await expect(page.locator('#report-benchmark')).toBeVisible();
  await expect(page.getByText('synthetic-controlled-release-v1')).toBeVisible();

  // Trigger PDF & Word exports via keyboard-accessible Export menu and download both
  await page.getByRole('button', { name: 'Export' }).click();
  const pdfItem = page.getByRole('menuitem', { name: 'Export PDF' });
  const docxItem = page.getByRole('menuitem', { name: 'Export Word (.docx)' });
  await expect(pdfItem).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(docxItem).toBeFocused();
  await page.keyboard.press('Home');
  await expect(pdfItem).toBeFocused();
  await pdfItem.click();
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: 'Export Word (.docx)' }).click();

  await expect(page.getByRole('button', { name: 'Download PDF' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Download Word (.docx)' })).toBeVisible({ timeout: 10_000 });

  const pdfDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF' }).click();
  expect((await pdfDownload).suggestedFilename()).toBe('rafiq-report.pdf');

  const docxDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download Word (.docx)' }).click();
  expect((await docxDownload).suggestedFilename()).toBe('rafiq-report.docx');

  // Simulate source deletion / withdrawal on reload
  reportWithdrawn = true;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Report withdrawn' })).toBeVisible();
});
