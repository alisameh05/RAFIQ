import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const origin = process.env.RAFIQ_MCP_ORIGIN;

test('reference client completes consent, driver report review and independent revocation at narrow reflow', async ({
  page, context,
}) => {
  test.skip(!origin, 'Start the loopback MCP fixture and set RAFIQ_MCP_ORIGIN.');
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });

  const client = spawn(process.env.RAFIQ_MCP_PYTHON ?? 'python', [
    path.resolve('../ops/validation/mcp_reference_client.py'), '--endpoint', origin + '/mcp', '--print-url', '--exercise-reads',
    '--exercise-report', '10000000-0000-4000-8000-000000000003', '--submit-report',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const finished = once(client, 'exit');
  let output = '';
  let errors = '';
  client.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  client.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });

  try {
    const authorization = () => output.match(/https?:\/\/[^\s]+/)?.[0];
    await expect.poll(() => {
      if (client.exitCode !== null) {
        throw new Error(`Reference client exited before authorization (${client.exitCode}).\n${errors}`);
      }
      return authorization();
    }, { timeout: 15_000 }).toBeTruthy();
    await page.goto(authorization()!);
    await page.getByRole('button', { name: 'Sign in as Driver A' }).press('Enter');
    await expect(page.getByText('RAFIQ Reference Client · reference-client.example')).toBeVisible();
    await expect(page.getByText('http://127.0.0.1:8766/callback', { exact: true })).toBeVisible();
    const read = page.getByRole('checkbox', { name: 'Read driving data' });
    const author = page.getByRole('checkbox', { name: 'Author reports' });
    const allow = page.getByRole('button', { name: 'Allow selected permissions' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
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
    const [exitCode] = await finished;
    expect(exitCode, errors).toBe(0);
    const evidence = output.split(/\r?\n/).filter(line => !line.startsWith('Open this one-time'));
    expect(evidence).toContain('RAFIQ Reference Client 1.1.0 | Streamable HTTP 2026-07-28');
    expect(evidence).toContain('Granted: driving:read reports:author | refreshed: driving:read reports:author | tools: ' +
      "['list_sessions', 'get_session_summary', 'get_session_analytics', 'list_session_events', " +
      "'start_report', 'get_report_status', 'get_report_inputs', 'submit_report_draft']");
    expect(evidence).toContain('Driving reads: 3 sessions, 2 with metrics, 2 events');
    expect(evidence).toContain('Report evidence: session-1, 3 figures');
    expect(evidence).toContain('Report draft: stale template rejected, corrected draft published for driver review');

    const nextClient = spawn(process.env.RAFIQ_MCP_PYTHON ?? 'python', [
      path.resolve('../ops/validation/mcp_reference_client.py'), '--endpoint', origin + '/mcp', '--print-url',
      '--scope', 'reports:author', '--exercise-report', '10000000-0000-4000-8000-000000000003',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const nextFinished = once(nextClient, 'exit');
    let nextOutput = '';
    let nextErrors = '';
    nextClient.stdout.setEncoding('utf8').on('data', (chunk: string) => { nextOutput += chunk; });
    nextClient.stderr.setEncoding('utf8').on('data', (chunk: string) => { nextErrors += chunk; });
    try {
      const nextAuthorization = () => nextOutput.match(/https?:\/\/[^\s]+/)?.[0];
      await expect.poll(nextAuthorization, { timeout: 15_000 }).toBeTruthy();
      await page.goto(nextAuthorization()!);
      await page.getByRole('checkbox', { name: 'Author reports' }).press('Space');
      await page.getByRole('button', { name: 'Allow selected permissions' }).press('Enter');
      await page.getByRole('link', { name: 'Return to client' }).press('Enter');
      const [nextExit] = await nextFinished;
      expect(nextExit, nextErrors).toBe(0);
    } finally {
      nextClient.kill();
    }

    await page.goto(origin + '/account/reports?limit=1');
    await expect(page.getByText('Processing', { exact: true })).toBeVisible();
    const loadMore = page.getByRole('link', { name: 'Load more reports' });
    await loadMore.press('Enter');
    const report = page.getByRole('link', { name: /Review report · Session report/ }).first();
    await expect(report).toBeVisible();
    await expect(page.getByText('Ready to review').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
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
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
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
    await exportMenu.press('ArrowDown');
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
      await expect(pdfRow.getByRole('status')).toHaveText('PDF ready to download', { timeout: 15_000 });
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
    await expect(wordRow.getByRole('status')).toHaveText('Word document ready to download', { timeout: 15_000 });
    await expect(pdfRow.getByText(/Download links last five minutes/)).toBeVisible();
    await expect(wordRow.getByText(/Download links last five minutes/)).toBeVisible();
    const downloadingWord = page.waitForEvent('download');
    await wordRow.getByRole('link', { name: 'Download Word (.docx)' }).press('Enter');
    const wordDownload = await downloadingWord;
    expect(wordDownload.suggestedFilename()).toBe('rafiq-report.docx');
    const wordFile = await open((await wordDownload.path())!, 'r');
    try {
      const signature = Buffer.alloc(4);
      await wordFile.read(signature, 0, signature.length, 0);
      expect(signature).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    } finally {
      await wordFile.close();
    }
    const downloadLink = page.getByRole('link', { name: 'Download PDF' });
    const downloadUrl = await downloadLink.getAttribute('href');
    await page.route(origin + downloadUrl!, route => route.abort(), { times: 1 });
    await downloadLink.press('Enter');
    await expect(page.getByText('PDF download was interrupted. Select Download PDF to try again.')).toBeVisible();
    const downloading = page.waitForEvent('download');
    await downloadLink.press('Enter');
    const download = await downloading;
    expect(download.suggestedFilename()).toBe('rafiq-report.pdf');
    const file = await open((await download.path())!, 'r');
    try {
      const signature = Buffer.alloc(5);
      await file.read(signature, 0, signature.length, 0);
      expect(signature.toString()).toBe('%PDF-');
    } finally {
      await file.close();
    }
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
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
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
    await expect(page.getByRole('heading', { name: 'Author reports' })).toBeFocused();
    await expect(page.getByText('No active grant')).toBeVisible();
    await page.getByRole('button', { name: /Revoke report authoring for RAFIQ Reference Client/ }).press('Enter');
    await dialog.getByRole('button', { name: 'Revoke report authoring' }).press('Enter');
    await expect(page.getByText('Author reports revoked for RAFIQ Reference Client.')).toHaveAttribute('role', 'status');
    await expect(page.getByRole('heading', { name: 'MCP clients' })).toBeFocused();
  } finally {
    client.kill();
  }
});
