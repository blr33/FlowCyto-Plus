import {
  bin1D,
  bin2D,
  extractContourLevels,
  sampleColormap,
  smoothGrid2D,
  type ColormapName,
} from '../binning.js';
import {
  defaultTransformForChannel,
  forwardTransformValue,
  generateAxisTicks,
} from '../transforms.js';
import type {
  FcsDataset,
  GateNode,
  PopulationStats,
  TransformSpec,
} from '../types.js';
import { escapeXml } from './xml.js';

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

function formatCsvCell(v: string | number, sep: string): string {
  if (typeof v === 'number') {
    return String(v);
  }
  let s = String(v);
  if (CSV_FORMULA_PREFIX_RE.test(s)) {
    s = `'${s}`;
  }
  if (s.includes(sep) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

/** Export population statistics as tidy CSV or TSV. */
export function exportStatsTable(
  stats: readonly PopulationStats[],
  format: 'csv' | 'tsv' = 'csv',
  sampleName = 'Sample',
): string {
  const sep = format === 'tsv' ? '\t' : ',';
  const esc = (v: string | number): string => formatCsvCell(v, sep);

  // Collect all channel names present across stats
  const chNames = new Set<string>();
  for (const s of stats) {
    for (const k of Object.keys(s.channels)) chNames.add(k);
  }
  const orderedChannels = [...chNames];

  const header = [
    'Sample',
    'GateID',
    'Population',
    'ParentID',
    'Count',
    'PctParent',
    'PctTotal',
    ...orderedChannels.flatMap((c) => [`${c}_MFI`, `${c}_gMFI`, `${c}_Median`, `${c}_rSD`]),
  ];

  const fmtNum = (v: number, digits: number): string | number =>
    Number.isFinite(v) ? Number(v.toFixed(digits)) : '';

  const rows = [header.map(esc).join(sep)];
  for (const s of stats) {
    const base: Array<string | number> = [
      sampleName,
      s.gateId,
      s.gateName,
      s.parentId ?? 'root',
      s.count,
      fmtNum(s.pctParent, 3),
      fmtNum(s.pctTotal, 3),
    ];
    for (const c of orderedChannels) {
      const cs = s.channels[c];
      if (cs) {
        base.push(
          fmtNum(cs.mean, 2),
          fmtNum(cs.gMFI, 2),
          fmtNum(cs.median, 2),
          fmtNum(cs.rSD, 2),
        );
      } else {
        base.push('', '', '', '');
      }
    }
    rows.push(base.map(esc).join(sep));
  }
  return rows.join('\n') + '\n';
}

/**
 * Export population statistics in GraphPad Prism `.pzfx` XML format (Grouped/Column table)
 * plus a Prism-compatible CSV variant.
 */
export function exportPrismPzfx(
  sampleGroups: Array<{
    groupName: string;
    samples: Array<{ sampleName: string; stats: readonly PopulationStats[] }>;
  }>,
  metric: 'pctParent' | 'pctTotal' | 'count' = 'pctParent',
): string {
  const popNames: string[] = [];
  const seen = new Set<string>();
  for (const g of sampleGroups) {
    for (const s of g.samples) {
      for (const st of s.stats) {
        if (!seen.has(st.gateName)) {
          seen.add(st.gateName);
          popNames.push(st.gateName);
        }
      }
    }
  }

  const maxReplicates = Math.max(
    1,
    ...sampleGroups.map((g) => g.samples.length),
  );

  const rowTitlesXml = popNames
    .map((p) => `        <d>${escapeXml(p)}</d>`)
    .join('\n');

  const emptySubCol = `        <Subcolumn>\n${popNames.map(() => '          <d></d>').join('\n')}\n        </Subcolumn>`;

  const yColsXml = sampleGroups
    .map((g) => {
      const subCols = g.samples.map((s) => {
        const lookup = new Map(s.stats.map((st) => [st.gateName, st]));
        const vals = popNames
          .map((p) => {
            const st = lookup.get(p);
            const v = st ? st[metric] : undefined;
            return `          <d>${typeof v === 'number' && Number.isFinite(v) ? v.toFixed(3) : ''}</d>`;
          })
          .join('\n');
        return `        <Subcolumn>\n${vals}\n        </Subcolumn>`;
      });
      // Pad shorter replicate groups so every <YColumn> has exactly maxReplicates <Subcolumn> elements
      while (subCols.length < maxReplicates) {
        subCols.push(emptySubCol);
      }
      return `      <YColumn Width="90" Decimals="2" Subcolumns="${maxReplicates}">
        <Title>${escapeXml(g.groupName)}</Title>
${subCols.join('\n')}
      </YColumn>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<GraphPadPrismFile PrismXMLVersion="5.00">
  <Created>
    <OriginalVersion CreatedByProgram="FlowCyto" CreatedByVersion="0.1.0"/>
  </Created>
  <Table ID="Table0" XFormat="none" TableType="TwoWay" EVFormat="AsteriskAfterNumber">
    <Title>FlowCyto Population Summary (${escapeXml(metric)})</Title>
    <RowTitlesColumn Width="140">
      <Subcolumn>
${rowTitlesXml}
      </Subcolumn>
    </RowTitlesColumn>
${yColsXml}
  </Table>
</GraphPadPrismFile>
`;
}

/** Export raw or compensated FCS columnar events to CSV. */
export function exportEventsCsv(
  dataset: FcsDataset,
  mask: Uint8Array | null = null,
  maxEvents?: number,
): string {
  const header = dataset.channels.map((c) => formatCsvCell(c.name, ',')).join(',');
  const lines = [header];
  const par = dataset.channels.length;
  let written = 0;
  for (let e = 0; e < dataset.eventCount; e++) {
    if (mask && mask[e] === 0) continue;
    const row = new Array<string>(par);
    for (let c = 0; c < par; c++) {
      row[c] = String(Number(dataset.columns[c][e].toPrecision(6)));
    }
    lines.push(row.join(','));
    written++;
    if (maxEvents !== undefined && written >= maxEvents) break;
  }
  return lines.join('\n') + '\n';
}

export interface PythonHandoffBundle {
  eventsCsv: string;
  metadataJson: string;
  exportAnnDataScript: string;
  loadFlowKitScript: string;
}

function escapeScriptString(s: string): string {
  return s
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n');
}

/**
 * Generate a self-contained Python AnnData (.h5ad) & FlowKit handoff bundle.
 */
export function exportPythonHandoff(
  dataset: FcsDataset,
  options: { fcsFileName?: string; wspFileName?: string; maxEvents?: number } = {},
): PythonHandoffBundle {
  const fcsName = options.fcsFileName ?? dataset.sampleName;
  const wspName = options.wspFileName ?? 'workspace.wsp';
  const escFcs = escapeScriptString(fcsName);
  const escH5ad = escapeScriptString(`${fcsName.replace(/\.fcs$/i, '')}.h5ad`);
  const escWsp = escapeScriptString(wspName);
  const eventsCsv = exportEventsCsv(dataset, null, options.maxEvents);
  const metadataJson = JSON.stringify(
    {
      sampleName: dataset.sampleName,
      version: dataset.version,
      modality: dataset.modality,
      eventCount: dataset.eventCount,
      channels: dataset.channels.map((c) => ({
        name: c.name,
        stain: c.stain,
        range: c.range,
        voltage: c.voltage,
      })),
      spillover: dataset.spillover ?? null,
    },
    null,
    2,
  );

  const exportAnnDataScript = `#!/usr/bin/env python3
"""Convert FlowCyto exported CSV + metadata.json into a standards-compliant AnnData (.h5ad)."""
import json
import numpy as np
import pandas as pd
import anndata as ad

with open("metadata.json", "r", encoding="utf-8") as f:
    meta = json.load(f)

df = pd.read_csv("events.csv")
var = pd.DataFrame(meta["channels"]).set_index("name")
adata = ad.AnnData(X=df.to_numpy(dtype=np.float32), var=var)
adata.uns["flowcyto"] = {
    "sampleName": meta["sampleName"],
    "modality": meta["modality"],
    "spillover": meta.get("spillover"),
}
adata.write_h5ad("${escH5ad}")
print(f"Wrote {adata.shape[0]} events x {adata.shape[1]} channels to .h5ad")
`;

  const loadFlowKitScript = `#!/usr/bin/env python3
"""Load FlowCyto FCS & FlowJo .wsp session using FlowKit."""
import flowkit as fk

sample = fk.Sample("${escFcs}")
print("Loaded sample:", sample.id, "events:", sample.event_count)
# Uncomment if a .wsp file was exported alongside:
# session = fk.Session(fcs_samples=[sample])
# session.import_flowjo_workspace("${escWsp}")
# session.analyze_samples()
# print(session.get_gating_results(sample.id).report)
`;

  return {
    eventsCsv,
    metadataJson,
    exportAnnDataScript,
    loadFlowKitScript,
  };
}

/** Generate an R / Bioconductor (`flowCore` + `flowWorkspace`) handoff script. */
export function exportRFlowCoreScript(
  dataset: FcsDataset,
  options: { fcsFileName?: string; wspFileName?: string } = {},
): string {
  const fcsName = escapeScriptString(options.fcsFileName ?? dataset.sampleName);
  const wspName = escapeScriptString(options.wspFileName ?? 'workspace.wsp');
  // estimateLogicle() already returns a transformList; arcsinhTransform() returns a single transform
  const txBlock =
    dataset.modality === 'cytof'
      ? 'tf <- arcsinhTransform(a = 0, b = 1/5, c = 0)\nff_tx <- transform(ff, transformList(fl_cols, tf))'
      : 'lgcl <- estimateLogicle(ff, channels = fl_cols)\nff_tx <- transform(ff, lgcl)';

  return `# FlowCyto -> R / Bioconductor (flowCore / flowWorkspace) Handoff Script
library(flowCore)
library(flowWorkspace)

ff <- read.FCS("${fcsName}", transformation = FALSE, truncate_max_range = FALSE)
print(ff)

# Apply embedded spillover matrix if available
spill <- keyword(ff)$\`$SPILLOVER\`
if (!is.null(spill)) {
  ff <- compensate(ff, spill)
}

fl_cols <- colnames(ff)[!grepl("^(FSC|SSC|Time|Event_length)", colnames(ff), ignore.case = TRUE)]
${txBlock}

# To import FlowCyto-exported FlowJo .wsp gates:
# ws <- open_flowjo_xml("${wspName}")
# gs <- flowjo_to_gatingset(ws, name = 1)
# print(gs_pop_get_stats(gs))
`;
}

export interface PlotComparatorSpec {
  dataset: FcsDataset;
  label?: string;
  mask?: Uint8Array | null;
  color?: string;
}

export interface PlotExportOptions {
  xChannel: string;
  yChannel?: string;
  xTransform?: TransformSpec;
  yTransform?: TransformSpec;
  plotType?: 'density' | 'contour' | 'histogram';
  theme?: 'light' | 'dark';
  colormap?: ColormapName;
  width?: number;
  height?: number;
  title?: string;
  gates?: readonly GateNode[];
  mask?: Uint8Array | null;
  bins?: number;
  /** Optional comparator dataset to overlay (with automatic legend in SVG and PDF) */
  comparator?: PlotComparatorSpec;
  /** Optional legend label for the primary sample (defaults to dataset.sampleName) */
  primaryLabel?: string;
}

function tryFindChannelIndex(dataset: FcsDataset, query: string | undefined): number {
  if (!query || !query.trim()) return -1;
  const trimmed = query.trim();
  const exact = dataset.channels.findIndex(
    (c) =>
      c.name === trimmed ||
      (c.stain.length > 0 && c.stain === trimmed) ||
      c.label === trimmed,
  );
  if (exact >= 0) return exact;
  const lower = trimmed.toLowerCase();
  const stripped = lower.replace(/^(?:fjcomp-|comp-|unmixed-)/i, '');
  return dataset.channels.findIndex(
    (c) =>
      c.name.toLowerCase() === lower ||
      c.name.toLowerCase() === stripped ||
      (c.stain.length > 0 && (c.stain.toLowerCase() === lower || c.stain.toLowerCase() === stripped)) ||
      c.name.toLowerCase().includes(stripped) ||
      (c.stain.length > 0 && c.stain.toLowerCase().includes(stripped)),
  );
}

function findChannelIndex(dataset: FcsDataset, query: string): number {
  if (!query || !query.trim()) {
    throw new Error(`Channel query is empty for dataset "${dataset.sampleName}"`);
  }
  const ci = tryFindChannelIndex(dataset, query);
  if (ci < 0) {
    throw new Error(`Channel "${query}" not found in dataset "${dataset.sampleName}"`);
  }
  return ci;
}

const SAFE_SVG_COLOR_RE =
  /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgb|hsl)a?\(\s*[0-9.]+%?(?:\s*,\s*[0-9.]+%?){2}(?:\s*,\s*[0-9.]+%?)?\s*\)|[a-zA-Z]{3,20})$/;

function sanitizeSvgColor(color: string | undefined, fallback = '#2563eb'): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_SVG_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function toDisplayCoord(val: number, tx: TransformSpec | undefined, isRaw: boolean): number {
  if (!isRaw || !tx) return val;
  if (val === -Infinity) return 0;
  if (val === Infinity) return 1;
  return forwardTransformValue(val, tx);
}

function formatAxisLabel(ch: { name: string; stain: string; label: string }): string {
  if (ch.stain && ch.stain.toLowerCase() !== ch.name.toLowerCase()) {
    return `${ch.stain} · ${ch.name}`;
  }
  return ch.name;
}

function hexToPdfRgb(hex: string, fallback = '0.976 0.451 0.086'): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return fallback;
  const n = Number.parseInt(m[1], 16);
  return `${(((n >> 16) & 255) / 255).toFixed(3)} ${(((n >> 8) & 255) / 255).toFixed(3)} ${((n & 255) / 255).toFixed(3)}`;
}

function sampleRawEllipseDisplayPoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  angleRad: number,
  xTx: TransformSpec,
  yTx: TransformSpec,
  segments = 48,
): Array<[number, number]> {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * Math.PI * 2;
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    const rawX = cx + ex * cosA - ey * sinA;
    const rawY = cy + ex * sinA + ey * cosA;
    pts.push([forwardTransformValue(rawX, xTx), forwardTransformValue(rawY, yTx)]);
  }
  return pts;
}

function renderGateSvg(
  dataset: FcsDataset,
  gate: GateNode,
  xIdx: number,
  yIdx: number | undefined,
  xTx: TransformSpec,
  yTx: TransformSpec | undefined,
  px: (nx: number) => number,
  py: (ny: number) => number,
  strokeColor: string,
): string {
  const safeStroke = escapeXml(strokeColor);
  const isRaw = gate.coordinateSpace === 'raw';
  const gxTx = gate.xTransform ?? xTx;
  const gyTx = gate.yTransform ?? yTx;
  const matchesX = (ch: string) => tryFindChannelIndex(dataset, ch) === xIdx;
  const matchesY = (ch: string) => yIdx !== undefined && tryFindChannelIndex(dataset, ch) === yIdx;

  if (gate.type === 'polygon' && matchesX(gate.xChannel) && matchesY(gate.yChannel) && gate.vertices.length >= 3) {
    const dispVerts = gate.vertices.map(([vx, vy]) => [
      toDisplayCoord(vx, gxTx, isRaw),
      toDisplayCoord(vy, gyTx, isRaw),
    ]);
    const pts = dispVerts.map(([dx, dy]) => `${px(dx).toFixed(1)},${py(dy).toFixed(1)}`).join(' ');
    const cx = dispVerts.reduce((a, v) => a + v[0], 0) / dispVerts.length;
    const cy = dispVerts.reduce((a, v) => a + v[1], 0) / dispVerts.length;
    return `<polygon points="${pts}" fill="${safeStroke}" fill-opacity="0.10" stroke="${safeStroke}" stroke-width="1.6"/>
    <text x="${px(cx).toFixed(1)}" y="${(py(cy) - 4).toFixed(1)}" fill="${safeStroke}" font-size="10" font-weight="600" text-anchor="middle">${escapeXml(gate.name)}</text>`;
  }
  if (gate.type === 'rectangle' && matchesX(gate.xChannel) && matchesY(gate.yChannel)) {
    const x1 = px(toDisplayCoord(gate.xMin, gxTx, isRaw));
    const x2 = px(toDisplayCoord(gate.xMax, gxTx, isRaw));
    const y1 = py(toDisplayCoord(gate.yMax, gyTx, isRaw));
    const y2 = py(toDisplayCoord(gate.yMin, gyTx, isRaw));
    return `<rect x="${Math.min(x1, x2).toFixed(1)}" y="${Math.min(y1, y2).toFixed(1)}" width="${Math.abs(x2 - x1).toFixed(1)}" height="${Math.abs(y2 - y1).toFixed(1)}" fill="${safeStroke}" fill-opacity="0.10" stroke="${safeStroke}" stroke-width="1.6"/>
    <text x="${((x1 + x2) / 2).toFixed(1)}" y="${(Math.min(y1, y2) - 4).toFixed(1)}" fill="${safeStroke}" font-size="10" font-weight="600" text-anchor="middle">${escapeXml(gate.name)}</text>`;
  }
  if (gate.type === 'ellipse' && matchesX(gate.xChannel) && matchesY(gate.yChannel)) {
    if (isRaw && gyTx) {
      const dispPts = sampleRawEllipseDisplayPoints(
        gate.cx,
        gate.cy,
        gate.rx,
        gate.ry,
        gate.angleRad,
        gxTx,
        gyTx,
      );
      const pts = dispPts.map(([dx, dy]) => `${px(dx).toFixed(1)},${py(dy).toFixed(1)}`).join(' ');
      const cx = px(toDisplayCoord(gate.cx, gxTx, true));
      const topY = Math.min(...dispPts.map(([, dy]) => py(dy)));
      return `<polygon points="${pts}" fill="${safeStroke}" fill-opacity="0.10" stroke="${safeStroke}" stroke-width="1.6"/>
    <text x="${cx.toFixed(1)}" y="${(topY - 4).toFixed(1)}" fill="${safeStroke}" font-size="10" font-weight="600" text-anchor="middle">${escapeXml(gate.name)}</text>`;
    }
    const cx = px(gate.cx);
    const cy = py(gate.cy);
    const rx = Math.abs(px(gate.cx + gate.rx) - cx);
    const ry = Math.abs(py(gate.cy + gate.ry) - cy);
    const deg = (-gate.angleRad * 180) / Math.PI;
    return `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" transform="rotate(${deg.toFixed(2)} ${cx.toFixed(1)} ${cy.toFixed(1)})" fill="${safeStroke}" fill-opacity="0.10" stroke="${safeStroke}" stroke-width="1.6"/>
    <text x="${cx.toFixed(1)}" y="${(cy - ry - 4).toFixed(1)}" fill="${safeStroke}" font-size="10" font-weight="600" text-anchor="middle">${escapeXml(gate.name)}</text>`;
  }
  if (gate.type === 'quadrant' && matchesX(gate.xChannel) && matchesY(gate.yChannel)) {
    const cx = px(toDisplayCoord(gate.cx, gxTx, isRaw));
    const cy = py(toDisplayCoord(gate.cy, gyTx, isRaw));
    return `<line x1="${px(0).toFixed(1)}" y1="${cy.toFixed(1)}" x2="${px(1).toFixed(1)}" y2="${cy.toFixed(1)}" stroke="${safeStroke}" stroke-width="1.2" stroke-dasharray="4 3"/>
    <line x1="${cx.toFixed(1)}" y1="${py(0).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${py(1).toFixed(1)}" stroke="${safeStroke}" stroke-width="1.2" stroke-dasharray="4 3"/>`;
  }
  if (gate.type === 'range' && matchesX(gate.xChannel)) {
    const x1 = px(toDisplayCoord(gate.min, gxTx, isRaw));
    const x2 = px(toDisplayCoord(gate.max, gxTx, isRaw));
    const midY = (py(0) + py(1)) / 2;
    return `<line x1="${x1.toFixed(1)}" y1="${midY.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${midY.toFixed(1)}" stroke="${safeStroke}" stroke-width="2"/>
    <line x1="${x1.toFixed(1)}" y1="${(midY - 8).toFixed(1)}" x2="${x1.toFixed(1)}" y2="${(midY + 8).toFixed(1)}" stroke="${safeStroke}" stroke-width="2"/>
    <line x1="${x2.toFixed(1)}" y1="${(midY - 8).toFixed(1)}" x2="${x2.toFixed(1)}" y2="${(midY + 8).toFixed(1)}" stroke="${safeStroke}" stroke-width="2"/>`;
  }
  return '';
}

/**
 * Export a publication-grade vector SVG cytometry plot (Light Print or Dark Studio theme)
 * with scientific axis ticks, density/contour rendering, and vector gate overlays.
 */
export function exportPlotSvg(dataset: FcsDataset, options: PlotExportOptions): string {
  const width = options.width ?? 520;
  const height = options.height ?? 460;
  const theme = options.theme ?? 'light';
  const colormap: ColormapName = options.colormap ?? 'viridis';
  const plotType = options.plotType ?? (options.yChannel ? 'density' : 'histogram');

  const padL = 64;
  const padR = 24;
  const padT = 36;
  const padB = 52;
  const pw = width - padL - padR;
  const ph = height - padT - padB;

  const bg = theme === 'dark' ? '#0f172a' : '#ffffff';
  const panelBg = theme === 'dark' ? '#111827' : '#f8fafc';
  const fg = theme === 'dark' ? '#e2e8f0' : '#0f172a';
  const muted = theme === 'dark' ? '#475569' : '#cbd5e1';
  const gateStroke = theme === 'dark' ? '#38bdf8' : '#0284c7';

  const xIdx = findChannelIndex(dataset, options.xChannel);
  const xCh = dataset.channels[xIdx];
  const xTx = options.xTransform ?? defaultTransformForChannel(xCh, dataset.modality);
  const xTicks = generateAxisTicks(xTx);

  const px = (nx: number) => padL + Math.max(0, Math.min(1, nx)) * pw;
  const py = (ny: number) => padT + (1 - Math.max(0, Math.min(1, ny))) * ph;

  const elements: string[] = [];
  let yLabelText: string | undefined;
  let resolvedYIdx: number | undefined;
  let resolvedYTx: TransformSpec | undefined;

  if (plotType === 'histogram' || !options.yChannel) {
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, {
      bins: options.bins ?? 128,
      transform: xTx,
    });
    const maxV = Math.max(1e-6, h.maxKde);
    const pts: string[] = [`${px(0).toFixed(1)},${py(0).toFixed(1)}`];
    for (let i = 0; i < h.bins; i++) {
      const nx = (i + 0.5) / h.bins;
      const ny = h.kde[i] / maxV;
      pts.push(`${px(nx).toFixed(1)},${py(ny).toFixed(1)}`);
    }
    pts.push(`${px(1).toFixed(1)},${py(0).toFixed(1)}`);
    elements.push(
      `<polygon points="${pts.join(' ')}" fill="#0ea5e9" fill-opacity="0.28" stroke="#0284c7" stroke-width="1.6"/>`,
    );

    if (options.comparator) {
      const compColor = sanitizeSvgColor(options.comparator.color, '#f97316');
      const compIdx = findChannelIndex(options.comparator.dataset, options.xChannel);
      const compH = bin1D(options.comparator.dataset.columns[compIdx], options.comparator.mask ?? null, {
        bins: options.bins ?? 128,
        transform: xTx,
      });
      const compMax = Math.max(1e-6, compH.maxKde);
      const compPts: string[] = [];
      for (let i = 0; i < compH.bins; i++) {
        const nx = (i + 0.5) / compH.bins;
        const ny = compH.kde[i] / compMax;
        compPts.push(`${px(nx).toFixed(1)},${py(ny).toFixed(1)}`);
      }
      elements.push(
        `<polyline points="${compPts.join(' ')}" fill="none" stroke="${escapeXml(compColor)}" stroke-width="1.8" stroke-dasharray="5 3"/>`,
      );
    }
  } else {
    const yIdx = findChannelIndex(dataset, options.yChannel);
    const yCh = dataset.channels[yIdx];
    yLabelText = formatAxisLabel(yCh);
    const yTx = options.yTransform ?? defaultTransformForChannel(yCh, dataset.modality);
    resolvedYIdx = yIdx;
    resolvedYTx = yTx;
    const bins = options.bins ?? 64;
    const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
      bins,
      xTransform: xTx,
      yTransform: yTx,
    });

    if (plotType === 'contour') {
      const smooth = smoothGrid2D(binned.counts, bins, bins, 1.4);
      const contours = extractContourLevels(smooth, bins, bins);
      for (const c of contours) {
        const [r, g, b] = sampleColormap(colormap, c.quantile);
        const pathParts: string[] = [];
        for (const [x1, y1, x2, y2] of c.segments) {
          pathParts.push(`M${px(x1).toFixed(1)} ${py(y1).toFixed(1)}L${px(x2).toFixed(1)} ${py(y2).toFixed(1)}`);
        }
        if (pathParts.length > 0) {
          elements.push(
            `<path d="${pathParts.join('')}" fill="none" stroke="rgb(${r},${g},${b})" stroke-width="1.1"/>`,
          );
        }
      }
    } else {
      const cellW = pw / bins;
      const cellH = ph / bins;
      const logMax = Math.log1p(Math.max(1, binned.maxCount));
      for (let by = 0; by < bins; by++) {
        for (let bx = 0; bx < bins; bx++) {
          const c = binned.counts[by * bins + bx];
          if (c === 0) continue;
          const t = Math.log1p(c) / logMax;
          const [r, g, b] = sampleColormap(colormap, t);
          const rx = padL + bx * cellW;
          const ry = padT + (bins - 1 - by) * cellH;
          elements.push(
            `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${(cellW + 0.3).toFixed(1)}" height="${(cellH + 0.3).toFixed(1)}" fill="rgb(${r},${g},${b})"/>`,
          );
        }
      }
    }

    // Y ticks and label
    const yTicks = generateAxisTicks(yTx);
    for (const t of yTicks) {
      const yy = py(t.position);
      elements.push(
        `<line x1="${(padL - (t.major ? 5 : 3)).toFixed(1)}" y1="${yy.toFixed(1)}" x2="${padL}" y2="${yy.toFixed(1)}" stroke="${fg}" stroke-width="1"/>`,
      );
      if (t.major && t.label) {
        elements.push(
          `<text x="${(padL - 8).toFixed(1)}" y="${(yy + 3.5).toFixed(1)}" fill="${fg}" font-size="10" text-anchor="end">${escapeXml(t.label)}</text>`,
        );
      }
    }
    elements.push(
      `<text x="16" y="${(padT + ph / 2).toFixed(1)}" fill="${fg}" font-size="12" font-weight="600" text-anchor="middle" transform="rotate(-90 16 ${(padT + ph / 2).toFixed(1)})">${escapeXml(yLabelText)}</text>`,
    );
  }

  // Comparator legend box (top-right inside plot)
  if (options.comparator) {
    const compColor = sanitizeSvgColor(options.comparator.color, '#f97316');
    const primaryName = options.primaryLabel ?? dataset.sampleName;
    const compName = options.comparator.label ?? options.comparator.dataset.sampleName;
    const maxLen = Math.max(primaryName.length, compName.length);
    const legW = Math.min(pw - 16, Math.max(120, maxLen * 6.2 + 34));
    const legH = 38;
    const legX = padL + pw - legW - 8;
    const legY = padT + 8;
    elements.push(
      `<g class="comparator-legend">
        <rect x="${legX.toFixed(1)}" y="${legY.toFixed(1)}" width="${legW.toFixed(1)}" height="${legH}" rx="4" fill="${bg}" fill-opacity="0.90" stroke="${muted}" stroke-width="1"/>
        <line x1="${(legX + 8).toFixed(1)}" y1="${(legY + 13).toFixed(1)}" x2="${(legX + 24).toFixed(1)}" y2="${(legY + 13).toFixed(1)}" stroke="#0284c7" stroke-width="2"/>
        <text x="${(legX + 29).toFixed(1)}" y="${(legY + 16.5).toFixed(1)}" fill="${fg}" font-size="10">${escapeXml(primaryName)}</text>
        <line x1="${(legX + 8).toFixed(1)}" y1="${(legY + 28).toFixed(1)}" x2="${(legX + 24).toFixed(1)}" y2="${(legY + 28).toFixed(1)}" stroke="${escapeXml(compColor)}" stroke-width="2" stroke-dasharray="4 2"/>
        <text x="${(legX + 29).toFixed(1)}" y="${(legY + 31.5).toFixed(1)}" fill="${fg}" font-size="10">${escapeXml(compName)}</text>
      </g>`,
    );
  }

  // X ticks and label
  for (const t of xTicks) {
    const xx = px(t.position);
    elements.push(
      `<line x1="${xx.toFixed(1)}" y1="${padT + ph}" x2="${xx.toFixed(1)}" y2="${(padT + ph + (t.major ? 5 : 3)).toFixed(1)}" stroke="${fg}" stroke-width="1"/>`,
    );
    if (t.major && t.label) {
      elements.push(
        `<text x="${xx.toFixed(1)}" y="${(padT + ph + 18).toFixed(1)}" fill="${fg}" font-size="10" text-anchor="middle">${escapeXml(t.label)}</text>`,
      );
    }
  }

  // Gate overlays
  if (options.gates) {
    for (const g of options.gates) {
      const resolvedColor = g.color !== undefined ? sanitizeSvgColor(g.color, '#2563eb') : gateStroke;
      const svg = renderGateSvg(
        dataset,
        g,
        xIdx,
        resolvedYIdx,
        xTx,
        resolvedYTx,
        px,
        py,
        resolvedColor,
      );
      if (svg) elements.push(svg);
    }
  }

  const xLabelText = formatAxisLabel(xCh);
  const title = options.title ?? `${dataset.sampleName} — ${xLabelText}${yLabelText ? ` vs ${yLabelText}` : ''}`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Inter, -apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif">
  <rect width="${width}" height="${height}" fill="${bg}"/>
  <text x="${(padL + pw / 2).toFixed(1)}" y="22" fill="${fg}" font-size="13" font-weight="600" text-anchor="middle">${escapeXml(title)}</text>
  <rect x="${padL}" y="${padT}" width="${pw}" height="${ph}" fill="${panelBg}" stroke="${muted}" stroke-width="1"/>
  ${elements.join('\n  ')}
  <rect x="${padL}" y="${padT}" width="${pw}" height="${ph}" fill="none" stroke="${fg}" stroke-width="1.2"/>
  <text x="${(padL + pw / 2).toFixed(1)}" y="${height - 12}" fill="${fg}" font-size="12" font-weight="600" text-anchor="middle">${escapeXml(xLabelText)}</text>
</svg>
`;
}

function escapePdfText(s: string): string {
  // Replace Unicode superscripts and common cytometry Greek/punctuation glyphs with ASCII for Type1 Helvetica
  const ascii = s
    .replaceAll('⁰', '^0')
    .replaceAll('¹', '^1')
    .replaceAll('²', '^2')
    .replaceAll('³', '^3')
    .replaceAll('⁴', '^4')
    .replaceAll('⁵', '^5')
    .replaceAll('⁶', '^6')
    .replaceAll('⁷', '^7')
    .replaceAll('⁻', '-')
    .replaceAll('—', '-')
    .replaceAll('·', ' - ')
    .replaceAll('α', 'a')
    .replaceAll('β', 'b')
    .replaceAll('γ', 'g')
    .replaceAll('δ', 'd')
    .replaceAll('µ', 'u')
    .replaceAll('μ', 'u')
    .replace(/[^\x20-\x7E]/g, '');
  return ascii.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
}

/**
 * Pure-TypeScript valid PDF 1.4 vector exporter (Light Print or Dark Studio theme)
 * with embedded vector axes, tick labels, binned density cells, and gate polygons.
 */
export function exportPlotPdf(dataset: FcsDataset, options: PlotExportOptions): Uint8Array {
  const width = options.width ?? 520;
  const height = options.height ?? 460;
  const theme = options.theme ?? 'light';
  const colormap: ColormapName = options.colormap ?? 'viridis';

  const padL = 64;
  const padR = 24;
  const padT = 36;
  const padB = 52;
  const pw = width - padL - padR;
  const ph = height - padT - padB;

  const xIdx = findChannelIndex(dataset, options.xChannel);
  const xCh = dataset.channels[xIdx];
  const xTx = options.xTransform ?? defaultTransformForChannel(xCh, dataset.modality);
  const xTicks = generateAxisTicks(xTx);

  // PDF origin is bottom-left!
  const px = (nx: number) => padL + Math.max(0, Math.min(1, nx)) * pw;
  const py = (ny: number) => padB + Math.max(0, Math.min(1, ny)) * ph;

  const bgRgb = theme === 'dark' ? '0.059 0.090 0.165' : '1 1 1';
  const panelRgb = theme === 'dark' ? '0.067 0.094 0.153' : '0.973 0.980 0.988';
  const fgRgb = theme === 'dark' ? '0.886 0.910 0.941' : '0.059 0.090 0.165';

  const cmds: string[] = [];
  // Page background & plot panel
  cmds.push(`${bgRgb} rg 0 0 ${width} ${height} re f`);
  cmds.push(`${panelRgb} rg ${padL} ${padB} ${pw} ${ph} re f`);
  let yLabelText: string | undefined;
  let resolvedYIdx: number | undefined;
  let resolvedYTx: TransformSpec | undefined;

  if (!options.yChannel || options.plotType === 'histogram') {
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, {
      bins: options.bins ?? 96,
      transform: xTx,
    });
    const maxV = Math.max(1e-6, h.maxKde);
    cmds.push('0.055 0.647 0.914 rg 0.008 0.518 0.780 RG 1.4 w');
    cmds.push(`${px(0).toFixed(2)} ${py(0).toFixed(2)} m`);
    for (let i = 0; i < h.bins; i++) {
      cmds.push(`${px((i + 0.5) / h.bins).toFixed(2)} ${py(h.kde[i] / maxV).toFixed(2)} l`);
    }
    cmds.push(`${px(1).toFixed(2)} ${py(0).toFixed(2)} l B`);

    if (options.comparator) {
      const compRgb = hexToPdfRgb(options.comparator.color ?? '#f97316');
      const compIdx = findChannelIndex(options.comparator.dataset, options.xChannel);
      const compH = bin1D(options.comparator.dataset.columns[compIdx], options.comparator.mask ?? null, {
        bins: options.bins ?? 96,
        transform: xTx,
      });
      const compMax = Math.max(1e-6, compH.maxKde);
      cmds.push(`q ${compRgb} RG 1.6 w [4 2] 0 d`);
      cmds.push(`${px(0.5 / compH.bins).toFixed(2)} ${py(compH.kde[0] / compMax).toFixed(2)} m`);
      for (let i = 1; i < compH.bins; i++) {
        cmds.push(`${px((i + 0.5) / compH.bins).toFixed(2)} ${py(compH.kde[i] / compMax).toFixed(2)} l`);
      }
      cmds.push('S Q');
    }
  } else {
    const yIdx = findChannelIndex(dataset, options.yChannel);
    const yCh = dataset.channels[yIdx];
    yLabelText = formatAxisLabel(yCh);
    const yTx = options.yTransform ?? defaultTransformForChannel(yCh, dataset.modality);
    resolvedYIdx = yIdx;
    resolvedYTx = yTx;
    const bins = options.bins ?? 64;
    const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
      bins,
      xTransform: xTx,
      yTransform: yTx,
    });
    const cellW = pw / bins;
    const cellH = ph / bins;
    const logMax = Math.log1p(Math.max(1, binned.maxCount));
    for (let by = 0; by < bins; by++) {
      for (let bx = 0; bx < bins; bx++) {
        const c = binned.counts[by * bins + bx];
        if (c === 0) continue;
        const [r, g, b] = sampleColormap(colormap, Math.log1p(c) / logMax);
        cmds.push(
          `${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)} rg ${(padL + bx * cellW).toFixed(2)} ${(padB + by * cellH).toFixed(2)} ${(cellW + 0.25).toFixed(2)} ${(cellH + 0.25).toFixed(2)} re f`,
        );
      }
    }

    // Y ticks
    const yTicks = generateAxisTicks(yTx);
    cmds.push(`${fgRgb} RG ${fgRgb} rg 0.8 w`);
    for (const t of yTicks) {
      const yy = py(t.position);
      cmds.push(`${(padL - (t.major ? 5 : 2.5)).toFixed(2)} ${yy.toFixed(2)} m ${padL} ${yy.toFixed(2)} l S`);
      if (t.major && t.label) {
        cmds.push(`BT /F1 9 Tf ${(padL - 36).toFixed(2)} ${(yy - 3).toFixed(2)} Td (${escapePdfText(t.label)}) Tj ET`);
      }
    }
    // Y axis title (full stain + channel label, rotated 90 deg CCW to match SVG)
    const pdfYLabel = escapePdfText(yLabelText);
    const yTitleStart = padB + ph / 2 - Math.min(ph * 0.4, pdfYLabel.length * 2.6);
    cmds.push(`BT /F1 10 Tf 0 1 -1 0 16 ${yTitleStart.toFixed(2)} Tm (${pdfYLabel}) Tj ET`);
  }

  // Comparator legend box (top-right inside plot)
  if (options.comparator) {
    const compRgb = hexToPdfRgb(options.comparator.color ?? '#f97316');
    const primaryName = escapePdfText(options.primaryLabel ?? dataset.sampleName);
    const compName = escapePdfText(options.comparator.label ?? options.comparator.dataset.sampleName);
    const maxLen = Math.max(primaryName.length, compName.length);
    const legW = Math.min(pw - 16, Math.max(120, maxLen * 5.6 + 34));
    const legH = 34;
    const legX = padL + pw - legW - 8;
    const legY = padB + ph - legH - 8;
    cmds.push(`q ${bgRgb} rg ${fgRgb} RG 0.6 w ${legX.toFixed(2)} ${legY.toFixed(2)} ${legW.toFixed(2)} ${legH} re B`);
    cmds.push(`0.008 0.518 0.780 RG 1.8 w ${(legX + 8).toFixed(2)} ${(legY + 23).toFixed(2)} m ${(legX + 24).toFixed(2)} ${(legY + 23).toFixed(2)} l S`);
    cmds.push(`${fgRgb} rg BT /F1 9 Tf ${(legX + 28).toFixed(2)} ${(legY + 20).toFixed(2)} Td (${primaryName}) Tj ET`);
    cmds.push(`${compRgb} RG 1.8 w [4 2] 0 d ${(legX + 8).toFixed(2)} ${(legY + 10).toFixed(2)} m ${(legX + 24).toFixed(2)} ${(legY + 10).toFixed(2)} l S`);
    cmds.push(`[] 0 d ${fgRgb} rg BT /F1 9 Tf ${(legX + 28).toFixed(2)} ${(legY + 7).toFixed(2)} Td (${compName}) Tj ET Q`);
  }

  // Gate overlays (polygon/rectangle/ellipse/quadrant/range with raw->display projection & channel resolution)
  if (options.gates) {
    const matchesX = (ch: string) => tryFindChannelIndex(dataset, ch) === xIdx;
    const matchesY = (ch: string) =>
      resolvedYIdx !== undefined && tryFindChannelIndex(dataset, ch) === resolvedYIdx;
    cmds.push('0.008 0.518 0.780 RG 1.5 w');
    for (const g of options.gates) {
      const isRaw = g.coordinateSpace === 'raw';
      const gxTx = g.xTransform ?? xTx;
      const gyTx = g.yTransform ?? resolvedYTx;
      if (g.color) {
        cmds.push(`${hexToPdfRgb(sanitizeSvgColor(g.color, '#2563eb'), '0.008 0.518 0.780')} RG`);
      }
      if (g.type === 'polygon' && matchesX(g.xChannel) && matchesY(g.yChannel) && g.vertices.length >= 3) {
        const [x0, y0] = g.vertices[0];
        cmds.push(
          `${px(toDisplayCoord(x0, gxTx, isRaw)).toFixed(2)} ${py(toDisplayCoord(y0, gyTx, isRaw)).toFixed(2)} m`,
        );
        for (let i = 1; i < g.vertices.length; i++) {
          cmds.push(
            `${px(toDisplayCoord(g.vertices[i][0], gxTx, isRaw)).toFixed(2)} ${py(toDisplayCoord(g.vertices[i][1], gyTx, isRaw)).toFixed(2)} l`,
          );
        }
        cmds.push('s');
      } else if (g.type === 'rectangle' && matchesX(g.xChannel) && matchesY(g.yChannel)) {
        const x1 = px(toDisplayCoord(g.xMin, gxTx, isRaw));
        const x2 = px(toDisplayCoord(g.xMax, gxTx, isRaw));
        const y1 = py(toDisplayCoord(g.yMin, gyTx, isRaw));
        const y2 = py(toDisplayCoord(g.yMax, gyTx, isRaw));
        const rx = Math.min(x1, x2);
        const ry = Math.min(y1, y2);
        const rw = Math.abs(x2 - x1);
        const rh = Math.abs(y2 - y1);
        cmds.push(`${rx.toFixed(2)} ${ry.toFixed(2)} ${rw.toFixed(2)} ${rh.toFixed(2)} re S`);
      } else if (g.type === 'ellipse' && matchesX(g.xChannel) && matchesY(g.yChannel) && gyTx) {
        const pts = isRaw
          ? sampleRawEllipseDisplayPoints(g.cx, g.cy, g.rx, g.ry, g.angleRad, gxTx, gyTx)
          : Array.from({ length: 48 }, (_, i) => {
              const t = (i / 48) * Math.PI * 2;
              const ex = g.rx * Math.cos(t);
              const ey = g.ry * Math.sin(t);
              return [
                g.cx + ex * Math.cos(g.angleRad) - ey * Math.sin(g.angleRad),
                g.cy + ex * Math.sin(g.angleRad) + ey * Math.cos(g.angleRad),
              ] as [number, number];
            });
        cmds.push(`${px(pts[0][0]).toFixed(2)} ${py(pts[0][1]).toFixed(2)} m`);
        for (let i = 1; i < pts.length; i++) {
          cmds.push(`${px(pts[i][0]).toFixed(2)} ${py(pts[i][1]).toFixed(2)} l`);
        }
        cmds.push('s');
      } else if (g.type === 'quadrant' && matchesX(g.xChannel) && matchesY(g.yChannel)) {
        const cx = px(toDisplayCoord(g.cx, gxTx, isRaw));
        const cy = py(toDisplayCoord(g.cy, gyTx, isRaw));
        cmds.push(`${px(0).toFixed(2)} ${cy.toFixed(2)} m ${px(1).toFixed(2)} ${cy.toFixed(2)} l S`);
        cmds.push(`${cx.toFixed(2)} ${py(0).toFixed(2)} m ${cx.toFixed(2)} ${py(1).toFixed(2)} l S`);
      } else if (g.type === 'range' && matchesX(g.xChannel)) {
        const x1 = px(toDisplayCoord(g.min, gxTx, isRaw));
        const x2 = px(toDisplayCoord(g.max, gxTx, isRaw));
        const midY = (py(0) + py(1)) / 2;
        cmds.push(`${x1.toFixed(2)} ${midY.toFixed(2)} m ${x2.toFixed(2)} ${midY.toFixed(2)} l S`);
      }
    }
  }

  // Plot frame + X ticks + labels
  cmds.push(`${fgRgb} RG ${fgRgb} rg 1.1 w ${padL} ${padB} ${pw} ${ph} re S`);
  for (const t of xTicks) {
    const xx = px(t.position);
    cmds.push(`${xx.toFixed(2)} ${padB} m ${xx.toFixed(2)} ${(padB - (t.major ? 5 : 2.5)).toFixed(2)} l S`);
    if (t.major && t.label) {
      cmds.push(`BT /F1 9 Tf ${(xx - 10).toFixed(2)} ${(padB - 16).toFixed(2)} Td (${escapePdfText(t.label)}) Tj ET`);
    }
  }

  const xLabelText = formatAxisLabel(xCh);
  const title = options.title ?? `${dataset.sampleName} - ${xLabelText}${yLabelText ? ` vs ${yLabelText}` : ''}`;
  cmds.push(`BT /F1 11 Tf ${padL} ${(height - 22).toFixed(2)} Td (${escapePdfText(title)}) Tj ET`);
  cmds.push(`BT /F1 10 Tf ${(padL + pw / 2 - 24).toFixed(2)} 14 Td (${escapePdfText(xLabelText)}) Tj ET`);

  const streamContent = cmds.join('\n') + '\n';
  const enc = new TextEncoder();
  const streamBytes = enc.encode(streamContent);

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${streamContent}endstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(enc.encode(pdf).length);
    pdf += obj;
  }
  const xrefPos = enc.encode(pdf).length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  return enc.encode(pdf);
}

/**
 * Render an ASCII/Unicode block density scatter plot or 1D histogram for headless CLI inspection.
 */
export function renderAsciiPlot(
  dataset: FcsDataset,
  options: {
    xChannel: string;
    yChannel?: string;
    width?: number;
    height?: number;
    xTransform?: TransformSpec;
    yTransform?: TransformSpec;
    mask?: Uint8Array | null;
  },
): string {
  const width = options.width ?? 56;
  const height = options.height ?? 20;
  const ramp = ' .:-=+*#%@';
  const xIdx = findChannelIndex(dataset, options.xChannel);
  const xCh = dataset.channels[xIdx];
  const xTx = options.xTransform ?? defaultTransformForChannel(xCh, dataset.modality);

  if (!options.yChannel) {
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, {
      bins: width,
      transform: xTx,
    });
    const maxV = Math.max(1, h.maxCount);
    const lines: string[] = [`${dataset.sampleName} | 1D Histogram: ${xCh.label}`];
    for (let row = height - 1; row >= 0; row--) {
      const thresh = ((row + 0.5) / height) * maxV;
      let line = '│';
      for (let col = 0; col < width; col++) {
        line += h.counts[col] >= thresh ? '█' : ' ';
      }
      lines.push(line);
    }
    lines.push('└' + '─'.repeat(width));
    return lines.join('\n');
  }

  const yIdx = findChannelIndex(dataset, options.yChannel);
  const yCh = dataset.channels[yIdx];
  const yTx = options.yTransform ?? defaultTransformForChannel(yCh, dataset.modality);
  const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
    width,
    height,
    xTransform: xTx,
    yTransform: yTx,
  });

  const logMax = Math.log1p(Math.max(1, binned.maxCount));
  const lines: string[] = [
    `${dataset.sampleName} | ${xCh.label} (x) vs ${yCh.label} (y) [n=${binned.totalPlotted}]`,
    '┌' + '─'.repeat(width) + '┐',
  ];
  for (let row = height - 1; row >= 0; row--) {
    let line = '│';
    for (let col = 0; col < width; col++) {
      const c = binned.counts[row * width + col];
      if (c === 0) {
        line += ' ';
      } else {
        const idx = Math.min(ramp.length - 1, Math.max(1, Math.ceil((Math.log1p(c) / logMax) * (ramp.length - 1))));
        line += ramp[idx];
      }
    }
    line += '│';
    lines.push(line);
  }
  lines.push('└' + '─'.repeat(width) + '┘');
  return lines.join('\n');
}
