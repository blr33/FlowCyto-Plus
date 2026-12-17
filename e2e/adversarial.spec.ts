import { writeFcs } from '@flowcyto/cyto-core';
import { test as base, expect, type Locator, type Page } from '@playwright/test';

async function settledText(page: Page, locator: Locator): Promise<string> {
  let prev = await locator.innerText();
  let stable = 0;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(60);
    const cur = await locator.innerText();
    if (cur === prev) {
      stable++;
      if (stable >= 2) return cur;
    } else {
      prev = cur;
      stable = 0;
    }
  }
  return prev;
}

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
    spillover: {
      channels: ['FL1-A', 'FL2-A'],
      matrix: [
        [1, 1],
        [1, 1],
      ],
      sourceKeyword: '$SPILLOVER',
    },
    keywords: {},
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

  // H-29 + post-fix audit: Completed drag followed by mid-drag Cmd+Z / Delete / Cmd+K blocked;
  // Escape cancels cleanly and post-drag Cmd+Z still restores Undo & Redo.
  const box2 = (await handle.boundingBox())!;
  await page.mouse.move(box2.x + 4, box2.y + 4);
  await page.mouse.down();
  await page.mouse.move(box2.x + 65, box2.y + 35, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeEnabled();
  await expect(count).not.toHaveText(initialCount);
  const afterFirstDrag = await settledText(page, count);

  const box3 = (await handle.boundingBox())!;
  await page.mouse.move(box3.x + 4, box3.y + 4);
  await page.mouse.down();
  await page.mouse.move(box3.x + 80, box3.y + 50, { steps: 5 });
  await expect(count).not.toHaveText(afterFirstDrag);
  const midDragCount = await settledText(page, count);

  await page.keyboard.press('Control+z');
  await expect(count).toHaveText(midDragCount);
  await expect(page.getByRole('button', { name: 'Redo' })).toBeDisabled();

  await page.keyboard.press('Delete');
  await expect(page.getByTestId('gate-ai_cells')).toHaveCount(1);
  await expect(count).toHaveText(midDragCount);

  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);

  await page.mouse.move(box3.x + 110, box3.y + 65, { steps: 3 });
  await expect(count).not.toHaveText(afterFirstDrag);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(count).toHaveText(afterFirstDrag);

  await page.keyboard.press('Control+z');
  await expect(count).toHaveText(initialCount);
  await expect(page.getByRole('button', { name: 'Redo' })).toBeEnabled();
});

test('mid-drag remote gate deletion does not resurrect the deleted gate', async ({ page }) => {
  await page.getByTestId('gate-ai_cd8_t').click();
  const count = page.getByTestId('gate-count');
  const initialCount = await count.innerText();

  const [popout] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByTestId('popout-primary').click(),
  ]);
  await expect(popout.getByTestId('popout-graph-window')).toBeVisible();
  await expect(popout.getByLabel('Population', { exact: true })).toHaveValue('ai_cd8_t');

  // Start dragging CD8+ handle in main window so s.gates changes mid-drag
  const handle = page.getByTestId('primary-plot').getByTestId('gate-handle').first();
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 55, box.y + 40, { steps: 5 });
  await expect(count).not.toHaveText(initialCount);

  // Delete CD8+ remotely from popout while main window drag is still active
  await popout.getByTestId('delete-gate').click();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);
  await expect(popout.getByLabel('Population', { exact: true }).locator('option[value="ai_cd8_t"]')).toHaveCount(0);

  // Moving and releasing the mouse in main must NOT resurrect CD8+
  await page.mouse.move(box.x + 90, box.y + 60, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);
  await expect(popout.getByLabel('Population', { exact: true }).locator('option[value="ai_cd8_t"]')).toHaveCount(0);
  await popout.close();
});

test('bridge gate:remove on a non-active sample preserves Undo history', async ({ page }) => {
  let send: (type: string, payload: Record<string, unknown>) => void;
  await page.routeWebSocket('ws://127.0.0.1:47831/**', (ws) => {
    send = (type, payload) => ws.send(JSON.stringify({ type, payload }));
  });
  await page.reload();
  await expect(page.getByTestId('repl-drawer')).toContainText('Bridge connected');
  await expect(page.getByTestId('sample-0')).toHaveClass(/active/);

  // Remove a leaf gate on Sample 1 while Sample 0 is active
  send!('gate:remove', {
    sampleName: 'PBMC_Stimulated_Donor1.fcs',
    gateId: 'ai_cd8_t',
  });
  await expect(page.getByTestId('sample-1')).toHaveClass(/active/);
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Undo' })).toBeEnabled();

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(1);
});

test('imports .flowcyto workspace file cleanly via migration dialog', async ({ page }) => {
  const id = (key: string) => page.getByTestId(key);
  await id('exclude-qc').check();
  await expect(id('gate-count')).not.toHaveText(/^(0|1,061)$/);
  const expectedCount = await id('gate-count').innerText();
  await id('tab-stats').click();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: '.flowcyto.json', exact: true }).click();
  const file = await pending;
  const savedPath = await file.path();
  const { readFile } = await import('node:fs/promises');
  const bytes = await readFile(savedPath);

  await id('fixture-switcher').selectOption('cycle');
  await expect(id('fixture-switcher')).toHaveValue('cycle');
  await expect(page.getByLabel('Computing', { exact: true })).toBeHidden();

  await id('import-migrate').click();
  await expect(id('file-input')).toHaveAttribute('accept', /\.flowcyto/);
  await id('file-input').setInputFiles({
    name: 'exported-session.flowcyto',
    mimeType: 'application/vnd.flowcyto.workspace+json',
    buffer: bytes,
  });
  await expect(id('migration-modal')).toBeHidden();
  await expect(id('fixture-switcher')).toHaveValue('pbmc');
  await expect(id('exclude-qc')).toBeChecked();
  await expect(id('gate-count')).toHaveText(expectedCount);
});

test('pop-out child button cascades windows, hides Import/Migrate in pop-out palette, and invokes open_plot_window in Tauri', async ({
  page,
}) => {
  await page.getByTestId('gate-ai_cells').click();
  const [popout] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByTestId('popout-primary').click(),
  ]);
  await expect(popout.getByTestId('popout-graph-window')).toBeVisible();

  // Pop-out command palette must omit Import / Migrate
  await popout.keyboard.press('Meta+k');
  await expect(popout.getByTestId('command-palette')).toBeVisible();
  await expect(popout.getByRole('button', { name: 'Import / Migrate' })).toHaveCount(0);
  await popout.keyboard.press('Escape');
  await expect(popout.getByTestId('command-palette')).toHaveCount(0);

  // Pop Out Child opens child graph window
  const [child] = await Promise.all([
    popout.waitForEvent('popup'),
    popout.getByTestId('popout-child').click(),
  ]);
  await expect(child.getByTestId('popout-graph-window')).toBeVisible();
  await expect(child.getByLabel('Population', { exact: true })).toHaveValue('ai_singlets');
  await child.close();
  await popout.close();

  // Verify pop-out window in Tauri mode invokes open_plot_window for Pop Out Child
  await page.getByTestId('theme-toggle').click();
  const snap = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('flowcyto:live-state-snapshot') ?? 'null'),
  );
  expect(snap?.session).toBeTruthy();

  await page.addInitScript(() => {
    const tauriCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
    Object.assign(window, {
      tauriCalls,
      __TAURI__: {
        core: {
          invoke: async (command: string, args: Record<string, unknown>) => {
            tauriCalls.push({ command, args });
          },
        },
        event: {
          listen: async () => () => {},
        },
      },
    });
  });

  await page.goto(
    `/?view=popout&mode=plot&sample=0&gate=ai_cells&session=${encodeURIComponent(snap.session)}&opener=${encodeURIComponent(snap.senderId)}`,
  );
  await expect(page.getByTestId('popout-graph-window')).toBeVisible();
  await page.getByTestId('popout-child').click();

  const openCalls = await page.evaluate(() =>
    (window as unknown as { tauriCalls: Array<{ command: string; args: Record<string, unknown> }> }).tauriCalls.filter(
      (c) => c.command === 'open_plot_window',
    ),
  );
  expect(openCalls).toEqual([
    expect.objectContaining({
      command: 'open_plot_window',
      args: expect.objectContaining({
        label: expect.stringMatching(/^plot-[a-zA-Z0-9_-]{1,59}$/),
        query: expect.stringContaining('gate=ai_singlets'),
      }),
    }),
  ]);
});
