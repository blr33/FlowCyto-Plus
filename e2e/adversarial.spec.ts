import { writeFcs } from '@flowcyto/cyto-core';
import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    const errors: string[] = [];
    page.context().on('page', (window) => window.on('pageerror', (error) => errors.push(error.message)));
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.context().routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
    await page.context().route(/^https?:\/\//, (route) => {
      const url = route.request().url();
      if (new URL(url).origin === baseURL) return route.continue();
      errors.push('External request ' + url);
      return route.abort();
    });
    await page.goto('/');
    await expect(page.getByTestId('gate-count')).toHaveText('1,061');
    await use(page);
    expect(errors).toEqual([]);
  },
});

test('C-7: singular embedded $SPILLOVER shows inline error instead of white-screening Compensation tab', async ({
  page,
}) => {
  const fcsBytes = writeFcs({
    version: 'FCS3.0',
    sampleName: 'singular-spill.fcs',
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    eventCount: 20,
    channels: [
      {
        index: 1,
        name: 'FL1-A',
        stain: 'FITC',
        label: 'FITC (FL1-A)',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
      {
        index: 2,
        name: 'FL2-A',
        stain: 'PE',
        label: 'PE (FL2-A)',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
    ],
    columns: [
      Float32Array.from({ length: 20 }, (_, i) => (i + 1) * 1000),
      Float32Array.from({ length: 20 }, (_, i) => (i + 1) * 500),
    ],
    keywords: {
      $SPILLOVER: '2,FL1-A,FL2-A,1,1,1,1',
    },
  });

  await page.getByTestId('import-migrate').click();
  await page.getByTestId('file-input').setInputFiles({
    name: 'singular-spill.fcs',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(fcsBytes),
  });
  await expect(page.getByTestId('migration-modal')).toBeHidden();

  await page.getByTestId('tab-compensation').click();
  await expect(page.getByTestId('comp-error')).toBeVisible();
  await expect(page.getByTestId('reset-identity')).toBeVisible();
  await page.getByTestId('reset-identity').click();
  await expect(page.getByTestId('comp-error')).toHaveCount(0);
});

test('H-25: drawing a rectangle over Q2 on compatible CD45RA/CCR7 plot captures sibling events under CD4+', async ({
  page,
}) => {
  await page.getByTestId('tool-rectangle').click();
  await expect(page.locator('.drawHint')).toContainText('Child of CD4+');
  const area = (await page.locator('.primaryPlot .gateOverlay').boundingBox())!;
  // Drag over Q2 (top-right cluster)
  await page.mouse.move(area.x + area.width * 0.55, area.y + area.height * 0.05);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width * 0.95, area.y + area.height * 0.45, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.population.active')).toContainText('Rectangle');
  await expect
    .poll(async () => Number((await page.getByTestId('gate-count').innerText()).replace(/,/g, '')))
    .toBeGreaterThan(100);
});

test('H-26: GateInspector filters deleted checked gates cleanly without throwing TypeError', async ({
  page,
}) => {
  await page.getByTestId('gate-ai_cells').click();
  const [popout] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByTestId('popout-primary').click(),
  ]);
  await expect(popout.getByTestId('popout-graph-window')).toBeVisible();

  await page.getByTestId('gate-inspector').click();
  await page.locator('.gateChoices label', { hasText: 'CD8+' }).locator('input').check();

  // Delete CD8+ in the pop-out window
  for (const label of ['Singlets', 'Live', 'Lymphocytes', 'T Cells', 'CD8+']) {
    await popout.getByLabel('Child population').selectOption({ label });
  }
  await popout.getByTestId('delete-gate').click();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);

  // Create Boolean gate button should now be disabled (only 1 valid ref left for AND) and never crash
  await expect(page.getByRole('button', { name: 'Create Boolean gate' })).toBeDisabled();
  await popout.close();
});

test('H-29 + M-31 + L-11: Escape cancels drag, mid-drag Undo preserves Redo, and pointercancel does not pollute Undo', async ({
  page,
}) => {
  await page.getByTestId('gate-ai_cells').click();
  const count = page.getByTestId('gate-count');
  const initialCount = await count.innerText();
  const handle = page.getByTestId('primary-plot').getByTestId('gate-handle').first();

  // L-11: pointercancel reverts without enabling Undo
  const box0 = (await handle.boundingBox())!;
  await page.mouse.move(box0.x + 4, box0.y + 4);
  await page.mouse.down();
  await page.mouse.move(box0.x + 45, box0.y + 30, { steps: 4 });
  await page.locator('.primaryPlot .gateOverlay').dispatchEvent('pointercancel');
  await page.mouse.up();
  await expect(count).toHaveText(initialCount);
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled();

  // M-31: Escape cancels drag cleanly without committing
  const box1 = (await handle.boundingBox())!;
  await page.mouse.move(box1.x + 4, box1.y + 4);
  await page.mouse.down();
  await page.mouse.move(box1.x + 60, box1.y + 40, { steps: 5 });
  await expect(count).not.toHaveText(initialCount);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(count).toHaveText(initialCount);
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled();

  // H-29: Completed drag followed by mid-drag Cmd+Z preserves Undo & Redo on pointer release
  const box2 = (await handle.boundingBox())!;
  await page.mouse.move(box2.x + 4, box2.y + 4);
  await page.mouse.down();
  await page.mouse.move(box2.x + 65, box2.y + 35, { steps: 6 });
  await page.mouse.up();
  const afterFirstDrag = await count.innerText();
  expect(afterFirstDrag).not.toBe(initialCount);

  const box3 = (await handle.boundingBox())!;
  await page.mouse.move(box3.x + 4, box3.y + 4);
  await page.mouse.down();
  await page.mouse.move(box3.x + 80, box3.y + 50, { steps: 5 });
  await page.keyboard.press('Control+z');
  await expect(count).toHaveText(initialCount);
  await page.mouse.move(box3.x + 120, box3.y + 70, { steps: 3 });
  await page.mouse.up();
  await expect(count).toHaveText(initialCount);
  await expect(page.getByRole('button', { name: 'Redo' })).toBeEnabled();
});
