import {
  exportPlotSvg,
  exportFigureSvg,
  exportFigurePdf,
  evaluateGateDag,
  resolveChannelIndex,
  defaultTransformForChannel,
  type ColormapName,
  type PlotExportOptions,
  type PlotGateAnnotation,
  type FcsDataset,
  type GateNode,
  type QuadrantGateNode,
} from '@flowcyto/cyto-core';
import type { Sample, Layout, View } from '../store/model';

type Panel = { ds: FcsDataset; options: PlotExportOptions };

export interface FigureConfig {
  cols?: number;
  widthMm?: number;
  colormap?: ColormapName;
  axisLabelMode?: 'both' | 'stain' | 'channel';
}

const w = 480;
const h = 380;

const SAMPLE_COLORS = ['#0284c7', '#f97316', '#16a34a', '#9333ea', '#e11d48', '#0d9488'];

function panelSvg({ ds, options }: Panel) {
  return exportPlotSvg(ds, options);
}

export function vectorFigure(panels: Panel[], config: FigureConfig = {}) {
  return exportFigureSvg(panels, {
    cols: config.cols,
    widthMm: config.widthMm,
    theme: panels[0]?.options.theme,
  });
}

export function pdfFigure(panels: Panel[], config: FigureConfig = {}) {
  return exportFigurePdf(panels, {
    cols: config.cols,
    widthMm: config.widthMm,
    theme: panels[0]?.options.theme,
  });
}

function formatChannelDescriptor(ds: FcsDataset, channelName: string): string {
  const idx = resolveChannelIndex(ds, channelName);
  const ch = idx >= 0 ? ds.channels[idx] : undefined;
  if (!ch) return channelName;
  return ch.stain && ch.stain.toLowerCase() !== ch.name.toLowerCase()
    ? `${ch.stain} · ${ch.name}`
    : ch.name;
}

function pickSafeChannel(ds: FcsDataset, preferred: string, fallbackIndex = 0): string {
  if (preferred && resolveChannelIndex(ds, preferred) >= 0) return preferred;
  const nonTime = ds.channels.filter((c) => !/^time$|^event/i.test(c.name));
  return nonTime[fallbackIndex]?.name ?? ds.channels[fallbackIndex]?.name ?? ds.channels[0]?.name ?? preferred;
}

function isGateCompatibleWithAxes(
  ds: FcsDataset,
  gate: GateNode | undefined,
  xIdx: number,
  yIdx: number | undefined,
  isHist: boolean,
): gate is Exclude<GateNode, { type: 'boolean' }> {
  if (!gate || gate.type === 'boolean') return false;
  if (resolveChannelIndex(ds, gate.xChannel) !== xIdx) return false;
  if (gate.type === 'range') return true;
  return !isHist && yIdx !== undefined && resolveChannelIndex(ds, gate.yChannel) === yIdx;
}

function isLinkedQuadrant(a: GateNode, b: GateNode): b is QuadrantGateNode {
  return (
    a.type === 'quadrant' &&
    b.type === 'quadrant' &&
    a.parentId === b.parentId &&
    a.xChannel === b.xChannel &&
    a.yChannel === b.yChannel
  );
}

function buildGateAnnotations(
  gates: readonly GateNode[],
  activeGateId: string | undefined,
  parentId: string | null,
  counts: Map<string, number>,
): Record<string, PlotGateAnnotation> {
  const annotations: Record<string, PlotGateAnnotation> = {};
  const parentCount = counts.get(parentId ?? 'root') ?? 0;

  // Handle linked 4-way quadrant sets with largest-remainder tenths allocation (sums to exactly 100.0%)
  const handledQuadIds = new Set<string>();
  for (const g of gates) {
    if (g.type !== 'quadrant' || handledQuadIds.has(g.id)) continue;
    const group = gates.filter((other): other is QuadrantGateNode => isLinkedQuadrant(g, other));
    if (group.length === 4 && parentCount > 0) {
      const sum = group.reduce((acc, q) => acc + (counts.get(q.id) ?? 0), 0);
      if (sum === parentCount) {
        const items = group.map((q) => {
          const c = counts.get(q.id) ?? 0;
          const exact = (c * 1000) / parentCount;
          return { q, c, exact, tenths: Math.floor(exact) };
        });
        const rem = 1000 - items.reduce((a, v) => a + v.tenths, 0);
        [...items]
          .sort((a, b) => b.exact - b.tenths - (a.exact - a.tenths))
          .slice(0, rem)
          .forEach((v) => v.tenths++);
        for (const { q, c, tenths } of items) {
          handledQuadIds.add(q.id);
          annotations[q.id] = {
            pctParent: tenths / 10,
            count: c,
            label: `${(tenths / 10).toFixed(1)}%`,
            active: activeGateId !== undefined ? q.id === activeGateId : true,
          };
        }
        continue;
      }
    }
  }

  for (const g of gates) {
    if (handledQuadIds.has(g.id)) continue;
    const c = counts.get(g.id) ?? 0;
    const pct = parentCount > 0 ? (c / parentCount) * 100 : 0;
    annotations[g.id] = {
      pctParent: pct,
      count: c,
      label: parentCount > 0 ? `${pct.toFixed(1)}%` : undefined,
      active: activeGateId !== undefined ? g.id === activeGateId : true,
    };
  }
  return annotations;
}

function plotTypeLabel(viewType: View['type']): string {
  if (viewType === 'contour') return 'Contour';
  if (viewType === 'zebra') return 'Zebra';
  return 'Density';
}

export function figure(
  samples: Sample[],
  layout: Layout,
  exclude: boolean,
  format: 'preview' | 'svg' | 'pdf',
  config: FigureConfig = {},
) {
  if (!samples.length) {
    throw Error('No samples available to render figure');
  }
  const { marker, panels, view, overlay, dark } = layout;
  const evalCache = new Map<Sample, ReturnType<typeof evaluateGateDag>>();

  function evalSample(s: Sample) {
    let cached = evalCache.get(s);
    if (!cached) {
      const rootMask = exclude ? s.qc.mask : undefined;
      cached = evaluateGateDag(s.data, s.gates, { rootMask });
      evalCache.set(s, cached);
    }
    return cached;
  }

  function resolveMask(s: Sample, id: string | null): Uint8Array | undefined {
    const rootMask = exclude ? s.qc.mask : undefined;
    if (!id || id === 'root') return rootMask;
    const ev = evalSample(s);
    return ev.masks.get(id) ?? rootMask;
  }

  const plots = panels.map(({ sample, gateId, histogram: legacyHist, title, view: own, layers, offset, color }, panelIndex): Panel => {
    // A panel with its own view uses its own axes and plot type; older layouts share layout.view/marker.
    const histogram = own ? own.type === 'histogram' || own.type === 'ridge' : legacyHist;
    const pv: View = own ?? view;
    const panelMarker = own ? own.x : marker;
    const safeSampleIdx = Math.max(0, Math.min(samples.length - 1, sample));
    const s = samples[safeSampleIdx];
    const ds = s.data;
    const ev = evalSample(s);
    const g = gateId !== 'root' ? s.gates.find((node) => node.id === gateId) : undefined;

    const resolvedMarker = pickSafeChannel(ds, panelMarker, 0);
    const resolvedX = histogram ? resolvedMarker : pickSafeChannel(ds, pv.x, 0);
    const resolvedY = histogram ? undefined : pickSafeChannel(ds, pv.y, 1);
    const xIdx = resolveChannelIndex(ds, resolvedX);
    const yIdx = resolvedY !== undefined ? resolveChannelIndex(ds, resolvedY) : undefined;

    const xTx =
      resolvedX === pv.x && (!histogram || own)
        ? pv.tx
        : defaultTransformForChannel(ds.channels[xIdx], ds.modality);
    const yTx =
      !histogram && resolvedY !== undefined
        ? resolvedY === pv.y
          ? pv.ty
          : defaultTransformForChannel(ds.channels[yIdx!], ds.modality)
        : undefined;

    const plotType: PlotExportOptions['plotType'] = histogram
      ? 'histogram'
      : pv.type === 'contour'
        ? 'contour'
        : pv.type === 'zebra'
          ? 'zebra'
          : 'density';

    // Derive dynamic title when panel title is empty; preserve custom user titles cleanly
    const panelLetter = String.fromCharCode(65 + (panelIndex % 26));
    const autoBase =
      `${panelLetter}  ${s.name} · ` +
      (histogram ? formatChannelDescriptor(ds, resolvedMarker) : plotTypeLabel(pv.type));
    const trimmedTitle = title.trim();
    const resolvedTitle = trimmedTitle
      ? g && !trimmedTitle.includes(g.name)
        ? `${trimmedTitle} / ${g.name}`
        : trimmedTitle
      : g
        ? `${autoBase} (${g.name})`
        : autoBase;

    // FlowJo / Canvas parity: when viewing a gate on its defining axes, plot its parent population
    // and draw ALL sibling gates + percentages on top; otherwise plot the gated subset + direct child gates.
    const gateMatchesAxes = isGateCompatibleWithAxes(ds, g, xIdx, yIdx, histogram);
    const plottedParentId = gateMatchesAxes ? (g!.parentId ?? null) : (g?.id ?? null);
    const plottedMask = resolveMask(s, plottedParentId);

    const visibleGates = s.gates.filter((node) => {
      if ((node.parentId ?? null) !== plottedParentId) return false;
      return isGateCompatibleWithAxes(ds, node, xIdx, yIdx, histogram);
    });

    const activeGateId = gateMatchesAxes ? g!.id : undefined;
    const gateAnnotations =
      visibleGates.length > 0
        ? buildGateAnnotations(visibleGates, activeGateId, plottedParentId, ev.counts)
        : undefined;

    const primaryColor = SAMPLE_COLORS[safeSampleIdx % SAMPLE_COLORS.length];

    const options: PlotExportOptions = {
      title: resolvedTitle,
      width: w,
      height: h,
      bins: plotType === 'density' ? 200 : 128,
      theme: dark ? 'dark' : 'light',
      colormap: config.colormap ?? 'turbo',
      plotType,
      xChannel: resolvedX,
      yChannel: resolvedY,
      xTransform: xTx,
      yTransform: yTx,
      mask: plottedMask,
      gates: visibleGates.length > 0 ? visibleGates : undefined,
      gateAnnotations,
      primaryColor,
      axisLabelMode: config.axisLabelMode,
    };

    // Overlaid histograms (fork): each layer is its own population, normalized to its own peak.
    const layerSpecs = histogram
      ? (layers ?? []).flatMap((l, k) => {
          const ls = samples[l.sample];
          if (!ls || resolveChannelIndex(ls.data, resolvedMarker) < 0) return [];
          const lg = l.gateId === 'root' ? undefined : ls.gates.find((node) => node.id === l.gateId);
          if (l.gateId !== 'root' && !lg) return [];
          return [
            {
              dataset: ls.data,
              mask: resolveMask(ls, l.gateId),
              color: l.color ?? SAMPLE_COLORS[(k + 1) % SAMPLE_COLORS.length],
              label: `${ls.name} · ${lg ? lg.name : 'All Events'}`,
            },
          ];
        })
      : [];
    if (layerSpecs.length) {
      options.layers = layerSpecs;
      options.layerOffset = Math.max(0, Math.min(100, offset ?? 0)) / 100;
      options.mask = resolveMask(s, gateId);
      options.gates = undefined;
      options.gateAnnotations = undefined;
      options.primaryColor = color ?? SAMPLE_COLORS[0];
      options.primaryLabel = `${s.name} · ${g ? g.name : 'All Events'}`;
    } else if (color && histogram) options.primaryColor = color;

    if (overlay && histogram && !layerSpecs.length) {
      const hasMatchingGate = (a: Sample) =>
        a !== s &&
        a.role === 'sample' &&
        resolveChannelIndex(a.data, resolvedMarker) >= 0 &&
        (gateId === 'root' || a.gates.some((node) => node.id === gateId));
      const hasChannelOnly = (a: Sample) =>
        a !== s && a.role === 'sample' && resolveChannelIndex(a.data, resolvedMarker) >= 0;

      const exactIdx = samples.findIndex(hasMatchingGate);
      const fallbackIdx = exactIdx >= 0 ? exactIdx : samples.findIndex(hasChannelOnly);

      if (fallbackIdx >= 0) {
        const other = samples[fallbackIdx];
        const useGateId = exactIdx >= 0 ? gateId : 'root';
        const compColorIdx =
          fallbackIdx % SAMPLE_COLORS.length === safeSampleIdx % SAMPLE_COLORS.length
            ? (fallbackIdx + 1) % SAMPLE_COLORS.length
            : fallbackIdx % SAMPLE_COLORS.length;
        options.primaryLabel = s.name;
        options.comparator = {
          dataset: other.data,
          label: exactIdx >= 0 ? other.name : `${other.name} (All)`,
          mask: resolveMask(other, useGateId),
          color: SAMPLE_COLORS[compColorIdx],
        };
      }
    }

    return { ds, options };
  });

  if (format === 'preview') return { images: plots.map(panelSvg) };
  return { file: format === 'svg' ? vectorFigure(plots, config) : pdfFigure(plots, config) };
}
