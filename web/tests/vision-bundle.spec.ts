import { expect, test } from '@playwright/test';
import path from 'node:path';
import bundlePin from '../app/account/vision-bundle-pin.json';

const localOrigin = process.env.RAFIQ_LANDING_PENDING_ORIGIN ?? process.env.RAFIQ_VISION_TEST_ORIGIN;

test.describe('shipped CPU vision bundle in Chromium', () => {
  test.skip(!localOrigin, 'Requires the isolated local web fixture.');

  test('verifies every asset and runs the initialized worker offline', async ({ context, page }) => {
    test.setTimeout(60_000);
    await page.goto(localOrigin + '/vision/verification');
    await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
    const status = page.getByRole('status');
    await expect(status).toHaveText(/^(Initialized|Verification failed|Initialization failed)/, { timeout: 40_000 });
    await expect(status).toHaveText('Initialized ' + bundlePin.sha256, { timeout: 600 });
    await context.setOffline(true);
    await page.getByLabel('Reference image').setInputFiles(path.join(process.cwd(), 'tests/fixtures/nanodet-phone.png'));
    await expect(page.getByRole('status')).toHaveText('Face, hand and object analysis completed', { timeout: 8_000 });
    const telemetry = JSON.parse(await page.getByTestId('vision-telemetry').textContent() ?? '{}');
    expect(telemetry.detector).toBe('yolox');
  });

  test('rejects corrupt and missing model bytes before initializing', async ({ page }) => {
    await page.route('**/face_landmarker.task', (route) => route.fulfill({ body: 'corrupted' }));
    await page.goto(localOrigin + '/vision/verification');
    await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
    await expect(page.getByRole('status')).toHaveText('Verification failed');
    await expect(page.getByLabel('Reference image')).toBeDisabled();
    await page.unroute('**/face_landmarker.task');
    await page.route('**/yolox_nano.onnx', (route) => route.fulfill({ body: 'corrupted-yolo' }));
    await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
    await expect(page.getByRole('status')).toHaveText('Verification failed');
    await expect(page.getByLabel('Reference image')).toBeDisabled();
    await page.unroute('**/yolox_nano.onnx');
    await page.route('**/hand_landmarker.task', (route) => route.fulfill({ status: 404 }));
    await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
    await expect(page.getByRole('status')).toHaveText('Verification failed');
    await expect(page.getByLabel('Reference image')).toBeDisabled();
  });
});
