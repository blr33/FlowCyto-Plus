import { writeFcs } from '@flowcyto/cyto-core';
import { test, expect } from '@playwright/test';

const channel = (index: number, name: string, scatter: boolean) => ({
  index,
  name,
  stain: name,
  label: name,
  range: 262144,
  bits: 32,
  amplification: [0, 0] as [number, number],
  gain: 1,
  isScatterOrTime: scatter,
});
const makeFcs = (name: string) =>
  Buffer.from(
    writeFcs({
      version: 'FCS3.1',
      sampleName: name,
      modality: 'conventional',
      eventCount: 40,
      keywords: { $FIL: name },
      channels: [channel(1, 'FSC-A', true), channel(2, 'SSC-A', true), channel(3, 'CD3-A', false)],
      columns: [
        Float32Array.from({ length: 40 }, (_, i) => 50000 + i * 2000),
        Float32Array.from({ length: 40 }, (_, i) => 40000 + i * 1500),
        Float32Array.from({ length: 40 }, (_, i) => 1000 + i * 500),
      ],
    }),
  );

test.beforeEach(async ({ page, baseURL }) => {
  await page.context().routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
  await page.context().route(/^https?:\/\//, (route) =>
    new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort(),
  );
  await page.goto('/');
});

test('opens to a clean start screen; demos live under Tutorial', async ({ page }) => {
  await expect(page.getByTestId('welcome')).toBeVisible();
  await expect(page.getByTestId('gate-count')).toHaveCount(0);
  await expect(page.getByTestId('demo-card-pbmc')).toHaveCount(0);
  await page.getByTestId('welcome-tutorial').click();
  await page.getByTestId('tutorial-modal').getByTestId('demo-card-pbmc').click();
  await expect(page.getByTestId('welcome')).toHaveCount(0);
  await expect(page.getByTestId('gate-count')).toHaveText('1,061');
  // The new-project dialog is upload-only; demos and settings are elsewhere.
  await page.getByTestId('header-open-data').click();
  const modal = page.getByTestId('migration-modal');
  await expect(modal.locator('.drop')).toBeVisible();
  await expect(modal.getByTestId('demo-card-pbmc')).toHaveCount(0);
  await expect(modal).not.toContainText('Migration source');
  await modal.getByRole('button', { name: 'Close' }).click();
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.getByTestId('header-settings').click();
  await expect(page.getByTestId('settings-modal').getByTestId('import-source')).toBeVisible();
});

test('uploading files from the start screen opens them as a new project', async ({ page }) => {
  await page.getByTestId('welcome-file-input').setInputFiles({
    name: 'wsp-only.wsp',
    mimeType: 'application/xml',
    buffer: Buffer.from('<Workspace/>'),
  });
  await expect(page.getByTestId('welcome')).toBeVisible();
  await page.getByTestId('project-name').fill('Ben T cell panel');
  await page.getByTestId('welcome-file-input').setInputFiles({
    name: 'DonorA.fcs',
    mimeType: 'application/octet-stream',
    buffer: makeFcs('DonorA.fcs'),
  });
  await expect(page.getByTestId('welcome')).toHaveCount(0);
  await expect(page.getByTestId('sample-0')).toContainText('DonorA');
  await expect(page.getByTestId('fixture-switcher')).toHaveValue('local');
  await expect(page.getByTestId('sidebar-project-name')).toHaveValue('Ben T cell panel');
  await page.getByTestId('sidebar-project-name').fill('Panel v2');
  const download = page.waitForEvent('download');
  await page.getByTestId('header-save-workspace').click();
  expect((await download).suggestedFilename()).toBe('Panel v2.flowcyto.json');
});
