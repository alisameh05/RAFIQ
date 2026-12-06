import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Download, type Page, type Route } from '@playwright/test';

const origin = process.env.RAFIQ_MCP_ORIGIN;
const python = process.env.RAFIQ_MCP_PYTHON ?? 'python';
const clientScript = path.resolve('../ops/validation/mcp_reference_client.py');
const exportReader = path.resolve('../ops/validation/j6_export_text.py');
const authorTools = "['start_report', 'get_report_status', 'get_report_inputs', 'submit_report_draft']";
const revised = 'Report draft: stale template rejected, corrected draft published for driver review';

function referenceClient(...args: string[]) {
  const client = spawn(python, [clientScript, '--endpoint', origin + '/mcp', '--print-url', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const finished = once(client, 'close');
  void finished.catch(() => {}); // The caller reports startup errors through open() or evidence().
  let startupError: Error | undefined;
  client.on('error', error => { startupError = error; });
  let output = '';
  let errors = '';
  client.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  client.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
  return {
    stop: () => client.kill(),
    async open(page: Page) {
      const authorization = () => output.match(/https?:\/\/[^\s]+/)?.[0];
      await expect.poll(() => {
        if (startupError) throw startupError;
        if (client.exitCode !== null) throw new Error(errors || 'Reference client exited before authorization.');
        return Boolean(authorization());
      }, { timeout: 15_000 }).toBe(true);
      await page.goto(authorization()!);
    },
    async evidence() {
      const [exitCode] = await finished;
      expect(exitCode, errors).toBe(0);
      return output.split(/\r?\n/).filter(line => !line.startsWith('Open this one-time'));
    },
  };
}

async function checkReflow(page: Page) {
  const width = () => page.evaluate(() => document.documentElement.scrollWidth);
  expect(await width()).toBeLessThanOrEqual(320);
  expect(await page.evaluate(() => ({
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    runningAnimations: document.getAnimations().filter(animation => animation.playState === 'running').length,
  }))).toEqual({ reducedMotion: true, runningAnimations: 0 });
  await page.setViewportSize({ width: 640, height: 720 });
  await page.evaluate(() => { document.body.style.zoom = '2'; });
  try {
    expect(await width()).toBeLessThanOrEqual(640);
    if (await page.getByRole('main').count()) {
      await page.getByRole('main').focus();
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement?.matches(':focus-visible'))).toBe(true);
      await expect(page.locator(':focus-visible')).toBeInViewport();
    }
  } finally {
    await page.evaluate(() => { document.body.style.zoom = ''; });
    await page.setViewportSize({ width: 320, height: 720 });
  }
}

async function downloadReport(page: Page, label: string) {
  const downloading = page.waitForEvent('download');
  await page.getByRole('link', { name: label }).press('Enter');
  return downloading;
}

const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();


function publishedJob(evidence: string[]) {
  const job = evidence.find(line => line.startsWith('Published job: '))?.slice('Published job: '.length);
  if (!job) throw new Error('Reference client did not return the published job.');
  return job;
}

function reviewFor(page: Page, job: string) {
  return page.locator('[data-job=' + JSON.stringify(job) + ']').getByRole('link', { name: /Review report/ });
}

async function compareDownloads(page: Page, pdf: Download, word: Download, trend = false) {
  const options = { encoding: 'utf8' as const, timeout: 30_000 };
  const pdfPath = (await pdf.path())!;
  const wordPath = (await word.path())!;
  const [pdfBytes, wordBytes] = await Promise.all([readFile(pdfPath), readFile(wordPath)]);
  expect(pdf.suggestedFilename()).toBe('rafiq-report.pdf');
  expect(word.suggestedFilename()).toBe('rafiq-report.docx');
  expect(pdfBytes.subarray(0, 5).toString()).toBe('%PDF-');
  expect(wordBytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const container = process.env.RAFIQ_MCP_RENDER_CONTAINER;
  const pdfPython = process.env.RAFIQ_MCP_PDF_PYTHON;
  const pdfText = container
    ? execFileSync('docker', ['exec', '-i', container, 'pdftotext', '-layout', '-', '-'], { ...options, input: pdfBytes })
    : pdfPython ? execFileSync(pdfPython, [exportReader, 'pdf', pdfPath], options)
    : execFileSync('pdftotext', ['-layout', pdfPath, '-'], options);
  const wordText = execFileSync(python, [exportReader, 'docx', wordPath], options);
  // Exports are delivered while the evidence panels are collapsed. Open them to read the same fields on D18.
  for (const summary of await page.getByText('Show evidence', { exact: true }).all()) {
    if (!await summary.evaluate(el => (el.parentElement as HTMLDetailsElement).open)) await summary.press('Enter');
  }
  const reviewText = await page.getByRole('main').innerText();
  const expected = trend ? [
    'Personal trend report', 'personal-trend-1', 'synthetic-trend-1', 'Denominator 2 sessions',
    'Equal-weight mean across sessions with measurable coverage.', 'Source 2, Source 3',
    'Mean usable observation coverage describes the contributing sessions.',
    'Coverage is unavailable for the fully paused session.', 'synthetic-controlled-v1',
    'synthetic-annotations-v1', 'synthetic-scoring-v1', 'Synthetic controlled benchmark for the local fixture only.',
  ] : [
    'Session report', 'session-1', 'session-summary-v1', 'Denominator 8000 ms',
    'Source 1', 'Selected controlled session', 'This report describes one controlled session.',
    'Usable observation coverage describes the share of monitored time.',
    'The session recorded a qualifying incident.', 'The reported drowsiness duration covers observable intervals.',
  ];
  const figure = trend ? /([0-9.]+) ratio\. Equal-weight mean/ : /([0-9.]+) ratio\. Share of monitored time with usable observation/;
  const identity = await page.locator('.report-identity dd').allTextContents();
  const revisions = await page.locator('dd').filter({ hasText: /^[0-9a-f]{64}$/ }).allTextContents();
  expect(revisions.length).toBeGreaterThan(0);
  for (const [format, raw] of [['D18', reviewText], ['PDF', pdfText], ['Word', wordText]]) {
    const display = normalized(raw);
    for (const field of ['report-snapshot-1', 'report-input-1', ...expected, ...identity.map(normalized), ...new Set(revisions)]) {
      expect(display, format).toContain(field);
    }
    const value = display.match(figure)?.[1];
    expect(value, format).toBeDefined();
    expect(Math.abs(Number(value) - (trend ? 0.375 : 0.75)), format).toBeLessThanOrEqual(0.000001);
    if (trend) {
      for (const [label, first, second] of [
        ['True positives', 9, 6], ['False positives', 1, 2], ['True negatives', 8, 10],
        ['False negatives', 2, 2], ['Unusable frames', 4, 4],
      ] as const) {
        expect(display.match(new RegExp(label + ' (\\d+) (\\d+)(?![\\d.])'))?.slice(1).map(Number), format)
          .toEqual([first, second]);
      }
      for (const [label, first, second] of [
        ['Precision', 9 / 10, 6 / 8], ['Recall', 9 / 11, 6 / 8], ['F1', 18 / 21, 12 / 16],
        ['Accuracy', 17 / 20, 16 / 20], ['Coverage', 20 / 24, 20 / 24],
      ] as const) {
        const values = display.match(new RegExp(label + ' ([0-9.]+) ratio ([0-9.]+) ratio'));
        expect(Math.abs(Number(values?.[1]) - first), format).toBeLessThanOrEqual(0.000001);
        expect(Math.abs(Number(values?.[2]) - second), format).toBeLessThanOrEqual(0.000001);
      }
      for (const [label, value, unit] of [
        ['False warnings', 0.5, 'perHour'], ['p50', 550, 'ms'], ['p95', 950, 'ms'], ['maximum', 1000, 'ms'],
      ] as const) {
        expect(Math.abs(Number(display.match(new RegExp(label + ' ([0-9.]+) ' + unit))?.[1]) - value), format)
          .toBeLessThanOrEqual(0.000001);
      }
    } else {
      const incidents = display.match(/(\d+) count\. Distinct recorded incidents/)?.[1];
      const duration = display.match(/(\d+) ms\. Combined drowsiness time/)?.[1];
      expect(Number(incidents), format).toBe(1);
      expect(Number(duration), format).toBe(2000);
    }
  }
  if (process.env.RAFIQ_MCP_ARTIFACTS) {
    const prefix = path.join(process.env.RAFIQ_MCP_ARTIFACTS, trend ? 'trend' : 'session');
    await pdf.saveAs(prefix + '.pdf');
    await word.saveAs(prefix + '.docx');
  }
  console.log('J6 exported snapshot', new URL(page.url()).pathname.split('/').at(-1),
    { kind: trend ? 'trend' : 'session', pdf: createHash('sha256').update(pdfBytes).digest('hex'),
      docx: createHash('sha256').update(wordBytes).digest('hex') });
}


test('consent recovery keeps the chosen permissions when saving was interrupted', async ({ page }) => {
  test.skip(!origin, 'Start the loopback MCP fixture and set RAFIQ_MCP_ORIGIN.');
  await page.setViewportSize({ width: 320, height: 720 });

  const client = referenceClient();
  try {
    await client.open(page);
    await page.getByRole('button', { name: 'Sign in as Driver B' }).press('Enter');
    const read = page.getByRole('checkbox', { name: 'Read driving data' });
    const author = page.getByRole('checkbox', { name: 'Author reports' });
    const allow = page.getByRole('button', { name: 'Allow selected permissions' });
    await read.press('Space');
    const consentUrl = page.url();
    const dropSubmission = (route: Route) =>
      route.request().method() === 'POST' ? route.abort() : route.continue();
    await page.route(consentUrl, dropSubmission);

    await allow.press('Enter');
    const checkStatus = page.getByRole('link', { name: 'Check decision status' });
    await expect(checkStatus).toBeFocused();
    await expect(allow).toBeDisabled();
    await page.unroute(consentUrl, dropSubmission);
    await page.route(consentUrl + '/resolve', async route => {
      const resolved = await route.fetch();
      expect(resolved.status()).toBe(200);
      await route.abort();
    }, { times: 1 });
    await checkStatus.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Couldn’t check your decision. Check its status again.');
    await expect(allow).toBeDisabled();
    await expect(checkStatus).toBeFocused();
    await checkStatus.press('Enter');

    await expect(read).toBeChecked();
    await expect(author).not.toBeChecked();
    await expect(allow).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('RAFIQ hasn’t recorded this decision. Review your selection and try again.');
    await allow.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Access approved' })).toBeFocused();
    await expect(page.getByText('Permissions skipped in this request: Author reports.')).toBeVisible();
    await page.getByRole('link', { name: 'Return to client' }).press('Enter');
    expect((await client.evidence()).filter(Boolean)).toEqual([
      'RAFIQ Reference Client 1.2.0 | Streamable HTTP 2026-07-28',
      'Granted: driving:read | refreshed: driving:read | tools: ' +
        "['list_sessions', 'get_session_summary', 'get_session_analytics', 'list_session_events']",
    ]);
  } finally {
    client.stop();
  }
});

test('reference client completes consent, driver report review and independent revocation at narrow reflow', async ({
  page, context,
}) => {
  test.skip(!origin, 'Start the loopback MCP fixture and set RAFIQ_MCP_ORIGIN.');
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });

  const client = referenceClient('--exercise-reads',
    '--exercise-report', '10000000-0000-4000-8000-000000000003', '--submit-report');
  try {
    await client.open(page);
    await page.getByRole('button', { name: 'Sign in as Driver A' }).press('Enter');
    await expect(page.getByText('RAFIQ Reference Client · reference-client.example')).toBeVisible();
    await expect(page.getByText('http://127.0.0.1:8766/callback', { exact: true })).toBeVisible();
    const read = page.getByRole('checkbox', { name: 'Read driving data' });
    const author = page.getByRole('checkbox', { name: 'Author reports' });
    const allow = page.getByRole('button', { name: 'Allow selected permissions' });
    await checkReflow(page);
    await expect(allow).toBeDisabled();
    await expect(read).not.toBeChecked();
    await expect(author).not.toBeChecked();
    await page.getByText('Driving data details', { exact: true }).press('Enter');
    await expect(read).not.toBeChecked();
    await read.press('Space');
    await author.press('Space');
    const consentUrl = page.url();
    await page.route(consentUrl, async route => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const response = await context.request.post(consentUrl, {
        data: route.request().postData()!,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin! },
        maxRedirects: 0,
      });
      expect(response.status()).toBe(303);
      await route.abort();
    });
    await allow.press('Enter');
    const resolve = page.getByRole('link', { name: 'Check decision status' });
    await expect(resolve).toBeFocused();
    await resolve.press('Enter');
    const approval = page.getByText('Access approved', { exact: true });
    await expect(approval).toHaveAttribute('role', 'status');
    await expect(approval).toBeFocused();
    const receiptUrl = page.url();
    await page.route(receiptUrl + '/return', route => route.fulfill({
      status: 502, body: 'Return unavailable',
    }), { times: 1 });
    await page.getByRole('link', { name: 'Return to client' }).press('Enter');
    await expect(page.getByText('Return unavailable')).toBeVisible();
    await page.goto(receiptUrl);
    await expect(approval).toBeVisible();
    await page.getByRole('link', { name: 'Return to client' }).press('Enter');
    await expect(page.getByText('Return to the reference client terminal.')).toBeVisible();
    await checkReflow(page);
    const evidence = await client.evidence();
    expect(evidence).toContain('RAFIQ Reference Client 1.2.0 | Streamable HTTP 2026-07-28');
    expect(evidence).toContain('Granted: driving:read reports:author | refreshed: driving:read reports:author | tools: ' +
      "['list_sessions', 'get_session_summary', 'get_session_analytics', 'list_session_events', " + authorTools.slice(1));
    expect(evidence).toContain('Driving reads: 3 sessions, 2 with metrics, 2 events');
    expect(evidence).toContain('Report evidence: session-1, 3 figures');
    expect(evidence).toContain(revised);
    const sessionJob = publishedJob(evidence);

    const nextClient = referenceClient('--scope', 'reports:author',
      '--exercise-report', '10000000-0000-4000-8000-000000000003');
    try {
      await nextClient.open(page);
      await page.getByRole('checkbox', { name: 'Author reports' }).press('Space');
      await page.getByRole('button', { name: 'Allow selected permissions' }).press('Enter');
      await page.getByRole('link', { name: 'Return to client' }).press('Enter');
      expect(await nextClient.evidence()).toContain(
        'Granted: reports:author | refreshed: reports:author | tools: ' + authorTools);
    } finally {
      nextClient.stop();
    }

    await page.goto(origin + '/account/reports?limit=1');
    await expect(page.getByText('Processing', { exact: true })).toBeVisible();
    const loadMore = page.getByRole('link', { name: 'Load more reports' });
    await loadMore.press('Enter');
    const report = reviewFor(page, sessionJob);
    await expect(report).toBeVisible();
    await expect(page.getByText('Ready to review').first()).toBeVisible();
    await checkReflow(page);
    await report.press('Enter');
    await expect(page.getByRole('heading', { name: 'Session report', exact: true })).toBeFocused();
    await expect(page.getByText('0.75 ratio.', { exact: false })).toBeVisible();
    await expect(page.getByText(/Denominator 8000 ms/)).toBeVisible();
    const firstEvidence = page.getByText('Show evidence', { exact: true }).nth(0);
    const secondEvidence = page.getByText('Show evidence', { exact: true }).nth(1);
    await firstEvidence.press('Enter');
    await secondEvidence.press('Space');
    await expect(page.getByRole('link', { name: 'Source 1', exact: true })).toHaveCount(2);
    await page.getByRole('link', { name: 'Source 1', exact: true }).first().press('Enter');
    await expect(page.locator('#source-1')).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Limitations' })).toBeVisible();
    await checkReflow(page);
    await firstEvidence.press('Enter');
    await secondEvidence.press('Space');
    await expect(page.locator('.report-finding details[open]')).toHaveCount(0);
    const reportUrl = page.url();
    const exportUrl = origin + new URL(reportUrl).pathname.replace('/account/reports/', '/api/v1/reports/') + '/exports';
    let originalKey: string | undefined;
    await page.route(exportUrl, async route => {
      originalKey = route.request().headers()['idempotency-key'];
      const committed = await route.fetch();
      expect(committed.status()).toBe(202);
      await route.abort();
    }, { times: 1 });
    await expect(page.getByText('Downloaded files stay under your control.')).toBeVisible();
    const exportMenu = page.getByRole('button', { name: 'Export', exact: true });
    await expect(exportMenu).toHaveAttribute('aria-expanded', 'false');
    await exportMenu.focus();
    await expect(exportMenu).toBeFocused();
    await page.keyboard.press('ArrowDown');
    const pdf = page.getByRole('menuitem', { name: 'Export PDF' });
    await expect(pdf).toBeFocused();
    await pdf.press('Escape');
    await expect(exportMenu).toBeFocused();
    await exportMenu.press('Enter');
    await pdf.press('Enter');
    await expect(exportMenu).toBeFocused();
    await expect(page.getByText('PDF status could not be confirmed.')).toBeVisible();
    // Let Word start while the PDF request is being recovered. Route the first Word
    // status to a renderer failure so the browser retry path is exercised deterministically.
    let releaseWord!: () => void;
    const holdWord = new Promise<void>(resolve => { releaseWord = resolve; });
    let interceptWord = true;
    await page.route(exportUrl, async route => {
      if (!interceptWord || route.request().postDataJSON().format !== 'docx') {
        await route.continue();
        return;
      }
      interceptWord = false;
      const queued = await route.fetch();
      expect(queued.status()).toBe(202);
      const receipt = await queued.json();
      await page.route(origin + receipt.statusPath, statusRoute => statusRoute.fulfill({
        json: { format: 'docx', job: { state: 'failed' }, download: null },
      }), { times: 1 });
      await holdWord;
      await route.fulfill({ response: queued });
    });
    const wordRow = page.getByRole('region', { name: 'Word export' });
    const pdfRow = page.getByRole('region', { name: 'PDF export' });
    const word = page.getByRole('menuitem', { name: 'Export Word (.docx)' });
    let wordKey: string | undefined;
    try {
      await exportMenu.press('ArrowDown');
      await pdf.press('ArrowDown');
      await expect(word).toBeFocused();
      const preparingWord = page.waitForRequest(request =>
        request.url() === exportUrl && request.postDataJSON()?.format === 'docx');
      await word.press('Enter');
      wordKey = (await preparingWord).headers()['idempotency-key'];
      await expect(wordRow.getByRole('status')).toHaveText('Preparing Word document…');
      const replay = page.waitForRequest(request =>
        request.url() === exportUrl && request.postDataJSON()?.format === 'pdf');
      await page.getByRole('button', { name: 'Check PDF status' }).press('Enter');
      expect((await replay).headers()['idempotency-key']).toBe(originalKey);
      await expect(pdfRow.getByRole('status')).toHaveText('PDF ready to download', { timeout: 35_000 });
      await expect(wordRow.getByRole('status')).toHaveText('Preparing Word document…');
    } finally {
      releaseWord();
    }
    await expect(wordRow.getByRole('status')).toHaveText('Word preparation failed.');
    await expect(pdfRow.getByRole('link', { name: 'Download PDF' })).toBeVisible();
    const retry = page.waitForRequest(request =>
      request.url() === exportUrl && request.postDataJSON()?.format === 'docx');
    await wordRow.getByRole('button', { name: 'Retry Word export' }).press('Enter');
    expect((await retry).headers()['idempotency-key']).not.toBe(wordKey);
    await expect(wordRow.getByRole('status')).toHaveText('Word document ready to download', { timeout: 35_000 });
    await expect(pdfRow.getByText(/Download links last five minutes/)).toBeVisible();
    await expect(wordRow.getByText(/Download links last five minutes/)).toBeVisible();
    const wordDownload = await downloadReport(page, 'Download Word (.docx)');
    const downloadLink = page.getByRole('link', { name: 'Download PDF' });
    const downloadUrl = await downloadLink.getAttribute('href');
    await page.route(origin + downloadUrl!, route => route.abort(), { times: 1 });
    await downloadLink.press('Enter');
    await expect(page.getByText('PDF download was interrupted. Select Download PDF to try again.')).toBeVisible();
    const pdfDownload = await downloadReport(page, 'Download PDF');
    await compareDownloads(page, pdfDownload, wordDownload);
    await page.getByRole('link', { name: 'Back to reports' }).press('Enter');
    await expect(report).toBeFocused();
    await page.goto(origin + '/account/reports?limit=1');
    await loadMore.press('Enter');
    await report.press('Enter');
    await page.goBack();
    await expect(report).toBeFocused();
    const other = await page.context().browser()!.newPage();
    try {
      await other.goto(origin + '/account/reports');
      await other.getByRole('button', { name: 'Sign in as Driver B' }).press('Enter');
      await expect(other.getByRole('heading', { name: 'No reports available' })).toBeVisible();
      await expect(other.getByRole('link', { name: 'Open Connections' })).toBeVisible();
      await other.goto(reportUrl);
      await expect(other.getByRole('heading', { name: 'Report unavailable' })).toBeFocused();
      for (const [clientPage, clientArgs] of [[other, []], [page, ['--second-client']]] as const) {
        const probe = referenceClient('--scope', 'reports:author', '--check-unavailable-job', sessionJob, ...clientArgs);
        try {
          await probe.open(clientPage);
          await clientPage.getByRole('checkbox', { name: 'Author reports' }).press('Space');
          await clientPage.getByRole('button', { name: 'Allow selected permissions' }).press('Enter');
          await clientPage.getByRole('link', { name: 'Return to client' }).press('Enter');
          expect(await probe.evidence()).toContain('Report job unavailable to this account or client');
        } finally {
          probe.stop();
        }
      }
    } finally {
      await other.close();
    }

    await page.goto(origin + '/account/reports?limit=1');
    const staleReview = await context.newPage();
    const switched = await context.newPage();
    try {
      await staleReview.goto(reportUrl);
      await expect(staleReview.getByRole('heading', { name: 'Findings' })).toBeVisible();
      await switched.goto(origin + '/account/connections');
      await switched.getByRole('button', { name: 'Switch to Driver B' }).press('Enter');
      await expect(switched.getByText('Signed in as Driver B')).toBeVisible();
      if (await loadMore.isVisible()) await loadMore.press('Enter');
      await expect(page.getByRole('heading', { name: 'No reports available' })).toBeVisible();
      await staleReview.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(staleReview.getByRole('heading', { name: 'Report unavailable' })).toBeFocused();
      await expect(staleReview.getByRole('heading', { name: 'Findings' })).toHaveCount(0);
      await expect(staleReview.getByRole('button', { name: 'Export', exact: true })).toHaveCount(0);
      await switched.goto(origin + '/account/connections');
      await switched.getByRole('button', { name: 'Switch to Driver A' }).press('Enter');
      await expect(switched.getByText('Signed in as Driver A')).toBeVisible();
    } finally {
      await staleReview.close();
      await switched.close();
    }

    await page.goto(origin + '/account/connections');
    await expect(page.getByRole('heading', { name: 'Connections' })).toBeFocused();
    await checkReflow(page);
    const copy = page.getByRole('button', { name: 'Copy endpoint' });
    await copy.press('Enter');
    await expect(page.getByText('Endpoint copied', { exact: true })).toBeVisible();
    await expect(copy).toBeFocused();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(origin + '/mcp');
    await page.getByText('Setup instructions').press('Enter');
    await expect(page.getByText(/Start authorization from that client/)).toBeVisible();

    const revoke = page.getByRole('button', { name: /Revoke read access for RAFIQ Reference Client/ });
    await revoke.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(revoke).toBeFocused();
    await revoke.press('Enter');
    await dialog.getByRole('button', { name: 'Revoke read access' }).press('Enter');
    const receipt = page.getByText('Read driving data revoked for RAFIQ Reference Client.');
    await expect(receipt).toHaveAttribute('role', 'status');
    const primary = page.getByRole('article').filter({
      has: page.getByRole('heading', { name: 'RAFIQ Reference Client', exact: true }),
    });
    await expect(primary.getByRole('heading', { name: 'Author reports' })).toBeFocused();
    await expect(primary.getByText('No active grant')).toBeVisible();
    await page.getByRole('button', { name: /Revoke report authoring for RAFIQ Reference Client/ }).press('Enter');
    await dialog.getByRole('button', { name: 'Revoke report authoring' }).press('Enter');
    await expect(page.getByText('Author reports revoked for RAFIQ Reference Client.')).toHaveAttribute('role', 'status');
    await expect(page.getByRole('heading', { name: 'MCP clients' })).toBeFocused();
    await expect(page.getByText('Second Reference Client', { exact: true })).toBeVisible();
  } finally {
    client.stop();
  }
});

test('author-only reference client publishes a trend and the owner downloads both checked formats', async ({ page }) => {
  test.skip(!origin, 'Start the loopback MCP fixture and set RAFIQ_MCP_ORIGIN.');
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const client = referenceClient('--exercise-trend', '--submit-report');
  try {
    await client.open(page);
    await page.getByRole('button', { name: 'Sign in as Driver A' }).press('Enter');
    await expect(page.getByRole('checkbox', { name: 'Read driving data' })).not.toBeChecked();
    await page.getByRole('checkbox', { name: 'Author reports' }).press('Space');
    await page.getByRole('button', { name: 'Allow selected permissions' }).press('Enter');
    await page.getByRole('link', { name: 'Return to client' }).press('Enter');
    const evidence = await client.evidence();
    expect(evidence).toContain('Granted: reports:author | refreshed: reports:author | tools: ' + authorTools);
    expect(evidence).toContain('Report evidence: personal-trend-1, 1 figures');
    expect(evidence).toContain(revised);
    await page.goto(origin + '/account/reports');
    const report = reviewFor(page, publishedJob(evidence));
    await report.press('Enter');
    await expect(page.getByRole('heading', { name: 'Personal trend report', exact: true })).toBeFocused();
    await checkReflow(page);
    const benchmark = page.getByRole('region', { name: 'Benchmark figures' });
    await benchmark.press('ArrowRight');
    await expect(benchmark).toBeFocused();
    const menu = page.getByRole('button', { name: 'Export', exact: true });
    await menu.focus();
    await expect(menu).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.getByRole('menuitem', { name: 'Export PDF' }).press('Enter');
    await menu.press('ArrowDown');
    await page.getByRole('menuitem', { name: 'Export Word (.docx)' }).press('Enter');
    const pdf = await downloadReport(page, 'Download PDF');
    const word = await downloadReport(page, 'Download Word (.docx)');
    await compareDownloads(page, pdf, word, true);
  } finally {
    client.stop();
  }
});
