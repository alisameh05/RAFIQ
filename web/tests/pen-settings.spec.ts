import { expect, test } from '@playwright/test';
import { corsHeaders, installAnalysisAccount, respondToPreflight, signInFixture } from './analysis-fixture';
import { expectPenLayout } from './pen-fidelity';

const origin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const api = 'https://accounts.example.test/api/v1';

const recordingCatalog = {
  version: 'fixture-catalog-1',
  behaviors: {
    drowsiness: 'Drowsiness',
    distraction: 'Distraction',
    phoneUse: 'Phone use',
    eating: 'Eating',
    drinking: 'Drinking',
  },
};

test.beforeEach(async ({ page }) => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, 'pen-settings-driver');
  await installAnalysisAccount(page, { accountId: 'pen-settings-driver' });
});

test('D19 Profile matches Pen tokens, Settings sidebar/mobile selector, CompactArcLoader, and safe failure recovery', async ({ page }, info) => {
  let displayName = 'Nour Ahmed';
  let saveAttempts = 0;
  let releaseSave!: () => void;
  const holdSave = new Promise<void>(resolve => { releaseSave = resolve; });

  await page.route(api + '/account', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'PATCH') {
      saveAttempts += 1;
      if (saveAttempts === 1) {
        await holdSave;
        return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'account_unavailable' } });
      }
      displayName = route.request().postDataJSON().displayName;
    }
    return route.fulfill({
      headers: corsHeaders,
      json: {
        accountId: 'pen-settings-driver',
        verified: true,
        status: 'active',
        displayName,
        registeredEmail: 'nour.ahmed@example.net',
      },
    });
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/profile');

  const settingsNav = page.getByRole('navigation', { name: 'Settings', exact: true });
  await expect(settingsNav.getByRole('link', { name: 'Profile' })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.settings-selector')).toBeHidden();

  const input = page.getByLabel('Display name');
  await expect(input).toHaveValue('Nour Ahmed');
  await expect(input).toHaveCSS('background-color', 'rgb(24, 27, 24)');

  await expectPenLayout(page, page.locator('.entry'), info);

  // Mobile selector replaces desktop sidebar on narrow viewports
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.settings-navigation')).toBeHidden();
  const selector = page.locator('.settings-selector');
  await expect(selector).toBeVisible();
  await selector.locator('summary').click();
  await expect(selector.getByRole('link', { name: 'Monitoring' })).toBeVisible();
  await selector.locator('summary').click();

  await page.setViewportSize({ width: 1440, height: 900 });
  await input.fill('Nour A.');
  const save = page.getByRole('button', { name: 'Save changes' });
  await expect(save).toHaveCSS('background-color', 'rgb(255, 252, 225)');

  // Async save shows CompactArcLoader (static under reduced motion) and preserves draft on failure
  await save.click();
  const loader = save.locator('svg circle');
  await expect(loader).toBeVisible();
  await expect(loader).toHaveCSS('stroke', 'rgb(0, 186, 226)');
  await expect(loader).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(loader).toHaveCSS('animation-duration', '1s');
  releaseSave();

  await expect(page.getByRole('main').getByRole('alert')).toHaveText('Couldn’t save your display name');
  await expect(input).toHaveValue('Nour A.');
  await expect(loader).toHaveCount(0);

  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toHaveCount(1);
  await expect(input).toHaveValue('Nour A.');
});

test('D20 Monitoring settings clones DTYj5 controls, immediate withdrawal, and CompactArcLoader', async ({ page }, info) => {
  let storedPrefs = { cameraDeviceId: null as string | null, warningAudio: false, warningVisibility: 'default' as 'default' | 'enhanced' };
  let consent = {
    revision: 'consent-1',
    catalog: recordingCatalog,
    settings: { enabled: true, behaviors: ['drowsiness', 'distraction'], preSeconds: 3, postSeconds: 3 },
  };
  let releaseWithdraw!: () => void;
  const holdWithdraw = new Promise<void>(resolve => { releaseWithdraw = resolve; });

  await page.route(api + '/account/preferences', route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'PUT') storedPrefs = route.request().postDataJSON();
    return route.fulfill({ headers: corsHeaders, json: storedPrefs });
  });
  await page.route(api + '/recording-consent', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      if (body.settings.enabled === false) await holdWithdraw;
      consent = { ...consent, revision: 'consent-2', settings: body.settings };
    }
    return route.fulfill({ headers: corsHeaders, json: consent });
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/monitoring');

  await expect(page.getByRole('heading', { name: 'Monitoring settings' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('link', { name: 'Monitoring' }))
    .toHaveAttribute('aria-current', 'page');

  // Exercise DTYj5 switch, segmented radio, checkboxes, and duration stepper
  await page.getByRole('switch', { name: 'Warning audio' }).check();
  await page.getByRole('radio', { name: 'Enhanced visibility' }).check();
  await page.getByRole('button', { name: 'Increase before incident seconds' }).click();
  await expect(page.getByRole('combobox', { name: 'Before incident' })).toHaveValue('4');
  await page.getByRole('button', { name: 'Decrease after incident seconds' }).click();
  await expect(page.getByRole('combobox', { name: 'After incident' })).toHaveValue('2');

  await expectPenLayout(page, page.locator('.entry'), info);

  // Immediate withdrawal shows CompactArcLoader and keeps unrelated drafts intact
  const withdraw = page.getByRole('button', { name: 'Withdraw recording consent' });
  await withdraw.click();
  const withdrawLoader = page.getByRole('button', { name: 'Updating account…' }).locator('svg circle');
  await expect(withdrawLoader).toBeVisible();
  await expect(withdrawLoader).toHaveCSS('stroke', 'rgb(0, 186, 226)');
  releaseWithdraw();
  await expect(page.getByRole('region', { name: 'Incident recording' }).getByRole('status')).toHaveText('Recording off');
  await expect(page.getByRole('switch', { name: 'Warning audio' })).toBeChecked();
});

test('D21 Emergency contacts renders 2-column priority list, SpotlightCard previews, and location consent', async ({ page }, info) => {
  let snapshot = {
    messageTemplate: 'RAFIQ observed sustained signs of drowsiness for [driver name] at [time]. Please call [driver name] to check on them.',
    availableChannels: [{ channel: 'email', status: 'eligible' }],
    sharePreciseLocation: false,
    contacts: [
      { contactId: 'c1', name: 'Nadia Amin', email: 'nadia@example.com', destinationVersion: 'v1', channels: [{ channel: 'email', status: 'eligible' }] },
      { contactId: 'c2', name: 'Omar Sami', email: 'omar@example.com', destinationVersion: 'v1', channels: [{ channel: 'email', status: 'notQualified' }] },
    ],
  };

  await page.route(api + '/emergency/**', route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = route.request().url();
    if (url.endsWith('/location-consent') && route.request().method() === 'PUT') {
      snapshot = { ...snapshot, sharePreciseLocation: route.request().postDataJSON().sharePreciseLocation };
      return route.fulfill({ headers: corsHeaders, json: { sharePreciseLocation: snapshot.sharePreciseLocation } });
    }
    return route.fulfill({ headers: corsHeaders, json: snapshot });
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/emergency-contacts');

  await expect(page.getByRole('heading', { name: 'Emergency contacts' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Contact order' })).toBeVisible();

  // Verify 2-column desktop layout at both 1440px and 1024px (contacts left of alert preferences)
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const listBox = await page.getByRole('region', { name: 'Contacts' }).boundingBox();
    const previewBox = await page.getByRole('region', { name: 'Alert message preview' }).boundingBox();
    expect(listBox && previewBox && previewBox.x > listBox.x + 180).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  await expect(page.locator('.pen-emergency-preview-card')).toHaveCount(2);
  await expect(page.locator('.pen-emergency-preview-active')).toHaveCount(1);
  await expectPenLayout(page, page.locator('.entry'), info);

  const sharing = page.getByRole('checkbox', { name: 'Share precise location with emergency contacts' });
  await sharing.click();
  await expect(sharing).toBeChecked();
  await expect(page.getByRole('status').filter({ hasText: 'Location sharing saved on.' })).toBeVisible();
  await expect(page.locator('.pen-emergency-preview-active')).toContainText('Example with location');
});

test('D22 Privacy renders consent rows, retention cards, disclosures, and AnimatedDialog account deletion', async ({ page }, info) => {
  let deleteAttempts = 0;
  let releaseDelete!: () => void;
  const holdDelete = new Promise<void>(resolve => { releaseDelete = resolve; });

  await page.route(api + '/account', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'DELETE') {
      deleteAttempts += 1;
      await holdDelete;
      return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'account_unavailable' } });
    }
    return route.fulfill({
      headers: corsHeaders,
      json: {
        accountId: 'pen-settings-driver',
        verified: true,
        status: 'active',
        displayName: 'Samira Hassan',
        registeredEmail: 'samira.hassan@example.org',
      },
    });
  });
  await page.route(api + '/account/deletion', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, json: { state: 'active' } }));
  await page.route(api + '/recording-consent', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({
      headers: corsHeaders,
      json: { revision: 'consent-1', catalog: recordingCatalog, settings: { enabled: true, behaviors: ['drowsiness'], preSeconds: 3, postSeconds: 3 } },
    }));
  await page.route(api + '/emergency/settings', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({
      headers: corsHeaders,
      json: { messageTemplate: 'Template', availableChannels: [], sharePreciseLocation: false, contacts: [] },
    }));

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/privacy');

  await expect(page.getByRole('region', { name: 'Incident recording' }).getByRole('status')).toHaveText('Allowed for selected incidents');
  await expect(page.getByRole('region', { name: 'Precise location sharing' }).getByRole('status')).toHaveText('Off');
  await expect(page.getByRole('rowheader', { name: 'Clip waiting to upload' })).toBeVisible();
  await expect(page.getByRole('rowheader', { name: 'Report download link' })).toBeVisible();

  await expectPenLayout(page, page.locator('.entry'), info);

  // Accordion disclosure toggles independently
  const clipsQ = page.getByRole('button', { name: 'What happens to clips waiting to upload?' });
  await expect(clipsQ).toHaveAttribute('aria-expanded', 'false');
  await clipsQ.click();
  await expect(clipsQ).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText(/Sync retries cannot restore expired or deleted footage/)).toBeVisible();

  // AnimatedDialog account deletion: strict focus trap, Escape return, CompactArcLoader, and retry state
  const opener = page.getByRole('button', { name: 'Delete account', exact: true });
  await opener.click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete your RAFIQ account?' });
  await expect(dialog).toBeVisible();
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  const confirm = dialog.getByRole('button', { name: 'Delete account' });
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(confirm).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();

  await opener.click();
  await confirm.click();
  await expect(dialog.locator('svg circle').first()).toBeVisible();
  releaseDelete();
  await expect(dialog.getByRole('alert')).toContainText('deletion outcome is unknown');
  expect(deleteAttempts).toBe(1);
});
