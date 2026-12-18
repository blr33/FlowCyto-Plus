import { describe, it, expect } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import { jobs } from '../src/workers/engine';
import { viewFor } from '../src/store/workspaceStore';
import { nudge } from '../src/components/plots/GateOverlay';
import { fromScreen, normalizeZoom, panZoom, toScreen, zoomAbout, type Zoom } from '../src/store/zoom';

type Rect = Extract<c.GateNode, { type: 'rectangle' }>;

describe('plot zoom', () => {
  const study = jobs.fixture('pbmc');
  const { data, gates } = study.samples[0];

  it('maps screen fractions and display coordinates as exact inverses', () => {
    const z: Zoom = { x: [0.2, 0.45], y: [0.6, 0.7] };
    for (const p of [[0, 0], [1, 1], [0.3, 0.8], [0.5, 0.25]] as [number, number][]) {
      const back = toScreen(z, fromScreen(z, p));
      expect(back[0]).toBeCloseTo(p[0], 12);
      expect(back[1]).toBeCloseTo(p[1], 12);
    }
  });

  it('clamps windows to the plot, enforces a minimum span, and treats full scale as no zoom', () => {
    expect(normalizeZoom({ x: [0, 1], y: [0, 1] })).toBeUndefined();
    const edge = normalizeZoom({ x: [-0.2, 0.3], y: [0.9, 1.4] })!;
    expect(edge.x).toEqual([0, 0.5]);
    expect(edge.y[0]).toBeCloseTo(0.5, 12);
    expect(edge.y[1]).toBe(1);
    const tiny = normalizeZoom({ x: [0.5, 0.5000001], y: [0.2, 0.3] })!;
    expect(tiny.x[1] - tiny.x[0]).toBeCloseTo(1 / 64, 12);
    // Zooming about a point keeps that point fixed on screen.
    const z = zoomAbout(undefined, [0.3, 0.7], 0.25)!;
    expect(toScreen(z, [0.3, 0.7])[0]).toBeCloseTo(0.3, 12);
    expect(toScreen(z, [0.3, 0.7])[1]).toBeCloseTo(0.7, 12);
    expect(zoomAbout(z, [0.3, 0.7], 4)).toBeUndefined();
    const panned = panZoom(z, 10, 0)!;
    expect(panned.x[1]).toBeCloseTo(1, 12);
  });

  it('bins only events inside the zoom window, with no pile-up on the window edges', () => {
    const v = viewFor(data, gates.find((g) => g.type === 'rectangle'));
    v.type = 'dot';
    const zoom: Zoom = { x: [0.25, 0.5], y: [0.25, 0.5] };
    const full = jobs.plot(data, v, undefined, undefined, 256);
    const zoomed = jobs.plot(data, { ...v, zoom }, undefined, undefined, 256);
    const x = c.transformColumn(data.columns[c.resolveChannelIndex(data, v.x)], v.tx);
    const y = c.transformColumn(data.columns[c.resolveChannelIndex(data, v.y)], v.ty);
    let inside = 0;
    for (let i = 0; i < x.length; i++)
      if (x[i] >= 0.25 && x[i] <= 0.5 && y[i] >= 0.25 && y[i] <= 0.5) inside++;
    const sum = (a: Uint32Array) => a.reduce((s, n) => s + n, 0);
    expect(sum(zoomed.counts!)).toBe(inside);
    expect(inside).toBeLessThan(sum(full.counts!));
    // Edge statistics stay tied to the full scale, not the zoom window.
    expect(zoomed.edgeX).toBe(full.edgeX);
  });

  it('gives a gate drawn while zoomed the same coordinates and counts as one drawn unzoomed', () => {
    const base = gates.find((g): g is Rect => g.type === 'rectangle')!;
    const zoom: Zoom = { x: [base.xMin - 0.05, base.xMax + 0.05], y: [base.yMin - 0.05, base.yMax + 0.05] };
    // The user drags from the screen positions where the gate corners appear in the zoomed plot.
    const a = fromScreen(zoom, toScreen(zoom, [base.xMin, base.yMin]));
    const b = fromScreen(zoom, toScreen(zoom, [base.xMax, base.yMax]));
    const drawn: Rect = { ...base, id: 'zoomed_copy', xMin: a[0], yMin: a[1], xMax: b[0], yMax: b[1] };
    const result = jobs.evaluate(data, [...gates, drawn]);
    expect(result.counts.get('zoomed_copy')).toBe(result.counts.get(base.id));
  });

  it('keeps gate moves in full-scale units and lets gates larger than the window move', () => {
    const base = gates.find((g): g is Rect => g.type === 'rectangle')!;
    const saved = viewFor(data, base);
    const cx = (base.xMin + base.xMax) / 2,
      cy = (base.yMin + base.yMax) / 2;
    // A 4x window that sits entirely inside the gate.
    const zoom: Zoom = { x: [cx - 0.01, cx + 0.01], y: [cy - 0.01, cy + 0.01] };
    const moved = nudge(base, saved, { ...saved, zoom }, 'ArrowRight', 0.5) as Rect;
    // Half a screen width at this zoom is 0.01 in display units.
    expect(moved.xMin - base.xMin).toBeCloseTo(0.01, 9);
    expect(moved.yMin).toBeCloseTo(base.yMin, 12);
  });
});
