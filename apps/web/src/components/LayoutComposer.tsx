import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { defaultTransformForChannel, resolveChannelIndex, type FcsDataset } from '@flowcyto/cyto-core';
import { useStudio, viewFor } from '../store/workspaceStore';
import { DRAG_GATE, DRAG_SAMPLE } from './WorkspaceTree';
import type { Layout, Sample, Study, View } from '../store/model';
import type { FigureConfig } from '../workers/layout';
import { run } from '../store/compute';
import { Icon, save } from './UI';

/** Same palette the figure renderer uses for histograms. */
const LAYER_COLORS = ['#0284c7', '#f97316', '#16a34a', '#9333ea', '#e11d48', '#0d9488'];

const JOURNAL_WIDTH_PRESETS = [
  { id: 'single', label: 'Single col (89 mm)', widthMm: 89 },
  { id: 'oneHalf', label: '1.5 col (135 mm)', widthMm: 135 },
  { id: 'full', label: 'Full width (180 mm)', widthMm: 180 },
] as const;

type WidthPresetId = (typeof JOURNAL_WIDTH_PRESETS)[number]['id'];

function pickDefaultMarker(ds: FcsDataset, fallback: string): string {
  const cd25 = ds.channels.find((c) => c.stain === 'CD25');
  if (cd25) return cd25.name;
  const fluor = ds.channels.find((c) => !c.isScatterOrTime && !/^time$|^event/i.test(c.name));
  if (fluor) return fluor.name;
  if (fallback && resolveChannelIndex(ds, fallback) >= 0) return fallback;
  return ds.channels[0]?.name ?? fallback;
}

function formatChannelDescriptor(ds: FcsDataset, channelName: string): string {
  const idx = resolveChannelIndex(ds, channelName);
  const ch = idx >= 0 ? ds.channels[idx] : undefined;
  if (!ch) return channelName;
  return ch.stain && ch.stain.toLowerCase() !== ch.name.toLowerCase()
    ? `${ch.stain} · ${ch.name}`
    : ch.name;
}

function plotModeLabel(type: View['type']): string {
  if (type === 'contour') return 'Contour';
  if (type === 'zebra') return 'Zebra';
  return 'Density';
}

function derivePanelTitle(
  panelIndex: number,
  panel: Layout['panels'][number],
  sample: Sample,
  marker: string,
  view: View,
): string {
  const letter = String.fromCharCode(65 + (panelIndex % 26));
  const own = panel.view;
  const hist = own ? own.type === 'histogram' || own.type === 'ridge' : panel.histogram;
  const descriptor = hist
    ? formatChannelDescriptor(sample.data, own ? own.x : marker)
    : plotModeLabel((own ?? view).type);
  const gate = panel.gateId !== 'root' ? sample.gates.find((g) => g.id === panel.gateId) : undefined;
  return `${letter}  ${sample.name} · ${descriptor}${gate ? ` (${gate.name})` : ''}`;
}

function defaults(study: Study, index: number, view: View, gateId: string): Layout {
  const safeIndex = Math.max(0, Math.min(study.samples.length - 1, index));
  const sample = study.samples[safeIndex];
  const marker = pickDefaultMarker(sample.data, view.x);
  const other = study.samples.findIndex(
    (s) =>
      s !== sample &&
      s.role === 'sample' &&
      [view.x, view.y, marker].every((n) => resolveChannelIndex(s.data, n) >= 0),
  );
  return {
    marker,
    view,
    dark: false,
    overlay: false,
    panels: Array.from({ length: 4 }, (_, i) => {
      const id = i % 2 && other >= 0 ? other : safeIndex;
      const gated = i < 2 && study.samples[id].gates.some((g) => g.id === gateId);
      return {
        sample: id,
        gateId: gated ? gateId : 'root',
        histogram: i >= 2,
        // Empty title signals live auto-derived title (panel letter + sample + active channel/mode)
        title: '',
      };
    }),
  };
}

function sanitizeLayout(
  raw: Layout,
  study: Study,
  activeIndex: number,
  activeView: View,
  activeGateId: string,
): Layout {
  const count = study.samples.length;
  const safeIdx = Math.max(0, Math.min(count - 1, activeIndex));
  const activeDs = study.samples[safeIdx].data;

  // If saved layout references channels from a different fixture or has no panels, regenerate cleanly
  const viewValid =
    resolveChannelIndex(activeDs, raw.view.x) >= 0 && resolveChannelIndex(activeDs, raw.view.y) >= 0;
  if (raw.panels.length === 0) return raw;
  if (!viewValid) {
    return defaults(study, safeIdx, activeView, activeGateId);
  }

  let changed = false;
  const panels = raw.panels.map((p) => {
    const clampedSample = Math.max(0, Math.min(count - 1, p.sample));
    const targetSample = study.samples[clampedSample];
    if (p.view && resolveChannelIndex(targetSample.data, p.view.x) < 0) {
      changed = true;
      return { ...p, sample: clampedSample, view: undefined };
    }
    const gateLostByRemoval =
      clampedSample !== p.sample && p.gateId !== 'root' && !targetSample.gates.some((g) => g.id === p.gateId);
    const nextGateId = gateLostByRemoval ? 'root' : p.gateId;
    if (clampedSample !== p.sample || nextGateId !== p.gateId) {
      changed = true;
      return { ...p, sample: clampedSample, gateId: nextGateId };
    }
    return p;
  });

  const panel0Ds = study.samples[panels[0].sample].data;
  const markerValid = resolveChannelIndex(panel0Ds, raw.marker) >= 0;
  const nextMarker = markerValid ? raw.marker : pickDefaultMarker(panel0Ds, raw.view.x);
  if (nextMarker !== raw.marker) changed = true;

  return changed ? { ...raw, marker: nextMarker, panels } : raw;
}

const DRAG_PANEL = 'application/x-flowcyto-panel';
const PLOT_TYPES: { id: View['type']; label: string }[] = [
  { id: 'density', label: 'Density' },
  { id: 'contour', label: 'Contour' },
  { id: 'zebra', label: 'Zebra' },
  { id: 'histogram', label: 'Histogram' },
];
type Panel = Layout['panels'][number];

export function LayoutComposer() {
  const s = useStudio(),
    { study, exclude } = s;

  const [widthPreset, setWidthPreset] = useState<WidthPresetId>('full');
  const [images, set] = useState<string[]>([]);
  const [error, report] = useState('');
  const [dropAt, setDropAt] = useState<number | 'end' | null>(null);

  const studySig = useMemo(
    () =>
      study.fixture +
      '|' +
      study.samples.map((x) => `${x.name}:${x.data.channels.map((c) => c.name).join(',')}`).join(';'),
    [study.fixture, study.samples],
  );

  // New layouts start empty: the user builds the figure by dragging plots in.
  const emptyLayout = useMemo<Layout | undefined>(() => {
    if (!study.samples.length) return undefined;
    const base = defaults(study, s.index, s.view, s.gateId);
    return { ...base, panels: [] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studySig]);

  const layout = useMemo(() => {
    if (!study.samples.length || !emptyLayout) return undefined;
    return sanitizeLayout(study.layout ?? emptyLayout, study, s.index, s.view, s.gateId);
  }, [study, emptyLayout, s.index, s.view, s.gateId]);

  const widthMm = JOURNAL_WIDTH_PRESETS.find((p) => p.id === widthPreset)?.widthMm ?? 180;
  const cols = Math.max(1, Math.min(6, layout?.cols ?? 2));

  const exportConfig = useMemo<FigureConfig>(
    () => ({
      widthMm,
      colormap: s.lut,
      cols: layout && layout.panels.length <= 1 ? 1 : cols,
    }),
    [widthMm, s.lut, layout?.panels.length, cols],
  );

  useEffect(() => {
    if (!layout || !study.samples.length || !layout.panels.length) {
      set([]);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      run('figure', study.samples, layout, exclude, 'preview', exportConfig).then(
        (result) => {
          if (live) {
            set(result.images!);
            report('');
          }
        },
        (e) => {
          if (live) {
            report(String(e));
            set([]);
          }
        },
      );
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [study.samples, layout, exclude, exportConfig]);

  const [reportGroup, setReportGroup] = useState('');
  if (!layout || !study.samples.length) {
    return (
      <div className="page">
        <h1>Layout Composer</h1>
        <p>Load at least one FCS sample to compose a publication figure.</p>
      </div>
    );
  }

  const { panels, overlay, dark } = layout;
  const update = (patch: Partial<Layout>) => s.setLayout({ ...layout, ...patch });
  const change = (i: number, patch: Partial<Panel>) =>
    update({ panels: panels.map((p, j) => (j === i ? { ...p, ...patch } : p)) });

  const sampleByName = (name: string) => study.samples.findIndex((x) => x.name === name);
  const panelView = (p: Panel): View => {
    const v = p.view ?? (p.histogram ? { ...layout.view, x: layout.marker, type: 'histogram' as const } : layout.view);
    const { zoom: _z, ...rest } = v;
    return rest;
  };
  const isHist = (v: View) => v.type === 'histogram' || v.type === 'ridge';
  /** A new panel showing one population of one sample on the axes it was gated on. */
  const panelFor = (sampleIdx: number, gateId: string): Panel => {
    const sm = study.samples[sampleIdx];
    const g = sm.gates.find((x) => x.id === gateId);
    const { zoom: _z, ...v } = g ? viewFor(sm.data, g) : s.view;
    return { title: '', sample: sampleIdx, gateId: g ? g.id : 'root', histogram: isHist(v), view: v };
  };
  const insert = (at: number, add: Panel[]) => update({ panels: [...panels.slice(0, at), ...add, ...panels.slice(at)] });

  const accepts = (e: DragEvent) =>
    [DRAG_GATE, DRAG_SAMPLE, DRAG_PANEL].some((t) => e.dataTransfer.types.includes(t));
  const dragOver = (target: number | 'end') => (e: DragEvent) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = e.dataTransfer.types.includes(DRAG_PANEL) ? 'move' : 'copy';
    setDropAt(target);
  };
  /** Drop on a panel replaces its population or sample, or swaps panels; drop on the end tile adds a panel. */
  const drop = (target: number | 'end') => (e: DragEvent) => {
    e.preventDefault();
    setDropAt(null);
    const gate = e.dataTransfer.getData(DRAG_GATE);
    const sampleName = e.dataTransfer.getData(DRAG_SAMPLE);
    const moved = e.dataTransfer.getData(DRAG_PANEL);
    if (moved !== '') {
      const from = Number(moved);
      if (!Number.isInteger(from) || from === target) return;
      const next = [...panels];
      const [p] = next.splice(from, 1);
      next.splice(target === 'end' ? next.length : target, 0, p);
      update({ panels: next });
      return;
    }
    if (target === 'end') {
      if (gate) insert(panels.length, [panelFor(s.index, gate)]);
      else if (sampleName) {
        const idx = sampleByName(sampleName);
        if (idx >= 0) {
          const has = study.samples[idx].gates.some((g) => g.id === s.gateId);
          insert(panels.length, [panelFor(idx, has ? s.gateId : 'root')]);
        }
      }
      return;
    }
    const p = panels[target];
    if (isHist(panelView(p))) {
      // Histograms: a dropped population or sample is overlaid on the same axes.
      let layer: { sample: number; gateId: string } | null = null;
      if (gate) {
        const sm = study.samples[p.sample];
        if (gate === 'root' || sm.gates.some((x) => x.id === gate)) layer = { sample: p.sample, gateId: gate };
      } else if (sampleName) {
        const idx = sampleByName(sampleName);
        if (idx >= 0)
          layer = {
            sample: idx,
            gateId: p.gateId === 'root' || study.samples[idx].gates.some((x) => x.id === p.gateId) ? p.gateId : 'root',
          };
      }
      const existing = p.layers ?? [];
      if (
        layer &&
        !(layer.sample === p.sample && layer.gateId === p.gateId) &&
        !existing.some((l) => l.sample === layer!.sample && l.gateId === layer!.gateId)
      )
        change(target, {
          layers: [...existing, { ...layer, color: LAYER_COLORS[(existing.length + 1) % LAYER_COLORS.length] }],
        });
      return;
    }
    if (gate) {
      const sm = study.samples[p.sample];
      const g = sm.gates.find((x) => x.id === gate);
      change(target, { gateId: g || gate === 'root' ? gate : p.gateId, title: '' });
    } else if (sampleName) {
      const idx = sampleByName(sampleName);
      if (idx >= 0) change(target, { sample: idx, title: '' });
    }
  };
  /** Copy a panel once for every other biological sample, right after it (one row per population). */
  const repeatForSamples = (i: number) => {
    const p = panels[i];
    const copies = study.samples
      .map((x, idx) => ({ x, idx }))
      .filter(({ x, idx }) => x.role === 'sample' && idx !== p.sample)
      .map(({ idx }) => ({ ...p, sample: idx, title: '' }));
    insert(i + 1, copies);
  };

  function download(format: 'svg' | 'pdf') {
    void s.task(async () => {
      const { file } = await run('figure', study.samples, layout!, exclude, format, exportConfig);
      await save('figure.' + format, file!, format === 'svg' ? 'image/svg+xml' : 'application/pdf');
    });
  }

  /** Batch report (fork): the whole layout repeated once per sample, as one PDF. */
  const groups = [...new Set(study.samples.map((x) => x.group).filter((g): g is string => !!g))];
  const reportSamples = study.samples
    .map((x, idx) => ({ x, idx }))
    .filter(({ x }) => x.role === 'sample' && (!reportGroup || x.group === reportGroup));
  function batchReport() {
    void s.task(async () => {
      const batchPanels = reportSamples.flatMap(({ x, idx }) =>
        panels.map((p) => ({
          ...p,
          sample: idx,
          title: p.title ? x.name + ' · ' + p.title : '',
          layers: p.layers?.map((l) => (l.sample === p.sample ? { ...l, sample: idx } : l)),
        })),
      );
      const { file } = await run(
        'figure',
        study.samples,
        { ...layout!, panels: batchPanels },
        exclude,
        'pdf',
        { ...exportConfig, cols: Math.max(1, panels.length) },
      );
      await save('batch-report' + (reportGroup ? '-' + reportGroup : '') + '.pdf', file!, 'application/pdf');
    });
  }

  function downloadPng() {
    void s.task(async () => {
      const { file } = await run('figure', study.samples, layout!, exclude, 'svg', exportConfig);
      const svgText = String(file ?? '');
      const vbMatch = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svgText);
      const vbW = vbMatch ? Number.parseFloat(vbMatch[1]) : 960;
      const vbH = vbMatch ? Number.parseFloat(vbMatch[2]) : 760;
      const pxW = Math.max(300, Math.round((widthMm / 25.4) * 300));
      const pxH = Math.max(200, Math.round((pxW * vbH) / Math.max(1, vbW)));
      const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
      const svgUrl = URL.createObjectURL(svgBlob);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Failed to rasterize figure SVG for 300 DPI PNG'));
          el.src = svgUrl;
        });
        const canvas = document.createElement('canvas');
        canvas.width = pxW;
        canvas.height = pxH;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable');
        ctx.fillStyle = dark ? '#0f172a' : '#ffffff';
        ctx.fillRect(0, 0, pxW, pxH);
        ctx.drawImage(img, 0, 0, pxW, pxH);
        const pngBlob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'),
        );
        const bytes = new Uint8Array(await pngBlob.arrayBuffer());
        await save(`figure-${widthMm}mm-300dpi.png`, bytes, 'image/png');
      } finally {
        URL.revokeObjectURL(svgUrl);
      }
    });
  }

  return (
    <div className="page layoutPage">
      <div className="row spread wrap">
        <div>
          <h1>Layout Composer</h1>
          <p className="tabSubtitle">
            Drag populations or samples from the left panel onto the page to build a figure. Export clean SVG, vector PDF, or 300 DPI PNG at journal widths.
          </p>
        </div>
        <div className="row wrap">
          <button
            title="Add the plot that is open on the Canvas tab"
            onClick={() => insert(panels.length, [{ ...panelFor(s.index, s.gateId), view: (({ zoom: _z, ...v }) => v)(s.view), histogram: isHist(s.view) }])}
          >
            <Icon name="plus" size={13} /> Add panel
          </button>
          <button disabled={!panels.length} onClick={() => update({ panels: [] })} title="Remove all panels">
            Clear
          </button>
          <label className="row" style={{ gap: 4 }}>
            <span className="smallText">Columns</span>
            <select
              aria-label="Columns"
              data-testid="layout-cols"
              value={cols}
              onChange={(e) => update({ cols: Number(e.target.value) })}
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button onClick={() => update({ dark: !dark })}>{dark ? 'Light Print' : 'Dark Studio'}</button>
          <select
            aria-label="Journal width preset"
            data-testid="journal-width"
            value={widthPreset}
            onChange={(e) => setWidthPreset(e.target.value as WidthPresetId)}
          >
            {JOURNAL_WIDTH_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
          <button data-testid="export-png" disabled={!panels.length} onClick={downloadPng}>
            <Icon name="export" />
            300 DPI PNG
          </button>
          <button data-testid="export-svg" disabled={!panels.length} onClick={() => download('svg')}>
            <Icon name="export" />
            Export Vector SVG
          </button>
          <button data-testid="export-pdf" className="primary" disabled={!panels.length} onClick={() => download('pdf')}>
            <Icon name="export" />
            Export PDF
          </button>
          <span className="row batchReport" style={{ gap: 4 }}>
            <button
              data-testid="batch-report"
              disabled={!panels.length || reportSamples.length < 1}
              title="One PDF with this layout repeated for every sample: one row per sample"
              onClick={batchReport}
            >
              <Icon name="export" />
              Batch report
            </button>
            {groups.length > 0 && (
              <select aria-label="Batch report samples" value={reportGroup} onChange={(e) => setReportGroup(e.target.value)}>
                <option value="">All samples</option>
                {groups.map((g) => (
                  <option key={g} value={g}>
                    Group {g}
                  </option>
                ))}
              </select>
            )}
          </span>
          <button onClick={() => s.setDialog('notion')}>
            <Icon name="export" />
            Share to Notion
          </button>
        </div>
      </div>
      <div className="row spread wrap">
        <p className="smallText">
          Drop a population on the page to add its plot. Drop a population or sample on a plot to change it, or on a histogram
          to overlay it. Drag a plot by its title bar to move it. {exclude ? 'QC retained.' : 'All acquired events.'}
        </p>
        {study.samples.filter((x) => x.role === 'sample').length > 1 && (
          <label>
            <input type="checkbox" checked={overlay} onChange={(e) => update({ overlay: e.target.checked })} />
            Overlay another sample on histograms · dashed, peak normalized
          </label>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="figure layoutGrid" data-testid="layout-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {panels.map((p, i) => {
          const label = 'Panel ' + (i + 1) + ' ';
          const sample = study.samples[p.sample] ?? study.samples[0];
          const v = panelView(p);
          const autoTitle = derivePanelTitle(i, p, sample, layout.marker, layout.view);
          const displayTitle = p.title || autoTitle;
          const channels = sample.data.channels.filter((ch) => !/^time$/i.test(ch.name));
          const chLabel = (name: string) => formatChannelDescriptor(sample.data, name);
          const setAxis = (axis: 'x' | 'y', name: string) => {
            const ch = sample.data.channels[resolveChannelIndex(sample.data, name)];
            const spec = ch ? defaultTransformForChannel(ch, sample.data.modality) : v[axis === 'x' ? 'tx' : 'ty'];
            change(i, { view: { ...v, [axis]: name, ['t' + axis]: spec }, title: '' });
          };
          return (
            <div
              key={i}
              className={'layoutPanel card' + (dropAt === i ? ' dropTarget' : '')}
              data-testid={'layout-panel-' + i}
              onDragOver={dragOver(i)}
              onDragLeave={() => setDropAt(null)}
              onDrop={drop(i)}
            >
              <div
                className="row layoutPanelHead"
                draggable
                title="Drag to move this plot"
                onDragStart={(e) => {
                  e.dataTransfer.setData(DRAG_PANEL, String(i));
                  e.dataTransfer.effectAllowed = 'move';
                }}
              >
                <Icon name="grid" size={12} />
                <input
                  aria-label={label + 'title'}
                  value={displayTitle}
                  placeholder={autoTitle}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    change(i, { title: nextVal === autoTitle ? '' : nextVal });
                  }}
                />
                <button
                  className="flat xBtn"
                  aria-label={'Remove panel ' + (i + 1)}
                  title="Remove this plot"
                  onClick={() => update({ panels: panels.filter((_, j) => i !== j) })}
                >
                  ×
                </button>
              </div>
              <div className="row wrap layoutPanelControls">
                <select
                  aria-label={label + 'sample'}
                  value={p.sample}
                  onChange={(e) => change(i, { sample: Number(e.target.value), title: '' })}
                >
                  {study.samples.map((x, idx) => (
                    <option key={idx} value={idx}>
                      {x.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={label + 'population'}
                  value={p.gateId}
                  onChange={(e) => change(i, { gateId: e.target.value, title: '' })}
                >
                  <option value="root">All Events</option>
                  {p.gateId !== 'root' && !sample.gates.some((g) => g.id === p.gateId) && (
                    <option disabled value={p.gateId}>
                      Missing gate
                    </option>
                  )}
                  {sample.gates.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={label + 'plot type'}
                  value={isHist(v) ? 'histogram' : v.type}
                  onChange={(e) => {
                    const type = e.target.value as View['type'];
                    change(i, { view: { ...v, type }, histogram: type === 'histogram', title: '' });
                  }}
                >
                  {PLOT_TYPES.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <select aria-label={label + 'X axis'} value={v.x} onChange={(e) => setAxis('x', e.target.value)}>
                  {channels.map((ch) => (
                    <option key={ch.name} value={ch.name}>
                      X · {chLabel(ch.name)}
                    </option>
                  ))}
                </select>
                {!isHist(v) && (
                  <select aria-label={label + 'Y axis'} value={v.y} onChange={(e) => setAxis('y', e.target.value)}>
                    {channels.map((ch) => (
                      <option key={ch.name} value={ch.name}>
                        Y · {chLabel(ch.name)}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  className="flat"
                  data-testid={'repeat-samples-' + i}
                  title="Add a copy of this plot for every other sample, right after it"
                  disabled={study.samples.filter((x) => x.role === 'sample').length < 2}
                  onClick={() => repeatForSamples(i)}
                >
                  Repeat for all samples
                </button>
              </div>
              {isHist(v) && (
                <div className="layerList" data-testid={'layers-' + i}>
                  <span className="layerChip">
                    <input
                      type="color"
                      aria-label={label + 'color'}
                      value={p.color ?? (p.layers?.length ? LAYER_COLORS[0] : LAYER_COLORS[p.sample % LAYER_COLORS.length])}
                      onChange={(e) => change(i, { color: e.target.value })}
                    />
                    <span className="truncate">
                      {sample.name} · {p.gateId === 'root' ? 'All Events' : (sample.gates.find((g) => g.id === p.gateId)?.name ?? '?')}
                    </span>
                  </span>
                  {(p.layers ?? []).map((l, k) => {
                    const ls = study.samples[l.sample];
                    const name =
                      (ls?.name ?? '?') +
                      ' · ' +
                      (l.gateId === 'root' ? 'All Events' : (ls?.gates.find((g) => g.id === l.gateId)?.name ?? '?'));
                    return (
                      <span className="layerChip" key={k}>
                        <input
                          type="color"
                          aria-label={label + 'layer ' + (k + 1) + ' color'}
                          value={l.color ?? LAYER_COLORS[(k + 1) % LAYER_COLORS.length]}
                          onChange={(e) =>
                            change(i, {
                              layers: p.layers!.map((x, j) => (j === k ? { ...x, color: e.target.value } : x)),
                            })
                          }
                        />
                        <span className="truncate">{name}</span>
                        <button
                          className="flat xBtn"
                          aria-label={'Remove layer ' + (k + 1) + ' from panel ' + (i + 1)}
                          title="Remove this overlay"
                          onClick={() => change(i, { layers: p.layers!.filter((_, j) => j !== k) })}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                  {(p.layers?.length ?? 0) > 0 ? (
                    <label className="row layerOffset">
                      <span className="smallText">Offset</span>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        aria-label={label + 'offset'}
                        value={p.offset ?? 0}
                        onChange={(e) => change(i, { offset: Number(e.target.value) })}
                      />
                    </label>
                  ) : (
                    <span className="smallText">Drop more populations or samples on this histogram to overlay them.</span>
                  )}
                </div>
              )}
              {images[i] && (
                <img
                  alt={displayTitle || label}
                  draggable={false}
                  src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(images[i])}
                />
              )}
            </div>
          );
        })}
        <button
          type="button"
          className={'layoutAdd' + (dropAt === 'end' ? ' dropTarget' : '') + (panels.length ? '' : ' first')}
          data-testid="layout-drop"
          onDragOver={dragOver('end')}
          onDragLeave={() => setDropAt(null)}
          onDrop={drop('end')}
          onClick={() => insert(panels.length, [{ ...panelFor(s.index, s.gateId), view: (({ zoom: _z, ...v }) => v)(s.view), histogram: isHist(s.view) }])}
          title="Drop a population or sample here, or click to add the plot open on the Canvas tab"
        >
          <span className="emptyPlus" aria-hidden>
            +
          </span>
          <span>Drop a population or sample here</span>
        </button>
      </div>
    </div>
  );
}
