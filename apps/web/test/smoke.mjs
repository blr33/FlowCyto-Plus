import { chromium } from '@playwright/test';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.setDefaultTimeout(4500);
const errors = [];
let bridge;
await page.routeWebSocket('ws://127.0.0.1:47831/**', (ws) => {
  bridge = ws;
});
const send = (type, payload) => bridge.send(JSON.stringify({ type, payload }));
page.on('pageerror', (e) => {
  errors.push(e);
  console.error('pageerror', e);
});
page.on('console', (msg) => {
  if (msg.type() === 'error' && !msg.text().includes('WebSocket')) console.log(msg.text());
});
await page.route('http://localhost:5173/**', (r) => {
  const name = new URL(r.request().url()).pathname;
  return r.fulfill({ path: resolve('dist', name === '/' ? 'index.html' : '.' + name) });
});
const id = (k) => page.getByTestId(k),
  click = (k) => id(k).click(),
  tab = (k) => click('tab-' + k);
const screenshot = async (name) => {
  await page.waitForTimeout(240);
  await page.screenshot({ path: 'test-results/' + name + '.png' });
  const result = await page.evaluate(() => ({
    overflow: [...document.querySelectorAll('main,header,footer,button,aside,section,.row,.plot,.app')]
      .filter((x) => x.scrollWidth > x.clientWidth + 2 || x.scrollHeight > x.clientHeight + 2)
      .map((x) => [x.className, x.scrollWidth - x.clientWidth, x.scrollHeight - x.clientHeight]),
    notice: document.querySelector('.toast')?.textContent,
  }));
  console.log(name, JSON.stringify(result));
  assert.deepEqual(result.overflow, []);
};
try {
  await page.goto('http://localhost:5173');
  await id('primary-plot').waitFor({ timeout: 10000 });
  await screenshot('initial');
  console.log('workers', page.workers().length);
  await click('theme-toggle');
  await screenshot('dark');
  await click('theme-toggle');
  await page.setViewportSize({ width: 1920, height: 1080 });
  await screenshot('large');
  await page.setViewportSize({ width: 1280, height: 800 });
  const handle = id('gate-handle').first();
  const rect = await handle.boundingBox();
  const before = await id('gate-count').innerText();
  await page.evaluate(() => {
    window.frameTimes = [];
    requestAnimationFrame(function tick(t) {
      window.frameTimes.push(t);
      if (window.frameTimes.length < 240) requestAnimationFrame(tick);
    });
  });
  await page.mouse.move(rect.x + 4, rect.y + 4);
  await page.mouse.down();
  await page.mouse.move(rect.x + 100, rect.y - 130, { steps: 60 });
  await page.mouse.up();
  console.log(
    'drag rAF fps',
    await page.evaluate(() => {
      let t = window.frameTimes;
      return ((t.length - 1) * 1000) / (t.at(-1) - t[0]);
    }),
  );
  await page.waitForTimeout(175);
  assert.notEqual(before, await id('gate-count').innerText());
  console.log('drag', before, await id('gate-count').innerText());
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(150);
  assert.equal(before, await id('gate-count').innerText());
  const area = await page.locator('.primaryPlot .gateOverlay').boundingBox();
  const drawing = async (tool) => {
    await click('tool-' + tool);
    const px = area.x + 50,
      py = area.y + 40;
    if (tool === 'polygon') {
      await page.mouse.click(px, py);
      await page.mouse.click(px + 100, py);
      await page.mouse.dblclick(px + 50, py + 110);
    } else {
      await page.mouse.move(px, py);
      await page.mouse.down();
      await page.mouse.move(px + 125, py + 125, { steps: 5 });
      await page.mouse.up();
    }
    await page
      .locator('.population.active')
      .filter({ hasText: new RegExp(tool, 'i') })
      .waitFor();
    await page.keyboard.press('Control+z');
    await id('gate-ai_cd4_cm').click();
  };
  for (const tool of ['polygon', 'rectangle', 'ellipse', 'quadrant', 'range']) await drawing(tool);
  await click('ai-propose-gates');
  await id('proposal-modal').waitFor();
  await screenshot('proposal');
  await page.keyboard.press('Escape');
  await click('exclude-qc');
  await page.waitForTimeout(150);
  for (const k of ['contour', 'dot', 'zebra', 'ridge', 'histogram', 'density'])
    await id('plot-type').selectOption(k);
  await click('scale-x');
  for (const name of ['arcsinh', 'linear', 'log10', 'logicle'])
    await id('transform-select').selectOption(name);
  await click('scale-x');
  await click('fmo-toggle');
  await click('grid-toggle');
  await screenshot('grid');
  await click('grid-toggle');
  await tab('layout');
  await page.getByLabel(/Overlay other sample/).check();
  await screenshot('layout');
  for (const fmt of ['pdf', 'svg']) {
    const dl = page.waitForEvent('download');
    await click('export-' + fmt);
    await (await dl).saveAs('test-results/figure.' + fmt);
  }
  await tab('compensation');
  await screenshot('comp');
  await click('auto-compensate');
  await click('ssm');
  await screenshot('ssm');
  await tab('stats');
  await id('stats-table').waitFor();
  await screenshot('stats');
  await page.getByLabel('Marker channel').selectOption('PE-A');
  await id('stats-table').waitFor();
  for (const title of [
    'Tidy CSV',
    'GraphPad Prism',
    'Python AnnData / FlowKit',
    'R flowCore',
    'FlowJo .wsp',
    'Gating-ML 2.0',
    '.flowcyto.json',
  ]) {
    const dl = page.waitForEvent('download');
    await page.getByRole('button', { name: title, exact: true }).click();
    const d = await dl;
    assert.equal(await d.failure(), null);
    await d.saveAs('test-results/' + d.suggestedFilename());
  }
  await tab('highdim');
  await id('promote-cluster').waitFor();
  await screenshot('highdim');
  await page.getByText('UMAP', { exact: true }).click();
  await page.getByText('Leiden', { exact: true }).click();
  await click('run-dimred');
  await id('promote-cluster').waitFor();
  await screenshot('umap');
  await click('promote-cluster');
  await screenshot('cluster');
  await page.keyboard.press('Control+k');
  await id('command-palette').waitFor();
  await page.keyboard.press('Escape');
  await click('import-migrate');
  await id('migration-modal').waitFor();
  await page.keyboard.press('Escape');
  await click('repl-toggle');
  await id('repl-input').fill('inspect');
  await page.keyboard.press('Enter');
  await page.locator('.answer').waitFor();
  await click('repl-toggle');
  for (const key of ['spectral', 'cytof', 'cycle', 'beads', 'pbmc']) {
    await tab('canvas');
    await id('fixture-switcher').selectOption(key);
    await page.locator('.busy').waitFor({ state: 'hidden' });
    assert.equal(await id('fixture-switcher').inputValue(), key);
    await screenshot(key);
    if (key === 'spectral') {
      await tab('compensation');
      await click('solver-nnls');
      await click('af-toggle');
      await screenshot('spectral-matrix');
    }
    if (key === 'cycle' || key === 'beads') {
      await tab('stats');
      await id('stats-table').waitFor();
      await screenshot(key + '-stats');
    }
  }
  assert.ok(bridge);
  send('plot:focus', { xChannel: 'FITC-A', yChannel: 'PE-A' });
  await page.waitForFunction(() => document.querySelector('[aria-label="X channel"]').value === 'FITC-A');
  send('qc:highlight', { startBin: 49 });
  await page.locator('.bars .pin').waitFor();
  const gate = {
    type: 'range',
    name: 'Bridge gate',
    id: 'ws_range',
    parentId: null,
    xChannel: 'FITC-A',
    min: 0.1,
    max: 0.3,
  };
  send('gate:propose', { proposals: [{ gate, confidence: 0.8 }] });
  await id('proposal-modal').waitFor();
  await page.keyboard.press('Escape');
  send('workspace:update', { gates: [gate] });
  await id('gate-ws_range').waitFor();
  for (const file of ['workspace.wsp', 'gates.xml', 'workspace.flowcyto.json']) {
    await click('import-migrate');
    await id('file-input').setInputFiles('test-results/' + file);
    await id('migration-modal').waitFor({ state: 'hidden' });
  }
  await page.addInitScript(() => {
    window.Worker = undefined;
  });
  await page.reload();
  await id('primary-plot').waitFor();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="gate-count"]').textContent === '1,061',
  );
  console.log('Worker fallback, imports, downloads, WebSocket messages passed');
  assert.equal(errors.length, 0);
} finally {
  await browser.close();
}
