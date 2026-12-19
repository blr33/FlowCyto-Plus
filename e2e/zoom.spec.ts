import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page, baseURL }) => {
  await page.context().routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
  await page.context().route(/^https?:\/\//, (route) =>
    new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort(),
  );
  await page.goto('/?fixture=pbmc');
  await expect(page.getByTestId('gate-count')).toHaveText('1,061');
});

test('zooms a gating plot without changing gates, and gates drawn while zoomed stay correct', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.getByTestId('gate-ai_t_cells').click();
  await expect(page.getByTestId('gate-count')).toHaveText('5,495');
  const plot = page.getByTestId('primary-plot');
  const handles = plot.getByTestId('gate-handle');
  await expect(handles).toHaveCount(4);
  const before0 = (await handles.nth(0).boundingBox())!;
  const before2 = (await handles.nth(2).boundingBox())!;
  const beforeW = Math.abs(before2.x - before0.x);
  await page.screenshot({ path: 'test-results/zoom-0-before.png' });

  // Zoom to an area around the gate with the box tool.
  const bar = plot.getByTestId('zoom-bar');
  await bar.getByTitle(/Zoom to area/).click();
  const layer = plot.getByTestId('zoom-box-layer');
  await expect(layer).toBeVisible();
  const x0 = Math.min(before0.x, before2.x) - 20,
    x1 = Math.max(before0.x, before2.x) + 20,
    y0 = Math.min(before0.y, before2.y) - 20,
    y1 = Math.max(before0.y, before2.y) + 20;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 6 });
  await page.mouse.up();
  await expect(layer).toBeHidden();
  await expect(bar.getByTitle(/Reset zoom/)).toBeVisible();
  await page.screenshot({ path: 'test-results/zoom-1-zoomed.png' });

  // Same gate, same count, drawn larger on screen.
  await expect(page.getByTestId('gate-count')).toHaveText('5,495');
  const after0 = (await handles.nth(0).boundingBox())!;
  const after2 = (await handles.nth(2).boundingBox())!;
  expect(Math.abs(after2.x - after0.x)).toBeGreaterThan(beforeW * 1.3);

  // Drag the zoomed gate's corner back onto its own position: count must not change.
  await page.mouse.move(after2.x + after2.width / 2, after2.y + after2.height / 2);
  await page.mouse.down();
  await page.mouse.move(after2.x + after2.width / 2 + 30, after2.y + after2.height / 2, { steps: 4 });
  await page.mouse.move(after2.x + after2.width / 2, after2.y + after2.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId('gate-count')).toHaveText('5,495');

  // Ctrl + wheel zooms further about the cursor; reset returns to full scale.
  const box = (await plot.locator('.gateOverlay').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await expect(bar.getByTitle(/Reset zoom/)).toBeVisible();
  await bar.getByTitle(/Reset zoom/).click();
  await expect(bar.getByTitle(/Reset zoom/)).toBeHidden();
  const reset0 = (await handles.nth(0).boundingBox())!;
  expect(Math.abs(reset0.x - before0.x)).toBeLessThan(2);
  expect(Math.abs(reset0.y - before0.y)).toBeLessThan(2);
  await page.screenshot({ path: 'test-results/zoom-2-reset.png' });
  expect(errors).toEqual([]);
});
