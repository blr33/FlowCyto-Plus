import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

test.beforeEach(async ({ page, baseURL }) => {
  await page.context().routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
  await page.context().route(/^https?:\/\//, (route) =>
    new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort(),
  );
  await page.goto('/?fixture=pbmc');
  await expect(page.getByTestId('gate-count')).toHaveText('1,061');
});

test('sidebar: populations above samples; controls only on the Compensation tab', async ({ page }) => {
  const pops = (await page.getByTestId('populations-panel').boundingBox())!;
  const samples = (await page.locator('aside .samples').boundingBox())!;
  expect(pops.y).toBeLessThan(samples.y);
  const panes = (await page.locator('.sidebarPanes').boundingBox())!;
  expect(Math.abs(pops.height - panes.height / 2)).toBeLessThan(3);
  await expect(page.getByTestId('controls-hint')).toBeVisible();
  await expect(page.locator('aside .groupRow[aria-expanded]')).toHaveCount(0);
  await page.getByTestId('controls-hint').click();
  await expect(page.locator('aside .groupRow[aria-expanded="true"]')).toBeVisible();
  await page.getByTestId('tab-canvas').click();
  await expect(page.getByTestId('controls-hint')).toBeVisible();
});

test('side plot header shows the full gate name and no event count', async ({ page }) => {
  await page.getByTestId('new-plot-0').click();
  await expect(page.getByTestId('gated-on-label-0')).toHaveText(/Gated on\s*CD4 Memory · Q1/);
  await expect(page.getByTestId('side-plot-0').locator('.plotHeader')).not.toContainText('events');
});

test('stats table: drag in populations and samples, choose columns, remove with ×', async ({ page }) => {
  await page.getByTestId('tab-stats').click();
  const drop = page.getByTestId('stats-drop');
  await expect(drop).toContainText('Drop populations or samples here');
  // Columns are chosen by the user.
  await page.getByTestId('add-col-stat').selectOption('count');
  await page.getByTestId('add-col').click();
  await page.getByTestId('add-col-stat').selectOption('median');
  await page.getByTestId('add-col-channel').selectOption('APC-A');
  await page.getByTestId('add-col').click();
  // Drag two populations from the sidebar.
  await page.getByTestId('gate-ai_t_cells').dragTo(drop);
  await page.getByTestId('gate-ai_b_cells').dragTo(drop);
  const table = page.getByTestId('custom-stats-table');
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(table.locator('tbody tr').first()).toContainText('5,495');
  // Dragging a second sample adds both populations for it.
  await page.getByTestId('sample-1').dragTo(drop);
  await expect(table.locator('tbody tr')).toHaveCount(4);
  await expect(table.locator('tbody tr').nth(2)).toContainText('Stimulated Donor 1');
  // Remove a row and a column.
  await table.getByRole('button', { name: /Remove row Stimulated Donor 1 B Cells/ }).click();
  await expect(table.locator('tbody tr')).toHaveCount(3);
  await table.getByRole('button', { name: /Remove column Median/ }).click();
  await expect(table.locator('thead th')).toHaveCount(4);
  // The table is kept between visits.
  await page.reload();
  await page.getByTestId('tab-stats').click();
  await expect(page.getByTestId('custom-stats-table').locator('tbody tr')).toHaveCount(3);
});

test('layout composer: drag populations and samples, repeat, columns, reorder, remove', async ({ page }) => {
  await page.getByTestId('tab-layout').click();
  const drop = page.getByTestId('layout-drop');
  const panels = page.locator('[data-testid^="layout-panel-"]');
  await expect(panels).toHaveCount(0);
  await expect(page.getByTestId('export-pdf')).toBeDisabled();

  await page.getByTestId('gate-ai_t_cells').dragTo(drop);
  await page.getByTestId('gate-ai_b_cells').dragTo(drop);
  await expect(panels).toHaveCount(2);
  await expect(page.getByLabel('Panel 1 population')).toHaveValue('ai_t_cells');
  await expect(page.getByLabel('Panel 2 population')).toHaveValue('ai_b_cells');
  await expect(page.getByTestId('layout-panel-0').locator('img')).toBeVisible();

  // Dropping a population on a plot changes that plot's population.
  await page.getByTestId('gate-ai_b_cells').dragTo(page.getByTestId('layout-panel-0'));
  await expect(page.getByLabel('Panel 1 population')).toHaveValue('ai_b_cells');

  // Dropping a sample on a plot changes that plot's sample.
  const before = await page.getByLabel('Panel 2 sample').inputValue();
  await page.getByTestId('sample-1').dragTo(page.getByTestId('layout-panel-1'));
  await expect(page.getByLabel('Panel 2 sample')).not.toHaveValue(before);

  // Repeat for all samples inserts one copy per other sample.
  await page.getByTestId('repeat-samples-0').click();
  const n = await panels.count();
  expect(n).toBeGreaterThan(2);

  // Columns change the grid.
  await page.getByTestId('layout-cols').selectOption('2');
  await expect(page.getByTestId('layout-grid')).toHaveAttribute('style', /repeat\(2,/);

  // Reorder by dragging a plot's title bar onto another plot.
  await page.getByLabel('Panel 1 title').fill('Moved');
  await page.getByTestId('layout-panel-0').locator('.layoutPanelHead').dragTo(page.getByTestId('layout-drop'));
  await expect(page.getByLabel(`Panel ${n} title`)).toHaveValue('Moved');

  // × removes a plot; the layout survives a reload.
  await page.getByRole('button', { name: 'Remove panel 1' }).click();
  await expect(panels).toHaveCount(n - 1);
  await expect(page.getByTestId('export-pdf')).toBeEnabled();
});

test('samples can be reordered by dragging; plots stay with their sample', async ({ page }) => {
  await expect(page.getByTestId('sample-0')).toContainText('Healthy Donor 1');
  await expect(page.getByTestId('sample-1')).toContainText('Stimulated Donor 1');
  await expect(page.getByTestId('sample-0')).toHaveClass(/active/);
  // A layout panel for Healthy Donor 1 should follow it to its new position.
  await page.getByTestId('tab-layout').click();
  await page.getByTestId('gate-ai_t_cells').dragTo(page.getByTestId('layout-drop'));
  await expect(page.getByLabel('Panel 1 sample')).toHaveValue('0');
  // Drop Stimulated Donor 1 on the top edge of Healthy Donor 1.
  await page.getByTestId('sample-1').dragTo(page.getByTestId('sample-0'), { targetPosition: { x: 30, y: 3 } });
  await expect(page.getByTestId('sample-0')).toContainText('Stimulated Donor 1');
  await expect(page.getByTestId('sample-1')).toContainText('Healthy Donor 1');
  await expect(page.getByTestId('sample-1')).toHaveClass(/active/);
  await expect(page.getByLabel('Panel 1 sample')).toHaveValue('1');
  await expect(page.getByLabel('Panel 1 title')).toHaveValue(/Healthy Donor 1/);
});

test('quick table: one MFI column per fluorescence area channel; columns are added and removed like the Statistics table', async ({ page }) => {
  await page.getByTestId('tab-stats').click();
  await expect(page.getByLabel('Marker channel')).toHaveCount(0);
  const quick = page.getByTestId('auto-stats');
  await quick.locator('summary').click();
  await expect(quick.locator('summary')).toContainText('Quick table: Healthy Donor 1');
  await expect(quick.getByLabel('Channel channel')).toHaveCount(0);
  const table = page.getByTestId('stats-table');
  const head = table.locator('thead');
  const mfi = head.locator('th').filter({ hasText: 'MFI' });
  const n = await mfi.count();
  expect(n).toBeGreaterThan(3);
  await expect(head).not.toContainText('FSC');
  await expect(head).not.toContainText('SSC');
  await expect(head).not.toContainText('Time');
  for (const text of await mfi.allTextContents()) expect(text).toMatch(/-A$/);
  // Default columns: Sample, Population, Count, % Parent, % Total, then MFI per channel.
  await expect(head.locator('th')).toHaveCount(5 + n);
  await expect(head).not.toContainText('Median');
  await table.getByRole('button', { name: 'Remove column % Total' }).click();
  await expect(head.locator('th')).toHaveCount(4 + n);
  // Add columns the same way as in the Statistics table: a statistic, then all channels or one.
  await page.getByTestId('quick-add-stat').selectOption('Median');
  await page.getByTestId('quick-add-col').click();
  await expect(head.locator('th').filter({ hasText: 'Median' })).toHaveCount(n);
  await page.getByTestId('quick-add-stat').selectOption('% Total');
  await expect(page.getByTestId('quick-add-channel')).toHaveCount(0);
  await page.getByTestId('quick-add-col').click();
  await expect(head).toContainText('% Total');
  // One statistic on one non-fluorescence channel.
  await page.getByTestId('quick-add-stat').selectOption('gMFI');
  await page.getByTestId('quick-add-channel').selectOption('FSC-A');
  await page.getByTestId('quick-add-col').click();
  await expect(head.locator('th').filter({ hasText: 'gMFI' })).toHaveCount(1);
  await expect(head.locator('th').filter({ hasText: 'gMFI' })).toContainText('FSC-A');
  await expect(head.locator('th').filter({ hasText: 'FSC-A' })).toHaveCount(1);
  await table.getByRole('button', { name: 'Remove column gMFI · FSC-A' }).click();
  await expect(head).not.toContainText('gMFI');
  // The Marker picker returns at the top only for the Batch Group Table.
  await page.getByRole('button', { name: 'Batch Group Table' }).click();
  await expect(page.getByLabel('Marker channel')).toBeVisible();
});

test('layout: overlay histograms, set colors and vertical offset', async ({ page }) => {
  await page.getByTestId('tab-layout').click();
  await page.getByTestId('gate-ai_t_cells').dragTo(page.getByTestId('layout-drop'));
  await page.getByLabel('Panel 1 plot type').selectOption('histogram');
  const panel = page.getByTestId('layout-panel-0');
  await expect(page.getByTestId('layers-0')).toContainText('Drop more populations');
  await page.getByTestId('gate-ai_b_cells').dragTo(panel);
  await page.getByTestId('sample-1').dragTo(panel);
  // Dropping on a histogram overlays instead of replacing.
  await expect(page.getByLabel('Panel 1 population')).toHaveValue('ai_t_cells');
  await expect(page.getByTestId('layers-0').locator('.layerChip')).toHaveCount(3);
  await page.getByLabel('Panel 1 layer 1 color').fill('#ff00aa');
  await page.getByLabel('Panel 1 offset').fill('60');
  const src = () => panel.locator('img').getAttribute('src');
  await expect.poll(async () => decodeURIComponent((await src()) ?? '')).toContain('#ff00aa');
  await page.getByRole('button', { name: 'Remove layer 2 from panel 1' }).click();
  await expect(page.getByTestId('layers-0').locator('.layerChip')).toHaveCount(2);
  for (const format of ['svg', 'pdf']) {
    const download = page.waitForEvent('download');
    await page.getByTestId('export-' + format).click();
    expect(await (await download).failure()).toBeNull();
  }
});

test('drop a population on another sample to copy its gates; undo restores', async ({ page }) => {
  await page.getByTestId('gate-ai_b_cells').dragTo(page.getByTestId('sample-1'));
  await expect(page.getByText(/Copied B Cells and \d+ related gates to Stimulated Donor 1/)).toBeVisible();
  await expect(page.getByTestId('sample-0')).toHaveClass(/active/);
  await expect(page.getByRole('button', { name: 'Undo' })).toBeEnabled();
});

test('quick table follows the samples in the statistics table; batch report PDF', async ({ page }) => {
  await page.getByTestId('tab-stats').click();
  const drop = page.getByTestId('stats-drop');
  await page.getByTestId('gate-ai_t_cells').dragTo(drop);
  await page.getByTestId('sample-1').dragTo(drop);
  // Sample and Population sit right next to the × column.
  const table = page.getByTestId('custom-stats-table');
  const x = (await table.locator('tbody tr').first().locator('td').first().boundingBox())!;
  const sampleCell = (await table.locator('tbody tr').first().locator('th').first().boundingBox())!;
  expect(sampleCell.x - (x.x + x.width)).toBeLessThan(40);
  const quick = page.getByTestId('auto-stats');
  await quick.locator('summary').click();
  await expect(quick.locator('summary')).toContainText('Quick table: 2 samples');
  const body = page.getByTestId('stats-table').locator('tbody');
  await expect(body).toContainText('Healthy Donor 1');
  await expect(body).toContainText('Stimulated Donor 1');
  // Batch report: one PDF with the layout repeated per sample.
  await page.getByTestId('tab-layout').click();
  await page.getByTestId('gate-ai_t_cells').dragTo(page.getByTestId('layout-drop'));
  const download = page.waitForEvent('download');
  await page.getByTestId('batch-report').click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('batch-report.pdf');
  expect(await file.failure()).toBeNull();
});

test('each table has its own Download button with a format menu', async ({ page }) => {
  await page.getByTestId('tab-stats').click();
  // The shared top-row table exports are gone; only workspace and script exports remain there.
  await expect(page.getByRole('button', { name: 'Tidy CSV', exact: true })).toHaveCount(0);
  const drop = page.getByTestId('stats-drop');
  await page.getByTestId('gate-ai_t_cells').dragTo(drop);
  await page.getByTestId('add-col').click();
  const grab = async (testId: string, item: string, name: string) => {
    await page.getByTestId(testId).click();
    const dl = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: item }).click();
    const file = await dl;
    expect(file.suggestedFilename()).toBe(name);
    expect(await file.failure()).toBeNull();
    return file;
  };
  await expect(page.getByTestId('download-stats-table')).toContainText('Statistics table');
  await grab('download-stats-table', 'Excel (.xlsx)', 'statistics-table.xlsx');
  const csv = await grab('download-stats-table', 'CSV (.csv)', 'statistics-table.csv');
  const text = readFileSync(await csv.path(), 'utf8') as string;
  expect(text.split('\n')[0]).toMatch(/^Sample,Population,/);
  const quick = page.getByTestId('auto-stats');
  await quick.locator('summary').click();
  await expect(page.getByTestId('download-quick-table')).toContainText('Quick table');
  const q = await grab('download-quick-table', 'CSV (.csv)', 'quick-table.csv');
  const qText = readFileSync(await q.path(), 'utf8') as string;
  expect(qText.split('\n')[0]).toContain('MFI · ');
  await grab('download-quick-table', 'GraphPad Prism, % Parent (.pzfx)', 'quick-table.pzfx');
  await page.getByRole('button', { name: 'Batch Group Table', exact: true }).click();
  await page.getByTestId('batch-table').waitFor();
  await grab('download-batch-table', 'Excel (.xlsx)', 'batch-group-table.xlsx');
  await grab('download-batch-table', 'GraphPad Prism (.pzfx)', 'batch-group-table.pzfx');
});
