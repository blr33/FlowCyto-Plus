// Run from the repository root after building the studio. Requires Playwright Chromium
// and Python 3 with Pillow / animated WebP support. No live bridge or FCS files needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';

const viewport = { width: 1920, height: 1080 };
const reel = 'assets/flowcyto-launch-reel.webp';
const frames = [];
const temp = await mkdtemp(join(tmpdir(), 'flowcyto-reel-'));

async function capture(page, url) {
  const id = (key) => page.getByTestId(key);
  const click = (key) => id(key).click();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
  await page.goto(url);
  await expect(id('gate-count')).toHaveText('1,061');

  async function fixture(name) {
    await id('fixture-switcher').selectOption(name);
    await expect(id('fixture-switcher')).toHaveValue(name);
    await page.locator('.busy').waitFor({ state: 'hidden' });
  }

  // Canvas updates arrive from a worker after React has already updated the axis labels.
  // Wait for populated rasters and a quiet interval before framing each new view.
  async function settle() {
    await page.locator('.busy, .loading').waitFor({ state: 'hidden' });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images, (img) => img.decode()));
    });
    await expect(async () => {
      const signature = () =>
        page.locator('main canvas').evaluateAll((plots) => plots.map((c) => c.toDataURL().length));
      const lengths = await signature();
      expect(lengths.every((n) => n > 3000)).toBe(true);
      await page.waitForTimeout(150);
      expect(await signature()).toEqual(lengths);
    }).toPass({ timeout: 10000 });
  }

  // Times include any incoming dissolve. Never retime a scene based on machine speed.
  async function shot(label, ms, dissolve = 0, dragging = false) {
    if (!dragging) {
      await page.mouse.move(2, 2);
      await settle();
    }
    assert.deepEqual(errors, []);
    const file = join(temp, label + '.png');
    await page.screenshot({ path: file, animations: 'disabled', caret: 'hide' });
    frames.push({ file, ms, dissolve });
    console.log(label, ms, await id('gate-count').allTextContents());
  }

  // 1. Step down the hierarchy, then pull Q1 toward the CD45RA-low population.
  for (const [gate, ms] of [
    ['cells', 460],
    ['singlets', 420],
    ['t_cells', 440],
    ['cd4_t', 440],
    ['cd4_cm', 520],
  ]) {
    await click('gate-ai_' + gate);
    await expect(id('gate-ai_' + gate)).toHaveClass(/active/);
    await shot(gate, ms);
  }
  const handle = id('primary-plot').getByTestId('gate-handle');
  const box = await handle.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await handle.hover();
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    const t = (1 - Math.cos((Math.PI * i) / 12)) / 2;
    await page.mouse.move(x - 98 * t, y - 92 * t);
    await page.waitForTimeout(70);
    await shot('drag-' + i, 60, 0, true);
  }
  await expect(id('gate-count')).not.toHaveText('1,061');
  await page.mouse.up();
  await shot('adjusted', 460);
  await id('exclude-qc').check();
  await expect(page.getByRole('button', { name: /All Events.*11,100/ })).toBeVisible();
  await shot('exclude', 1040);

  // 2. The console reports an isolated snapshot. The Aurora matrix is recomputed in Studio.
  await click('repl-toggle');
  for (const [command, result] of [
    ['qc', 'goodEvents 11100'],
    ['propose-gates', 'proposedCount 14'],
  ]) {
    await id('repl-input').fill(command);
    await id('repl-input').press('Enter');
    await expect(page.locator('.answer')).toContainText(result);
    const lastLabel = await id('gate-ai_monocytes').getByText('Monocytes').boundingBox();
    const drawer = await page.locator('.drawer').boundingBox();
    assert(
      drawer.x >= lastLabel.x + lastLabel.width || lastLabel.y + lastLabel.height <= drawer.y,
      'Console overlaps the last population label',
    );
    await shot(command, 1000);
  }
  await click('repl-toggle');
  await fixture('spectral');
  await click('tab-compensation');
  await expect(page.locator('.matrix tbody tr')).toHaveCount(16);
  await click('af-toggle');
  await expect(id('af-toggle')).not.toBeChecked();
  await expect(id('repl-drawer')).toContainText('OLS unmixed');
  await shot('ols', 880, 2);
  await click('solver-nnls');
  await expect(id('repl-drawer')).toContainText('NNLS unmixed');
  await shot('nnls', 620);
  await click('af-toggle');
  await expect(page.getByRole('columnheader', { name: 'AF', exact: true })).toBeVisible();
  await shot('autofluorescence', 1000);

  // 3. Compute the projection from all events, then recolor by a marker via the heatmap.
  await fixture('pbmc');
  await page.getByRole('button', { name: /All Events.*12,000/ }).click();
  await click('tab-highdim');
  await page.getByRole('button', { name: 'UMAP' }).click();
  await page.getByRole('spinbutton').fill('2400');
  await click('run-dimred');
  await expect(page.getByRole('heading', { name: /UMAP 1 × 2 · 2,400 events/ })).toBeVisible({
    timeout: 30000,
  });
  await expect(page.getByRole('heading', { name: /FlowSOM/ })).toBeVisible();
  await shot('umap', 1650, 2);
  await page.locator('.heatmap tbody tr').nth(3).getByRole('button').nth(1).click();
  await expect(page.getByLabel('Color by')).not.toHaveValue('');
  await shot('marker', 1000);
  await click('tab-stats');
  await fixture('cycle');
  await expect(page.getByRole('heading', { name: /CFSE Proliferation/ })).toBeVisible();
  await expect(id('stats-table')).toBeVisible();
  await shot('assays', 1850, 2);

  // 4. Match the two themes on identical axes before opening the publication figure.
  await fixture('pbmc');
  await click('tab-canvas');
  await expect(id('gate-count')).toHaveText('1,061');
  await shot('print', 500, 2);
  await click('theme-toggle');
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'dark');
  await shot('dark_mode', 1000, 4);
  await click('theme-toggle');
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'light');
  await click('tab-layout');
  await expect(page.locator('.figure img')).toHaveCount(4);
  await expect(id('export-svg')).toBeEnabled();
  await expect(id('export-pdf')).toBeEnabled();
  await shot('layout', 1150, 2);
  await page.getByLabel(/Overlay other sample/).check();
  await expect(page.locator('.figure img').nth(2)).toHaveAttribute('src', /comparator-legend/);
  await shot('comparison', 1850);
}

function encode() {
  execFileSync(
    'python3',
    [
      '-c',
      String.raw`
from PIL import Image
import json, sys, os

frames, durations = [], []
for shot in json.load(sys.stdin):
    with Image.open(shot['file']) as image:
        assert image.size == (1920, 1080)
        rgb = image.convert('RGB')
    steps = shot['dissolve']
    if steps:
        previous = frames[-1]
        for i in range(1, steps + 1):
            t = i / (steps + 1)
            frames.append(Image.blend(previous, rgb, t*t*(3 - 2*t)))
            durations.append(50)
    frames.append(rgb)
    durations.append(shot['ms'] - 50*steps)

assert min(durations) > 0 and sum(durations) == 18000
# Full RGB keyframes keep faint transition remnants out of the dark plot backgrounds.
frames[0].save(sys.argv[1], format='WEBP', save_all=True, append_images=frames[1:],
               duration=durations, quality=88, method=6, loop=0, kmax=1)
with Image.open(sys.argv[1]) as reel:
    assert reel.is_animated and reel.info['loop'] == 0
    total = 0
    for i in range(reel.n_frames):
        reel.seek(i)
        reel.load()
        assert reel.size == (1920, 1080) and reel.mode == 'RGB'
        total += reel.info['duration']
    assert total == 18000
    print(reel.size, reel.mode, reel.n_frames, 'frames', total, 'ms', os.stat(sys.argv[1]).st_size, 'bytes')
`,
      join(temp, 'reel.webp'),
    ],
    { input: JSON.stringify(frames), stdio: ['pipe', 'inherit', 'inherit'] },
  );
}

try {
  await mkdir('assets', { recursive: true });
  const server = await preview({ root: 'apps/web', preview: { host: '127.0.0.1', port: 0 } });
  try {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport, deviceScaleFactor: 1, locale: 'en-US' });
      await capture(page, server.resolvedUrls.local[0]);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
  encode();
  await copyFile(join(temp, 'cd4_cm.png'), 'assets/screenshot-light.png');
  await copyFile(join(temp, 'dark_mode.png'), 'assets/screenshot-dark.png');
  await copyFile(join(temp, 'reel.webp'), reel);
} finally {
  await rm(temp, { recursive: true, force: true });
}
