// Run from the repository root after building `@flowcyto/web`.
// Produces `assets/flowcyto-launch-reel.webp` (2560x1440 Retina 2.5K, ~23s variable-paced, <= 9.8 MB).
// Requires Playwright Chromium and Python 3 with Pillow (WebP animation support).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';

const CAPTURE_VIEWPORT = { width: 1440, height: 900 };
const REEL_VIEWPORT = { width: 1280, height: 720 };
const MAX_WEBP_BYTES = 9_800_000;
const REEL_PATH = 'assets/flowcyto-launch-reel.webp';

function buildTimeline() {
  const out = [];
  const seg = (n, a, b, ms, extraLast = 0) => {
    for (let i = 0; i < n; i++) {
      const vf = n === 1 ? a : a + ((b - a) * i) / (n - 1);
      out.push({ vf, ms: ms + (i === n - 1 ? extraLast : 0) });
    }
  };
  seg(8, 0, 10, 65, 750);
  seg(11, 12, 30, 60, 600);
  seg(8, 31, 38, 60);
  seg(18, 39, 67, 75);
  seg(11, 69, 85, 65, 950);
  seg(4, 87, 92, 65);
  seg(14, 93, 111, 75, 650);
  seg(9, 113, 128, 60, 1300);
  seg(6, 149, 156, 60);
  seg(6, 157, 165, 60);
  seg(6, 166, 178, 65, 1250);
  seg(2, 185, 186, 180);
  seg(13, 187, 203, 65);
  seg(1, 204, 204, 800);
  seg(7, 206, 217, 60, 1500);
  seg(6, 229, 236, 60, 1400);
  seg(6, 250, 257, 60, 1350);
  seg(9, 269, 282, 60, 1650);
  seg(7, 291, 299, 65);
  return out;
}

const temp = await mkdtemp(join(tmpdir(), 'flowcyto-reel-'));
const captureDir = join(temp, 'captures');
const renderDir = join(temp, 'frames');
await mkdir(captureDir, { recursive: true });
await mkdir(renderDir, { recursive: true });

function easeInOutCubic(t) {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

async function captureLiveStudio(browser, url) {
  const context = await browser.newContext({
    viewport: CAPTURE_VIEWPORT,
    deviceScaleFactor: 2.5,
    locale: 'en-US',
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
  await page.goto(url);

  const id = (key) => page.getByTestId(key);
  const click = (key) => id(key).click();

  await expect(id('gate-count')).toHaveText('1,061');
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'light');

  async function settle(expectCanvas = true) {
    await page.locator('.busy, .loading').waitFor({ state: 'hidden' });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images, (img) => img.decode()));
    });
    if (!expectCanvas) {
      await page.waitForTimeout(180);
      return;
    }
    await expect(async () => {
      const signature = () =>
        page.locator('main canvas').evaluateAll((plots) => plots.map((c) => c.toDataURL().length));
      const lengths = await signature();
      expect(lengths.length).toBeGreaterThan(0);
      expect(lengths.every((n) => n > 3000)).toBe(true);
      await page.waitForTimeout(150);
      expect(await signature()).toEqual(lengths);
    }).toPass({ timeout: 12000 });
  }

  async function snap(name, opts = {}) {
    const { parkCursor = true, expectCanvas = true } = opts;
    if (parkCursor) {
      await page.mouse.move(2, 2);
      await settle(expectCanvas);
    }
    assert.deepEqual(errors, []);
    await page.screenshot({
      path: join(captureDir, name + '.png'),
      animations: 'disabled',
      caret: 'hide',
    });
    console.log('[capture]', name);
  }

  async function selectFixture(name) {
    await id('fixture-switcher').selectOption(name);
    await expect(id('fixture-switcher')).toHaveValue(name);
    await page.locator('.busy').waitFor({ state: 'hidden' });
  }

  const manifest = {
    captures: [],
    tcellsDrag: [],
    quadDrag: [],
    coords: {},
  };

  // 1. Light hero on T Cells showing multi-gate overlay (T Cells + B Cells siblings)
  await click('gate-ai_t_cells');
  await expect(id('gate-ai_t_cells')).toHaveClass(/active/);
  await expect(id('primary-plot').getByTestId('pill-ai_t_cells')).toBeVisible();
  await expect(id('primary-plot').getByTestId('pill-ai_b_cells')).toBeVisible();
  await settle();
  const tCellsInitialCount = await id('gate-count').innerText();
  await snap('light_tcells');

  // 2. Live interior body drag of T Cells gate (18 real live worker-rendered frames)
  const handles = id('primary-plot').getByTestId('gate-handle');
  await expect(handles).toHaveCount(4);
  const hBoxes = [];
  for (let i = 0; i < 4; i++) {
    const b = await handles.nth(i).boundingBox();
    assert(b, 'Expected T Cells handle boundingBox');
    hBoxes.push(b);
  }
  const minX = Math.min(...hBoxes.map((b) => b.x + b.width / 2));
  const maxX = Math.max(...hBoxes.map((b) => b.x + b.width / 2));
  const minY = Math.min(...hBoxes.map((b) => b.y + b.height / 2));
  const maxY = Math.max(...hBoxes.map((b) => b.y + b.height / 2));
  // Pick a point cleanly in the upper-left quadrant of the T Cells box so body drag stays inside axes
  const tcStartX = Math.round(minX + (maxX - minX) * 0.44);
  const tcStartY = Math.round(minY + (maxY - minY) * 0.46);
  manifest.coords.tcellsStart = { x: tcStartX, y: tcStartY };

  await page.mouse.move(tcStartX, tcStartY);
  await page.mouse.down();
  const tcSteps = 18;
  let midCountChecked = false;
  for (let i = 0; i < tcSteps; i++) {
    const t = i / (tcSteps - 1);
    const arc = Math.sin(Math.PI * t);
    const px = tcStartX - 66 * arc;
    const py = tcStartY - 48 * arc;
    await page.mouse.move(px, py);
    await page.waitForTimeout(55);
    if (i === Math.floor(tcSteps / 2)) {
      await expect(id('gate-count')).not.toHaveText(tCellsInitialCount);
      midCountChecked = true;
    }
    const fname = `tcells_drag_${String(i).padStart(2, '0')}`;
    await snap(fname, { parkCursor: false });
    manifest.tcellsDrag.push({ file: fname + '.png', x: px, y: py });
  }
  assert(midCountChecked, 'Expected T Cells count to update mid-drag');
  await page.mouse.up();
  await settle();

  // Undo any residual drag delta so Enter Subset operates on clean T Cells gate
  const undoBtn = page.locator('button[title="Undo (⌘Z)"]');
  if (await undoBtn.isEnabled()) {
    await undoBtn.click();
    await settle();
  }
  await click('gate-ai_t_cells');
  await settle();

  // 3. Click "Enter Subset" button to drill into CD4+ / CD8+
  const enterSubsetBtn = page.getByRole('button', { name: 'Enter Subset' });
  await expect(enterSubsetBtn).toBeVisible();
  const esBox = await enterSubsetBtn.boundingBox();
  assert(esBox, 'Expected Enter Subset bounding box');
  manifest.coords.enterSubset = {
    x: esBox.x + esBox.width / 2,
    y: esBox.y + esBox.height / 2,
  };
  await enterSubsetBtn.click();
  await expect(id('gate-ai_cd4_t')).toHaveClass(/active/);
  await snap('drilled_cd4');

  // 4. Live quadrant crosshair drag on CD4 Memory (14 live frames)
  await click('gate-ai_cd4_cm');
  await expect(id('gate-ai_cd4_cm')).toHaveClass(/active/);
  await settle();
  const qHandle = id('primary-plot').getByTestId('gate-handle').first();
  const qBox = await qHandle.boundingBox();
  assert(qBox, 'Expected quadrant handle bounding box');
  const qStartX = qBox.x + qBox.width / 2;
  const qStartY = qBox.y + qBox.height / 2;
  manifest.coords.quadStart = { x: qStartX, y: qStartY };

  await qHandle.hover();
  await page.mouse.down();
  const qSteps = 14;
  for (let i = 0; i < qSteps; i++) {
    const ease = easeInOutCubic(i / (qSteps - 1));
    const px = qStartX - 88 * ease;
    const py = qStartY - 78 * ease;
    await page.mouse.move(px, py);
    await page.waitForTimeout(55);
    const fname = `quad_drag_${String(i).padStart(2, '0')}`;
    await snap(fname, { parkCursor: false });
    manifest.quadDrag.push({ file: fname + '.png', x: px, y: py });
  }
  await expect(id('gate-count')).not.toHaveText('1,061');
  await page.mouse.up();
  await settle();

  // 5. Full-Spectrum Cytek Aurora NNLS + Autofluorescence Extraction
  await selectFixture('spectral');
  await click('tab-compensation');
  await expect(page.locator('.matrix tbody tr')).toHaveCount(16);
  await click('solver-nnls');
  await expect(id('solver-nnls')).toHaveClass(/active/);
  if (!(await id('af-toggle').isChecked())) {
    await click('af-toggle');
  }
  await expect(page.getByRole('columnheader', { name: 'AF', exact: true })).toBeVisible();
  await snap('spectral_nnls', { expectCanvas: false });

  // 6. Deterministic UMAP + FlowSOM & Heatmap Marker Recolor
  await selectFixture('pbmc');
  await page.getByRole('button', { name: /All Events.*12,000/ }).click();
  await click('tab-highdim');
  await page.getByRole('button', { name: 'UMAP' }).click();
  await page.getByRole('spinbutton').fill('2400');
  await click('run-dimred');
  await expect(page.getByRole('heading', { name: /UMAP 1 × 2 · 2,400 events/ })).toBeVisible({
    timeout: 30000,
  });
  await expect(page.getByRole('heading', { name: /FlowSOM/ })).toBeVisible();
  await snap('umap_clusters');

  const heatBtn = page.locator('.heatmap tbody tr').nth(3).getByRole('button').nth(1);
  const heatBox = await heatBtn.boundingBox();
  assert(heatBox, 'Expected heatmap cell button bounding box');
  manifest.coords.heatmapCell = {
    x: heatBox.x + heatBox.width / 2,
    y: heatBox.y + heatBox.height / 2,
  };
  await heatBtn.click();
  await expect(page.getByLabel('Color by')).not.toHaveValue('');
  await snap('umap_marker');

  // 7. Pixel-identical Light vs Dark Graphite captures for diagonal wipe
  await click('tab-canvas');
  await click('gate-ai_t_cells');
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'light');
  await snap('light_hero');

  await click('theme-toggle');
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'dark');
  await snap('dark_hero');

  // 8. AI Agent Hub (Panel Diagnostics + Cohort Comparison in Dark Graphite)
  await click('agent-hub-btn');
  await expect(id('agent-hub-modal')).toBeVisible();
  await click('run-panel-diagnostics');
  await expect(id('panel-diagnostics-result')).toBeVisible();
  const cmpBtn = id('run-cohort-compare');
  if (await cmpBtn.isEnabled()) {
    await cmpBtn.click();
    await expect(id('cohort-compare-result')).toBeVisible();
  }
  await snap('agent_hub_diag', { expectCanvas: false });
  await page.keyboard.press('Escape');
  await expect(id('agent-hub-modal')).toBeHidden();

  // 9. Notion ELN & Publication Layout Composer (in Dark Graphite)
  await click('tab-layout');
  await expect(page.locator('.figure img')).toHaveCount(4);
  await expect(id('export-pdf')).toBeEnabled();
  await page.getByRole('button', { name: 'Share to Notion' }).click();
  await expect(id('notion-modal')).toBeVisible();
  await expect(page.locator('.notionPreview')).toContainText('FlowCyto');
  await snap('notion_modal', { expectCanvas: false });
  await page.keyboard.press('Escape');
  await expect(id('notion-modal')).toBeHidden();

  await page.getByLabel(/Overlay other sample/).check();
  await expect(page.locator('.figure img').nth(2)).toHaveAttribute('src', /comparator-legend/);
  await snap('layout_comparison', { expectCanvas: false });

  await context.close();
  return manifest;
}

function buildDirectorHtml(manifest) {
  const iconDataUrlPromise = readFile('assets/flowcyto-icon.svg', 'utf8').then(
    (svg) => 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64'),
  );
  return iconDataUrlPromise.then(
    (iconDataUrl) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1280px;
    height: 720px;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'SF Pro Text', 'Helvetica Neue', system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    font-variant-numeric: tabular-nums;
    background: #F6F8FB;
    user-select: none;
  }
  .stage {
    position: relative;
    width: 1280px;
    height: 720px;
    overflow: hidden;
    perspective: 1800px;
    transform-style: preserve-3d;
  }
  .bg-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .bg-light {
    background:
      radial-gradient(ellipse 920px 620px at 50% 42%, #FFFFFF 0%, #F4F7FB 52%, #E5ECF5 100%);
  }
  .bg-dark {
    background:
      radial-gradient(ellipse 940px 640px at 50% 40%, #171B26 0%, #0D1017 55%, #07080B 100%);
  }
  .grid-light {
    background-image: radial-gradient(rgba(15, 23, 42, 0.085) 1px, transparent 1px);
    background-size: 28px 28px;
  }
  .grid-dark {
    background-image: radial-gradient(rgba(255, 255, 255, 0.065) 1px, transparent 1px);
    background-size: 28px 28px;
  }
  canvas#flow-bg {
    position: absolute;
    inset: 0;
    width: 1280px;
    height: 720px;
    pointer-events: none;
  }
  .wipe-dark-wrap {
    position: absolute;
    inset: 0;
    pointer-events: none;
    clip-path: inset(0 100% 0 0);
  }
  .wipe-beam {
    position: absolute;
    inset: 0;
    width: 1280px;
    height: 720px;
    opacity: 0;
    pointer-events: none;
    z-index: 30;
  }

  /* Intro & Finale Editorial Lockups */
  .lockup {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    pointer-events: none;
    z-index: 25;
  }
  .eyebrow {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: #0369A1;
    background: rgba(2, 132, 199, 0.08);
    border: 1px solid rgba(2, 132, 199, 0.18);
    padding: 5px 12px;
    border-radius: 999px;
    margin-bottom: 18px;
  }
  .hero-icon {
    width: 82px;
    height: 82px;
    margin-bottom: 18px;
    filter: drop-shadow(0 18px 34px rgba(15, 23, 42, 0.14));
  }
  .hero-title {
    font-size: 56px;
    font-weight: 700;
    letter-spacing: -0.04em;
    line-height: 1.04;
    color: #0F172A;
    margin-bottom: 12px;
  }
  .hero-sub {
    font-size: 20px;
    font-weight: 450;
    letter-spacing: -0.018em;
    color: #475569;
  }

  /* Finale Dual Showcase */
  .finale-backdrop {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 12;
    opacity: 0;
  }
  .mini-frame {
    position: absolute;
    width: 590px;
    border-radius: 12px;
    overflow: hidden;
    box-shadow: 0 30px 70px rgba(15, 23, 42, 0.22), 0 0 0 1px rgba(15, 23, 42, 0.09);
    background: #ffffff;
  }
  .mini-frame img {
    display: block;
    width: 100%;
    height: auto;
  }
  .finale-card {
    padding: 36px 48px;
    border-radius: 22px;
    background: rgba(255, 255, 255, 0.88);
    backdrop-filter: blur(22px);
    -webkit-backdrop-filter: blur(22px);
    border: 1px solid rgba(255, 255, 255, 0.9);
    box-shadow: 0 34px 90px -16px rgba(15, 23, 42, 0.20), 0 0 0 1px rgba(15, 23, 42, 0.07);
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .pill-row {
    display: flex;
    gap: 10px;
    margin-top: 22px;
  }
  .spec-pill {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: #1E293B;
    background: rgba(241, 245, 249, 0.92);
    border: 1px solid rgba(15, 23, 42, 0.10);
    padding: 7px 14px;
    border-radius: 999px;
  }

  /* Camera & Desktop Window Shell */
  .camera {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    transform-origin: 50% 50%;
    z-index: 10;
  }
  .window-shell {
    position: relative;
    width: 1056px;
    height: 686px;
    border-radius: 12px;
    overflow: hidden;
    background: #ffffff;
    box-shadow:
      0 36px 84px -18px rgba(15, 23, 42, 0.25),
      0 14px 32px -10px rgba(15, 23, 42, 0.12),
      0 0 0 1px rgba(15, 23, 42, 0.09);
    transform-style: preserve-3d;
  }
  .window-shell.dark-chrome {
    background: #0e0e11;
    box-shadow:
      0 42px 96px -16px rgba(0, 0, 0, 0.72),
      0 0 0 1px rgba(255, 255, 255, 0.11);
  }
  .titlebar {
    height: 26px;
    width: 100%;
    display: flex;
    align-items: center;
    padding: 0 12px;
    background: #F3F4F6;
    border-bottom: 1px solid rgba(0, 0, 0, 0.075);
    position: relative;
    z-index: 6;
  }
  .titlebar-dark {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 26px;
    background: #141418;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    z-index: 8;
    pointer-events: none;
    clip-path: inset(0 100% 0 0);
  }
  .titlebar-dark .title-text { color: #A1A1AA; }
  .dark-chrome .titlebar {
    background: #141418;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }
  .traffic {
    display: flex;
    gap: 7px;
  }
  .traffic i {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    display: block;
  }
  .t-red { background: #FF5F57; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.12); }
  .t-amb { background: #FEBC2E; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.12); }
  .t-grn { background: #28C840; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.12); }
  .title-text {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    font-size: 11.5px;
    font-weight: 550;
    letter-spacing: -0.01em;
    color: #52525B;
  }
  .dark-chrome .title-text { color: #A1A1AA; }

  .viewport-stack {
    position: relative;
    width: 1056px;
    height: 660px;
    overflow: hidden;
    background: #f4f4f6;
  }
  .dark-chrome .viewport-stack { background: #0c0c0e; }
  .shot-img {
    position: absolute;
    inset: 0;
    width: 1056px;
    height: 660px;
    object-fit: cover;
    display: block;
    image-rendering: auto;
  }

  /* Pointer & Click Ripples inside Window */
  .cursor-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 20;
  }
  .pointer {
    position: absolute;
    width: 24px;
    height: 24px;
    transform-origin: 4px 2px;
    filter: drop-shadow(0 3px 6px rgba(0, 0, 0, 0.28));
    opacity: 0;
  }
  .ripple {
    position: absolute;
    width: 44px;
    height: 44px;
    margin-left: -22px;
    margin-top: -22px;
    border-radius: 50%;
    border: 2px solid #0D9488;
    background: rgba(13, 148, 136, 0.14);
    opacity: 0;
    pointer-events: none;
  }
  .ripple.dark-ripple {
    border-color: #38BDF8;
    background: rgba(56, 189, 248, 0.16);
  }

  /* Floating Lower-Left Chapter HUD */
  .hud-pill {
    position: absolute;
    left: 16px;
    bottom: 14px;
    z-index: 40;
    padding: 8px 13px 9px;
    border-radius: 11px;
    background: rgba(255, 255, 255, 0.88);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid rgba(15, 23, 42, 0.09);
    box-shadow: 0 12px 32px rgba(15, 23, 42, 0.12);
    max-width: 375px;
    opacity: 0;
  }
  .hud-pill.dark {
    background: rgba(17, 20, 28, 0.88);
    border-color: rgba(255, 255, 255, 0.12);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.50);
  }
  .hud-kicker {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: #0284C7;
    margin-bottom: 2px;
  }
  .hud-pill.dark .hud-kicker { color: #38BDF8; }
  .hud-title {
    font-size: 14.5px;
    font-weight: 650;
    letter-spacing: -0.02em;
    color: #0F172A;
    line-height: 1.22;
  }
  .hud-pill.dark .hud-title { color: #F8FAFC; }
  .hud-sub {
    font-size: 11.5px;
    font-weight: 450;
    color: #64748B;
    margin-top: 2px;
  }
  .hud-pill.dark .hud-sub { color: #94A3B8; }

  /* Floating Top-Right Context Tag */
  .top-badge {
    position: absolute;
    right: 26px;
    top: 20px;
    z-index: 40;
    padding: 7px 13px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    background: rgba(17, 20, 28, 0.88);
    color: #E2E8F0;
    border: 1px solid rgba(255, 255, 255, 0.13);
    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.36);
    opacity: 0;
  }

  /* Bottom Scrubber Progress Line */
  .scrubber {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 3px;
    background: rgba(15, 23, 42, 0.08);
    z-index: 50;
  }
  .scrubber.dark-track { background: rgba(255, 255, 255, 0.09); }
  .scrubber-fill {
    height: 100%;
    width: 0%;
    background: linear-gradient(90deg, #0284C7 0%, #0D9488 55%, #D97706 100%);
  }
  .loop-veil {
    position: absolute;
    inset: 0;
    background: radial-gradient(ellipse 920px 620px at 50% 42%, #FFFFFF 0%, #F4F7FB 52%, #E5ECF5 100%);
    opacity: 0;
    pointer-events: none;
    z-index: 60;
  }
</style>
</head>
<body>
<div class="stage" id="stage">
  <div class="bg-layer bg-light"></div>
  <div class="bg-layer grid-light"></div>
  <canvas id="flow-bg" width="1280" height="720"></canvas>

  <div class="wipe-dark-wrap" id="dark-stage-wipe">
    <div class="bg-layer bg-dark"></div>
    <div class="bg-layer grid-dark"></div>
  </div>
  <svg class="wipe-beam" id="wipe-beam" viewBox="0 0 1280 720" width="1280" height="720">
    <defs>
      <filter id="beamBlur" x="-20%" y="-5%" width="140%" height="110%">
        <feGaussianBlur stdDeviation="4" />
      </filter>
    </defs>
    <line id="beam-halo" x1="0" y1="0" x2="0" y2="720" stroke="#38BDF8" stroke-width="9" stroke-opacity="0.45" filter="url(#beamBlur)" />
    <line id="beam-core" x1="0" y1="0" x2="0" y2="720" stroke="#F8FAFC" stroke-width="2.5" stroke-opacity="0.95" />
  </svg>

  <!-- Act 0 Overture Lockup -->
  <div class="lockup" id="intro-lockup">
    <div class="eyebrow">Open Source · Local-First · AI-Native</div>
    <img class="hero-icon" src="${iconDataUrl}" alt="" />
    <div class="hero-title">FlowCyto</div>
    <div class="hero-sub">Deterministic flow, spectral, and mass cytometry.</div>
  </div>

  <!-- Camera + Floating Window -->
  <div class="camera" id="camera">
    <div class="window-shell" id="window-shell">
      <div class="titlebar">
        <div class="traffic">
          <i class="t-red"></i>
          <i class="t-amb"></i>
          <i class="t-grn"></i>
        </div>
        <span class="title-text" id="window-title">FlowCyto — Healthy Donor 1 · 10-Color PBMC</span>
      </div>
      <div class="titlebar titlebar-dark" id="titlebar-dark">
        <div class="traffic">
          <i class="t-red"></i>
          <i class="t-amb"></i>
          <i class="t-grn"></i>
        </div>
        <span class="title-text" id="window-title-dark">FlowCyto — Porcelain Paper &amp; Dark Graphite Themes</span>
      </div>
      <div class="viewport-stack" id="viewport-stack">
        <img class="shot-img" id="img-a" alt="" />
        <img class="shot-img" id="img-b" alt="" style="opacity:0;" />
        <img class="shot-img" id="img-wipe" alt="" style="opacity:0; clip-path: inset(0 100% 0 0);" />
      </div>
      <div class="cursor-layer">
        <div class="ripple" id="ripple-1"></div>
        <div class="ripple" id="ripple-2"></div>
        <svg class="pointer" id="cursor" viewBox="0 0 24 24">
          <path d="M5.2 2.4L5.2 19.6L9.7 15.3L12.9 21.6L15.4 20.3L12.2 14.0L18.1 13.7L5.2 2.4Z"
            fill="#111827" stroke="#FFFFFF" stroke-width="1.65" stroke-linejoin="round"/>
        </svg>
      </div>
    </div>
  </div>

  <!-- Act 4 Finale Backdrop & Centered Product Card -->
  <div class="finale-backdrop" id="finale-backdrop">
    <div class="mini-frame" id="finale-left" style="left: 38px; top: 88px; transform: rotate(-3.5deg);">
      <img src="/captures/light_hero.png" alt="" />
    </div>
    <div class="mini-frame" id="finale-right" style="right: 38px; top: 100px; transform: rotate(3.5deg); background:#0c0c0e;">
      <img src="/captures/dark_hero.png" alt="" />
    </div>
  </div>
  <div class="lockup" id="finale-lockup" style="opacity:0;">
    <div class="finale-card">
      <img class="hero-icon" src="${iconDataUrl}" alt="" style="width:72px;height:72px;margin-bottom:14px;" />
      <div class="hero-title" style="font-size:48px;margin-bottom:8px;">FlowCyto</div>
      <div class="hero-sub" style="font-size:18px;">One deterministic engine. Zero lock-in.</div>
      <div class="pill-row">
        <span class="spec-pill">MIT Open Source</span>
        <span class="spec-pill">macOS · Windows · Linux</span>
        <span class="spec-pill">25 MCP Tools &amp; CLI</span>
        <span class="spec-pill">Notion ELN</span>
      </div>
    </div>
  </div>

  <div class="hud-pill" id="hud-pill">
    <div class="hud-kicker" id="hud-kicker"></div>
    <div class="hud-title" id="hud-title"></div>
    <div class="hud-sub" id="hud-sub"></div>
  </div>
  <div class="top-badge" id="top-badge"></div>

  <div class="scrubber" id="scrubber">
    <div class="scrubber-fill" id="scrubber-fill"></div>
  </div>
  <div class="loop-veil" id="loop-veil"></div>
</div>

<script>
const MANIFEST = ${JSON.stringify(manifest)};
const VIRTUAL_MAX = 299;
const SX = 1056 / 1440;
const SY = 660 / 900;
const clamp = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const norm = (f, a, b) => clamp((f - a) / Math.max(1e-6, b - a));
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOutExpo = (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
const easeOutBack = (t) => {
  const c1 = 1.70158, c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
};

function toWin(pt) {
  return { x: pt.x * SX, y: pt.y * SY + 26 };
}

// Preload every capture into Image cache so frame switches have zero network/decode flicker
const preloadPaths = [
  'light_tcells.png',
  ...MANIFEST.tcellsDrag.map((d) => d.file),
  'drilled_cd4.png',
  ...MANIFEST.quadDrag.map((d) => d.file),
  'spectral_nnls.png',
  'umap_clusters.png',
  'umap_marker.png',
  'light_hero.png',
  'dark_hero.png',
  'agent_hub_diag.png',
  'notion_modal.png',
  'layout_comparison.png',
];

window.__preloadAll = async () => {
  await document.fonts.ready;
  await Promise.all(
    preloadPaths.map(
      (name) =>
        new Promise((res, rej) => {
          const im = new Image();
          im.onload = () => (im.decode ? im.decode().then(res, res) : res());
          im.onerror = () => rej(new Error('Failed preload: ' + name));
          im.src = '/captures/' + name;
        }),
    ),
  );
};

const flowCanvas = document.getElementById('flow-bg');
const flowCtx = flowCanvas.getContext('2d');
function drawBackdrop(f, darkAlpha) {
  const w = 1280, h = 720;
  flowCtx.clearRect(0, 0, w, h);
  const phase = f * 0.038;
  const palettes = [
    { color: darkAlpha > 0.5 ? 'rgba(56,189,248,0.16)' : 'rgba(2,132,199,0.13)', y0: 440, amp: 84, lw: 2.2 },
    { color: darkAlpha > 0.5 ? 'rgba(45,212,191,0.14)' : 'rgba(13,148,136,0.11)', y0: 490, amp: 68, lw: 1.8 },
    { color: darkAlpha > 0.5 ? 'rgba(251,191,36,0.10)' : 'rgba(217,119,6,0.09)', y0: 540, amp: 52, lw: 1.4 },
    { color: darkAlpha > 0.5 ? 'rgba(251,113,133,0.09)' : 'rgba(225,29,72,0.075)', y0: 585, amp: 40, lw: 1.2 },
  ];
  for (let s = 0; s < palettes.length; s++) {
    const p = palettes[s];
    flowCtx.beginPath();
    for (let x = -40; x <= w + 40; x += 18) {
      const y =
        p.y0 -
        (x / w) * 290 +
        Math.sin(x * 0.0046 + phase + s * 0.9) * p.amp +
        Math.cos(x * 0.0021 - phase * 0.6) * 24;
      if (x === -40) flowCtx.moveTo(x, y);
      else flowCtx.lineTo(x, y);
    }
    flowCtx.strokeStyle = p.color;
    flowCtx.lineWidth = p.lw;
    flowCtx.stroke();
  }
  // Subtle calibrated sample particles drifting right along streamlines
  const dots = 26;
  const dotColors = ['#0284C7', '#0D9488', '#D97706', '#E11D48'];
  for (let i = 0; i < dots; i++) {
    const band = i % 4;
    const x = ((i * 117 + f * (2.6 + (band * 0.5))) % (w + 160)) - 80;
    const p = palettes[band];
    const y =
      p.y0 -
      (x / w) * 290 +
      Math.sin(x * 0.0046 + phase + band * 0.9) * p.amp +
      Math.cos(x * 0.0021 - phase * 0.6) * 24;
    flowCtx.beginPath();
    flowCtx.arc(x, y, 2.2 + (i % 3) * 0.8, 0, Math.PI * 2);
    flowCtx.fillStyle = dotColors[band];
    flowCtx.globalAlpha = darkAlpha > 0.5 ? 0.34 : 0.24;
    flowCtx.fill();
  }
  flowCtx.globalAlpha = 1;
}

const el = (id) => document.getElementById(id);
const introLockup = el('intro-lockup');
const camera = el('camera');
const shell = el('window-shell');
const winTitle = el('window-title');
const titlebarDark = el('titlebar-dark');
const imgA = el('img-a');
const imgB = el('img-b');
const imgWipe = el('img-wipe');
const darkWipe = el('dark-stage-wipe');
const beam = el('wipe-beam');
const beamHalo = el('beam-halo');
const beamCore = el('beam-core');
const cursor = el('cursor');
const rip1 = el('ripple-1');
const rip2 = el('ripple-2');
const hud = el('hud-pill');
const hudKicker = el('hud-kicker');
const hudTitle = el('hud-title');
const hudSub = el('hud-sub');
const topBadge = el('top-badge');
const finaleBg = el('finale-backdrop');
const finaleCard = el('finale-lockup');
const scrubber = el('scrubber');
const scrubFill = el('scrubber-fill');
const loopVeil = el('loop-veil');

function setHud(visible, kicker, title, sub, dark = false, opacity = 1) {
  hud.className = 'hud-pill' + (dark ? ' dark' : '');
  hud.style.opacity = visible ? String(opacity) : '0';
  if (visible) {
    hudKicker.textContent = kicker;
    hudTitle.textContent = title;
    hudSub.textContent = sub;
  }
}

function showRipple(elRip, x, y, t, dark) {
  if (t <= 0 || t >= 1) {
    elRip.style.opacity = '0';
    return;
  }
  elRip.className = 'ripple' + (dark ? ' dark-ripple' : '');
  const s = lerp(0.35, 1.45, easeOutExpo(t));
  elRip.style.left = x + 'px';
  elRip.style.top = y + 'px';
  elRip.style.transform = 'scale(' + s.toFixed(3) + ')';
  elRip.style.opacity = String(clamp(1 - Math.pow(t, 0.8), 0, 1));
}

function setImg(elImg, name) {
  const src = '/captures/' + name;
  if (!elImg.dataset.src || elImg.dataset.src !== src) {
    elImg.src = src;
    elImg.dataset.src = src;
  }
}

window.__renderFrame = (f) => {
  // Defaults each frame
  scrubFill.style.width = ((f / VIRTUAL_MAX) * 100).toFixed(2) + '%';
  imgB.style.opacity = '0';
  imgWipe.style.opacity = '0';
  imgWipe.style.clipPath = 'inset(0 100% 0 0)';
  titlebarDark.style.clipPath = 'inset(0 100% 0 0)';
  darkWipe.style.clipPath = 'inset(0 100% 0 0)';
  beam.style.opacity = '0';
  cursor.style.opacity = '0';
  rip1.style.opacity = '0';
  rip2.style.opacity = '0';
  topBadge.style.opacity = '0';
  finaleBg.style.opacity = '0';
  finaleCard.style.opacity = '0';
  loopVeil.style.opacity = '0';
  shell.classList.remove('dark-chrome');
  scrubber.classList.remove('dark-track');

  let darkStage = 0;
  let camScale = 1, camX = 0, camY = 0, camRotX = 0, camRotY = 0;
  let winOpacity = 1;

  if (f <= 30) {
    // Act 0: Overture & Hero Entrance (0 - 30)
    winTitle.textContent = 'FlowCyto — Healthy Donor 1 · 10-Color PBMC';
    setImg(imgA, 'light_tcells.png');
    const titleIn = easeOutExpo(norm(f, 0, 8));
    const liftOut = easeInOut(norm(f, 14, 24));
    introLockup.style.opacity = String(clamp(titleIn * (1 - liftOut), 0, 1));
    introLockup.style.transform =
      'translateY(' + lerp(18, 0, titleIn) + 'px) translateY(' + lerp(0, -48, liftOut) + 'px) scale(' + lerp(0.95, 1.0, titleIn) + ')';

    const enter = easeOutExpo(norm(f, 16, 30));
    winOpacity = enter;
    camScale = lerp(0.86, 1.0, enter);
    camY = lerp(98, 0, enter);
    camRotX = lerp(9, 0, enter);
    setHud(false);
  } else if (f <= 118) {
    // Act 1: Live Interior Multi-Gate Drag & FlowJo-Style Subset Drill-Down (31 - 118)
    introLockup.style.opacity = '0';
    winTitle.textContent = 'FlowCyto — Interactive Multi-Gate & Subset Drill-Down';
    const zoomIn = easeInOut(norm(f, 31, 38));
    const zoomOut = easeInOut(norm(f, 113, 118));
    const zWeight = zoomIn * (1 - zoomOut);
    camScale = lerp(1.0, 1.26, zWeight);
    // Focus squarely on primary plot + lower metrics strip while keeping bottom-left HUD clear of EVENTS
    camX = lerp(0, 104, zWeight);
    camY = lerp(0, -36, zWeight);

    const tc = MANIFEST.tcellsDrag;
    const enterPt = toWin(MANIFEST.coords.enterSubset);
    const qd = MANIFEST.quadDrag;

    if (f <= 68) {
      if (f < 38) {
        setImg(imgA, 'light_tcells.png');
        const p0 = toWin(tc[0]);
        const cMove = easeOutExpo(norm(f, 31, 38));
        const cx = lerp(p0.x + 110, p0.x, cMove);
        const cy = lerp(p0.y + 70, p0.y, cMove);
        cursor.style.opacity = String(norm(f, 31, 35));
        cursor.style.transform = 'translate(' + cx.toFixed(1) + 'px, ' + cy.toFixed(1) + 'px)';
        showRipple(rip1, p0.x, p0.y, norm(f, 36, 43), false);
      } else {
        const idx = Math.min(tc.length - 1, Math.round(norm(f, 38, 67) * (tc.length - 1)));
        const pt = tc[idx];
        const wpt = toWin(pt);
        setImg(imgA, pt.file);
        cursor.style.opacity = '1';
        cursor.style.transform = 'translate(' + wpt.x.toFixed(1) + 'px, ' + wpt.y.toFixed(1) + 'px) scale(0.92)';
        showRipple(rip1, toWin(tc[0]).x, toWin(tc[0]).y, norm(f, 36, 44), false);
      }
      setHud(true, '01 · Interactive Multi-Gate', 'Drag gate interiors directly.', 'Real-time worker counts, % parent, and MFI across 12,000 events', false, norm(f, 31, 36));
    } else if (f <= 86) {
      // Cursor glides to Enter Subset & triggers double-click ripple into CD4+ subset
      const fromPt = toWin(tc[tc.length - 1]);
      const glide = easeInOut(norm(f, 69, 76));
      const cx = lerp(fromPt.x, enterPt.x, glide);
      const cy = lerp(fromPt.y, enterPt.y, glide);
      cursor.style.opacity = '1';
      cursor.style.transform = 'translate(' + cx.toFixed(1) + 'px, ' + cy.toFixed(1) + 'px)';
      if (f < 78) {
        setImg(imgA, 'light_tcells.png');
        showRipple(rip1, enterPt.x, enterPt.y, norm(f, 75, 82), false);
      } else {
        const cross = easeInOut(norm(f, 78, 83));
        setImg(imgA, 'light_tcells.png');
        setImg(imgB, 'drilled_cd4.png');
        imgB.style.opacity = String(cross);
        showRipple(rip1, enterPt.x, enterPt.y, norm(f, 75, 82), false);
        showRipple(rip2, enterPt.x, enterPt.y, norm(f, 77, 84), false);
        camScale = lerp(1.26, 1.30, Math.sin(Math.PI * norm(f, 78, 86)));
      }
      setHud(true, '01 · Interactive Multi-Gate', 'Double-click or Enter Subset to drill down.', 'Instant child CD4+ / CD8+ resolution on the active plot', false, 1);
    } else {
      // Quadrant crosshair pull on CD4 Memory (f = 87..118)
      if (f < 93) {
        const cross = easeInOut(norm(f, 87, 92));
        setImg(imgA, 'drilled_cd4.png');
        setImg(imgB, qd[0].file);
        imgB.style.opacity = String(cross);
        const qp0 = toWin(qd[0]);
        const cx = lerp(enterPt.x, qp0.x, cross);
        const cy = lerp(enterPt.y, qp0.y, cross);
        cursor.style.opacity = '1';
        cursor.style.transform = 'translate(' + cx.toFixed(1) + 'px, ' + cy.toFixed(1) + 'px)';
      } else {
        const idx = Math.min(qd.length - 1, Math.round(norm(f, 93, 111) * (qd.length - 1)));
        const pt = qd[idx];
        const wpt = toWin(pt);
        setImg(imgA, pt.file);
        cursor.style.opacity = String(1 - norm(f, 114, 118));
        cursor.style.transform = 'translate(' + wpt.x.toFixed(1) + 'px, ' + wpt.y.toFixed(1) + 'px) scale(0.92)';
        showRipple(rip1, toWin(qd[0]).x, toWin(qd[0]).y, norm(f, 92, 100), false);
      }
      setHud(true, '01 · Interactive Multi-Gate', 'Precision quadrant & vertex editing.', 'Logicle scale transform with zero jitter across handles', false, 1 - norm(f, 114, 118));
    }
  } else if (f <= 184) {
    // Act 2: Spectral NNLS & UMAP / FlowSOM (119 - 184)
    introLockup.style.opacity = '0';
    if (f <= 148) {
      winTitle.textContent = 'FlowCyto — Cytek Aurora Spectral Unmixing (NNLS + AF)';
      const slideIn = easeOutExpo(norm(f, 119, 128));
      const holdMove = easeInOut(norm(f, 119, 128));
      camRotY = lerp(-5.5, 0, slideIn);
      camScale = lerp(0.96, 1.12, holdMove);
      camX = lerp(0, -16, holdMove);
      camY = lerp(0, 10, holdMove);
      setImg(imgA, 'quad_drag_13.png');
      setImg(imgB, 'spectral_nnls.png');
      imgB.style.opacity = String(slideIn);
      setHud(true, '02 · Full-Spectrum Cytometry', 'NNLS unmixing with Autofluorescence extraction.', 'Cytek Aurora reference solver · per-event RMS residuals', false, slideIn);
    } else {
      winTitle.textContent = 'FlowCyto — Deterministic UMAP & FlowSOM';
      const heatPt = toWin(MANIFEST.coords.heatmapCell);
      const slideU = easeOutExpo(norm(f, 149, 156));
      const uMove = easeInOut(norm(f, 149, 156));
      if (f < 166) {
        setImg(imgA, 'spectral_nnls.png');
        setImg(imgB, 'umap_clusters.png');
        imgB.style.opacity = String(slideU);
        const cx = lerp(heatPt.x - 140, heatPt.x, easeInOut(norm(f, 157, 165)));
        const cy = lerp(heatPt.y + 60, heatPt.y, easeInOut(norm(f, 157, 165)));
        cursor.style.opacity = String(norm(f, 156, 160));
        cursor.style.transform = 'translate(' + cx.toFixed(1) + 'px, ' + cy.toFixed(1) + 'px)';
      } else {
        const crossM = easeInOut(norm(f, 166, 171));
        setImg(imgA, 'umap_clusters.png');
        setImg(imgB, 'umap_marker.png');
        imgB.style.opacity = String(crossM);
        cursor.style.opacity = String(1 - norm(f, 174, 178));
        cursor.style.transform = 'translate(' + heatPt.x.toFixed(1) + 'px, ' + heatPt.y.toFixed(1) + 'px)';
        showRipple(rip1, heatPt.x, heatPt.y, norm(f, 165, 174), false);
      }
      camScale = lerp(1.0, 1.10, uMove);
      camX = lerp(0, -12, uMove);
      setHud(true, '02 · High-Dim & FlowSOM', 'Click heatmap markers to recolor UMAP live.', 'Seeded Jacobi PCA, pure-TS UMAP & FlowSOM metaclustering', false, 1 - norm(f, 180, 184));
    }
  } else if (f <= 268) {
    // Act 3: Light -> Dark Diagonal Wipe, AI Agent Hub & Notion ELN (185 - 268)
    introLockup.style.opacity = '0';
    if (f <= 205) {
      winTitle.textContent = 'FlowCyto — Porcelain Paper & Dark Graphite Themes';
      setImg(imgA, 'light_hero.png');
      setImg(imgWipe, 'dark_hero.png');
      imgWipe.style.opacity = '1';
      const wProg = easeInOut(norm(f, 187, 202));
      darkStage = wProg;
      // Collinear diagonal sweep across 1280x720 outer stage, macOS titlebar (y:17..43), AND viewport (x:112..1168, y:43..703)
      const stageTopX = lerp(-40, 1440, wProg);
      const stageBotX = stageTopX - 126;
      const topCut = clamp((stageTopX / 1280) * 100, 0, 100);
      const botCut = clamp((stageBotX / 1280) * 100, 0, 100);
      const xAtY = (y) => lerp(stageTopX, stageBotX, y / 720);
      const tbTopCut = clamp(((xAtY(17) - 112) / 1056) * 100, 0, 100);
      const tbBotCut = clamp(((xAtY(43) - 112) / 1056) * 100, 0, 100);
      const winTopCut = clamp(((xAtY(43) - 112) / 1056) * 100, 0, 100);
      const winBotCut = clamp(((xAtY(703) - 112) / 1056) * 100, 0, 100);
      darkWipe.style.clipPath = 'polygon(0% 0%, ' + topCut.toFixed(2) + '% 0%, ' + botCut.toFixed(2) + '% 100%, 0% 100%)';
      titlebarDark.style.clipPath = 'polygon(0% 0%, ' + tbTopCut.toFixed(2) + '% 0%, ' + tbBotCut.toFixed(2) + '% 100%, 0% 100%)';
      imgWipe.style.clipPath = 'polygon(0% 0%, ' + winTopCut.toFixed(2) + '% 0%, ' + winBotCut.toFixed(2) + '% 100%, 0% 100%)';
      if (wProg > 0.01 && wProg < 0.99) {
        beam.style.opacity = String(Math.sin(Math.PI * wProg));
        beamHalo.setAttribute('x1', stageTopX.toFixed(1));
        beamHalo.setAttribute('x2', stageBotX.toFixed(1));
        beamCore.setAttribute('x1', stageTopX.toFixed(1));
        beamCore.setAttribute('x2', stageBotX.toFixed(1));
      }
      if (wProg > 0.95) {
        shell.classList.add('dark-chrome');
        scrubber.classList.add('dark-track');
      }
      camScale = 1.0;
      setHud(true, '03 · Dual Studio Aesthetics', 'Switch Light Paper and Dark Graphite cleanly.', 'Same crisp contrast and identical axis scaling', wProg > 0.45, norm(f, 185, 190));
    } else if (f <= 228) {
      darkStage = 1;
      darkWipe.style.clipPath = 'inset(0 0 0 0)';
      shell.classList.add('dark-chrome');
      scrubber.classList.add('dark-track');
      winTitle.textContent = 'FlowCyto — AI Agent Hub & Panel Diagnostics';
      setImg(imgA, 'dark_hero.png');
      setImg(imgB, 'agent_hub_diag.png');
      const mIn = easeOutExpo(norm(f, 206, 211));
      imgB.style.opacity = String(mIn);
      camScale = lerp(1.0, 1.12, easeOutExpo(norm(f, 206, 216)));
      topBadge.textContent = '25 MCP Tools · Claude · Codex · Cursor · VS Code';
      topBadge.style.opacity = String(mIn);
      setHud(true, '03 · AI-Native Architecture', 'Automated panel audit & cohort shifts.', 'Live WebSocket bridge (:47831) + native PNG vision MCP', true, 1);
    } else {
      darkStage = 1;
      darkWipe.style.clipPath = 'inset(0 0 0 0)';
      shell.classList.add('dark-chrome');
      scrubber.classList.add('dark-track');
      if (f <= 249) {
        winTitle.textContent = 'FlowCyto — Notion ELN Publish & Interactive Embed';
        setImg(imgA, 'agent_hub_diag.png');
        setImg(imgB, 'notion_modal.png');
        const nIn = easeOutExpo(norm(f, 229, 234));
        imgB.style.opacity = String(nIn);
        camScale = lerp(1.12, 1.06, easeOutExpo(norm(f, 229, 236)));
        topBadge.textContent = 'Notion ELN · Markdown · API Blocks · Live Embed';
        topBadge.style.opacity = '1';
        setHud(true, '03 · Electronic Lab Notebook', 'Publish reports & plots straight to Notion.', 'One-click Markdown, REST blocks & ?embed=notion iframe', true, 1);
      } else {
        winTitle.textContent = 'FlowCyto — Publication Figure Composer (SVG / PDF 1.4)';
        setImg(imgA, 'notion_modal.png');
        setImg(imgB, 'layout_comparison.png');
        const lIn = easeOutExpo(norm(f, 250, 255));
        imgB.style.opacity = String(lIn);
        camScale = lerp(1.06, 1.0, easeOutExpo(norm(f, 250, 257)));
        topBadge.textContent = 'Vector SVG · PDF 1.4 · Donor Overlay';
        topBadge.style.opacity = String(1 - norm(f, 264, 268));
        setHud(true, '03 · Publication Figures', 'Multi-donor overlay to clean SVG & PDF 1.4.', 'Deterministic scientific graphics ready for journals', true, 1 - norm(f, 264, 268));
      }
    }
  } else {
    // Act 4: Dual-Theme Product Lockup & Seamless Loop Dissolve (269 - 299)
    darkStage = 0;
    introLockup.style.opacity = '0';
    setHud(false);
    const out = easeInOut(norm(f, 269, 276));
    winOpacity = 1 - out;
    camScale = lerp(1.0, 0.90, out);
    camY = lerp(0, 38, out);

    const cardIn = easeOutBack(norm(f, 270, 280));
    const cardPop = clamp(cardIn, 0, 1.08);
    finaleBg.style.opacity = String(easeOutExpo(norm(f, 270, 279)) * 0.68);
    finaleCard.style.opacity = String(easeOutExpo(norm(f, 270, 278)));
    finaleCard.style.transform = 'scale(' + lerp(0.92, 1.0, cardPop).toFixed(4) + ')';

    // Seamless transition back to Act 0 porcelain canvas
    loopVeil.style.opacity = String(easeInOut(norm(f, 291, 299)));
  }

  const bgPhaseFrame = winOpacity > 0.92 ? 30 : f;
  drawBackdrop(bgPhaseFrame, darkStage);
  camera.style.opacity = String(clamp(winOpacity, 0, 1));
  camera.style.transform =
    'translate3d(' + camX.toFixed(2) + 'px, ' + camY.toFixed(2) + 'px, 0px) ' +
    'scale(' + camScale.toFixed(4) + ') ' +
    'rotateX(' + camRotX.toFixed(2) + 'deg) rotateY(' + camRotY.toFixed(2) + 'deg)';
};
</script>
</body>
</html>`,
  );
}

function startStaticServer(rootMap) {
  return new Promise((resolvePromise) => {
    const server = http.createServer(async (req, res) => {
      try {
        const cleanUrl = (req.url || '/').split('?')[0];
        if (cleanUrl === '/director.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(rootMap.directorHtml);
          return;
        }
        if (cleanUrl.startsWith('/captures/')) {
          const fname = cleanUrl.slice('/captures/'.length);
          const safe = resolve(captureDir, fname);
          if (!safe.startsWith(resolve(captureDir))) {
            res.writeHead(403).end();
            return;
          }
          const data = await readFile(safe);
          const ct = extname(safe) === '.png' ? 'image/png' : 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': ct });
          res.end(data);
          return;
        }
        res.writeHead(404).end();
      } catch (err) {
        res.writeHead(500).end(String(err));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function renderDirectorFrames(browser, directorHtml, timeline) {
  const { server, baseUrl } = await startStaticServer({ directorHtml });
  try {
    const context = await browser.newContext({
      viewport: REEL_VIEWPORT,
      deviceScaleFactor: 2,
      locale: 'en-US',
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    await page.goto(baseUrl + '/director.html');
    await page.evaluate(() => window.__preloadAll());
    assert.deepEqual(errors, []);

    for (let f = 0; f < timeline.length; f++) {
      await page.evaluate((frameIndex) => window.__renderFrame(frameIndex), timeline[f].vf);
      const outPath = join(renderDir, `frame_${String(f).padStart(4, '0')}.png`);
      await page.screenshot({ path: outPath, animations: 'disabled', caret: 'hide' });
      if (f % 30 === 0 || f === timeline.length - 1) {
        console.log(`[director] rendered frame ${f + 1}/${timeline.length} (2560x1440)`);
      }
    }
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function encodeWebp(durationsPath, expectedFrames) {
  const outWebp = join(temp, 'reel.webp');
  execFileSync(
    'python3',
    [
      '-c',
      String.raw`
from PIL import Image
import glob, json, os, sys

frame_dir = sys.argv[1]
out_path = sys.argv[2]
max_bytes = int(sys.argv[3])
durations_path = sys.argv[4]
expected_frames = int(sys.argv[5])

with open(durations_path) as fp:
    durations = json.load(fp)
assert len(durations) == expected_frames, f"Expected {expected_frames} durations, got {len(durations)}"
expected_total_ms = sum(durations)

paths = sorted(glob.glob(os.path.join(frame_dir, 'frame_*.png')))
assert len(paths) == expected_frames, f"Expected {expected_frames} frames, got {len(paths)}"

frames = []
for p in paths:
    with Image.open(p) as im:
        assert im.size == (2560, 1440), f"Bad frame size {im.size}"
        frames.append(im.convert('RGB'))

chosen = None
for q in [92, 90, 88, 86, 84, 80]:
    cand = out_path + f'.q{q}.webp'
    frames[0].save(
        cand,
        format='WEBP',
        save_all=True,
        append_images=frames[1:],
        duration=durations,
        quality=q,
        method=5,
        minimize_size=True,
        kmin=8,
        kmax=16,
        loop=0,
    )
    sz = os.stat(cand).st_size
    print(f"[encode] q={q} -> {sz:,} bytes ({sz/1024/1024:.2f} MiB)")
    if sz <= max_bytes:
        os.replace(cand, out_path)
        chosen = (q, sz)
        break
    else:
        os.remove(cand)

assert chosen is not None, f"Even q=80 exceeded {max_bytes} bytes!"
q, sz = chosen

with Image.open(out_path) as reel:
    assert reel.is_animated, "WebP must be animated"
    assert reel.info.get('loop') == 0, f"Expected infinite loop=0, got {reel.info.get('loop')}"
    assert reel.size == (2560, 1440), f"Unexpected size {reel.size}"
    assert 1 <= reel.n_frames <= expected_frames, f"Unexpected frame count {reel.n_frames}"
    total_ms = 0
    for i in range(reel.n_frames):
        reel.seek(i)
        reel.load()
        assert reel.size == (2560, 1440), f"frame {i} size={reel.size}"
        assert reel.mode in ('RGB', 'RGBA'), f"frame {i} mode={reel.mode}"
        if reel.mode == 'RGBA':
            assert reel.getextrema()[3] == (255, 255), f"frame {i} has non-opaque alpha {reel.getextrema()[3]}"
        total_ms += reel.info['duration']
    assert total_ms == expected_total_ms, f"Unexpected duration {total_ms}ms != {expected_total_ms}ms"
    print(f"[verified] {reel.size} {reel.mode} {reel.n_frames} frames {total_ms} ms q={q} {sz:,} bytes")
`,
      renderDir,
      outWebp,
      String(MAX_WEBP_BYTES),
      durationsPath,
      String(expectedFrames),
    ],
    { stdio: 'inherit' },
  );
  return outWebp;
}

try {
  await mkdir('assets', { recursive: true });
  const timeline = buildTimeline();
  let previewServer = await preview({ root: 'apps/web', preview: { host: '127.0.0.1', port: 0 } });
  const browser = await chromium.launch();
  try {
    const manifest = await captureLiveStudio(browser, previewServer.resolvedUrls.local[0]);
    await previewServer.close();
    previewServer = null;
    await writeFile(join(temp, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const directorHtml = await buildDirectorHtml(manifest);
    await renderDirectorFrames(browser, directorHtml, timeline);
  } finally {
    await browser.close();
    if (previewServer) await previewServer.close();
  }
  const durationsPath = join(temp, 'durations.json');
  await writeFile(durationsPath, JSON.stringify(timeline.map((t) => t.ms)));
  const outWebp = encodeWebp(durationsPath, timeline.length);
  await copyFile(outWebp, REEL_PATH);
  console.log('[done] wrote', REEL_PATH);
} finally {
  await rm(temp, { recursive: true, force: true });
}
