import { useState, useMemo, useEffect, useRef } from 'react';
import {
  defaultTransformForChannel,
  resolveChannelIndex,
  forwardTransformValue,
  type GateNode,
  type ColormapName,
} from '@flowcyto/cyto-core';
import { popout } from '../store/windowManager';
import { MOD_KEY, useStudio, viewFor, type Drawing } from '../store/workspaceStore';
import { useResult, run } from '../store/compute';
import { AxisScale, GateInspector } from './GateInspector';
import { CytoPlot, isGateCompatible, type FmoGuide } from './plots/CytoPlot';
import { isGateDragging } from './plots/GateOverlay';
import { Channel, HelpTip, Icon, num, pct } from './UI';
import type { Sample, View } from '../workers/engine';

function matchFmoControl(
  fmoSamples: Sample[],
  data: Sample['data'],
  v: View,
): { ctrl: Sample; axis: 'x' | 'y'; channel: string; label: string } | undefined {
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const axesToCheck: Array<{ axis: 'x' | 'y'; name: string }> = hist
    ? [{ axis: 'x', name: v.x }]
    : [
        { axis: 'y', name: v.y },
        { axis: 'x', name: v.x },
      ];
  for (const { axis, name } of axesToCheck) {
    const chIdx = resolveChannelIndex(data, name);
    const ch = chIdx >= 0 ? data.channels[chIdx] : undefined;
    if (!ch) continue;
    const chTokens = [ch.name, ch.name.replace(/-[AWH]$/i, ''), ch.stain?.trim() ?? '']
      .map((t) => t.toLowerCase())
      .filter((t) => t.length >= 2);
    for (const ctrl of fmoSamples) {
      const fmoTokens = ctrl.raw.sampleName
        .replace(/\.(fcs|lmd)$/i, '')
        .split(/[-_/\s]+/)
        .map((t) => t.toLowerCase())
        .filter((t) => t.length >= 2 && !/^(fmo|ctrl|control|donor\d*|sample\d*|tube\d*)$/.test(t));
      if (fmoTokens.some((ft) => chTokens.some((ct) => ct === ft || ct.startsWith(ft + '-')))) {
        const displayLabel = (ch.stain?.trim() || ch.name) + ' FMO';
        return { ctrl, axis, channel: ch.name, label: displayLabel };
      }
    }
  }
  return undefined;
}
function firstFmoChannel(fmoSamples: Sample[], data: Sample['data']): string | undefined {
  for (const ctrl of fmoSamples) {
    const fmoTokens = ctrl.raw.sampleName
      .replace(/\.(fcs|lmd)$/i, '')
      .split(/[-_/\s]+/)
      .map((t) => t.toLowerCase())
      .filter((t) => t.length >= 2 && !/^(fmo|ctrl|control|donor\d*|sample\d*|tube\d*)$/.test(t));
    for (const ch of data.channels) {
      const chTokens = [ch.name, ch.name.replace(/-[AWH]$/i, ''), ch.stain?.trim() ?? '']
        .map((t) => t.toLowerCase())
        .filter((t) => t.length >= 2);
      if (fmoTokens.some((ft) => chTokens.some((ct) => ct === ft || ct.startsWith(ft + '-')))) {
        return ch.name;
      }
    }
  }
  return undefined;
}

const modes = {
  density: 'Pseudocolor Density',
  contour: 'Contour',
  zebra: 'Zebra',
  dot: 'Dot / Backgate',
  histogram: '1D Histogram',
  ridge: 'Ridge / Joyplot',
};
const tools: Drawing[] = ['select', 'polygon', 'rectangle', 'ellipse', 'quadrant', 'range'];
const toolLabels: Record<Drawing, string> = {
  select: 'Select / Drag (V)',
  polygon: 'Polygon (P)',
  rectangle: 'Rectangle (R)',
  ellipse: 'Ellipse (E)',
  quadrant: 'Quadrant (Q)',
  range: '1D Range (G)',
};

function History() {
  const s = useStudio();
  return (
    <div className="row" style={{ gap: 2 }}>
      <button
        className="flat iconOnly"
        title={`Undo (${MOD_KEY}Z)`}
        aria-label="Undo"
        disabled={s.busy || !s.history.past.length}
        onClick={() => s.travel()}
      >
        <Icon name="undo" size={15} />
      </button>
      <button
        className="flat iconOnly"
        title={`Redo (${MOD_KEY === '⌘' ? '⇧⌘Z' : 'Ctrl+Y'})`}
        aria-label="Redo"
        disabled={s.busy || !s.history.future.length}
        onClick={() => s.travel(true)}
      >
        <Icon name="redo" size={15} />
      </button>
    </div>
  );
}

function AutoGate() {
  const s = useStudio();
  return (
    <div className="row" style={{ gap: 4 }}>
      <button
        className="primary"
        data-testid="ai-propose-gates"
        title="Offline local heuristic gating for standard immune panels (no cloud AI). Review before applying."
        onClick={s.propose}
      >
        <Icon name="ai" size={14} /> Auto-Gate
      </button>
      <HelpTip
        label="Offline Auto-Gate"
        text="Runs 100% locally using marker-name & bimodal valley heuristics (no cloud LLM). Best on standard PBMC/immune panels; for custom panels, connect Claude/Codex via AI Agents (MCP) in the bottom-right footer."
      />
    </div>
  );
}

function WindowHeader() {
  const s = useStudio();
  useEffect(() => {
    document.title =
      (popout === 'strategy' ? 'Gating Strategy' : (s.gate?.name ?? 'All Events')) +
      ' · ' +
      s.sample.name +
      ' · FlowCyto';
  }, [s.sample.name, s.gate?.name]);
  return (
    <div className="row windowHeader wrap">
      <select aria-label="Sample" value={s.index} onChange={(e) => s.change(s.study, Number(e.target.value))}>
        {s.study.samples.map((a, i) => (
          <option value={i} key={i}>
            {a.name}
          </option>
        ))}
      </select>
      {popout === 'strategy' && <strong>Gating Strategy</strong>}
      <label className="ml-auto">
        <input
          type="checkbox"
          data-testid="exclude-qc"
          checked={s.exclude}
          onChange={(e) => s.setExclude(e.target.checked)}
        />
        Exclude flagged events
      </label>
      <History />
      <AutoGate />
      <button
        className="flat iconOnly"
        data-testid="theme-toggle"
        aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
        title={s.light ? 'Dark Mode' : 'Light Mode'}
        onClick={() => s.setLight(!s.light)}
      >
        <Icon name={s.light ? 'moon' : 'sun'} size={15} />
      </button>
    </div>
  );
}

function Breadcrumbs() {
  const s = useStudio();
  const path: GateNode[] = [];
  for (let g = s.gate; g; g = s.gates.find((n) => n.id === g?.parentId)) path.unshift(g);
  return (
    <div className="row crumbs">
      <button onClick={() => s.select('root')}>All Events</button>
      {path.map((g) => (
        <span className="row" key={g.id}>
          <Icon name="right" size={11} />
          <button onDoubleClick={() => s.drillGate(g.id)} onClick={() => s.select(g.id)}>
            {g.name}
          </button>
        </span>
      ))}
    </div>
  );
}

function WorkspaceHeader({ grid, toggle }: { grid: boolean; toggle: () => void }) {
  const s = useStudio();
  if (popout)
    return (
      <>
        <WindowHeader />
        <div className="row ancestry">
          <Breadcrumbs />
          <select aria-label="Population" value={s.gateId} onChange={(e) => s.select(e.target.value)}>
            <option value="root">All Events</option>
            {s.gates.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </div>
      </>
    );
  return (
    <div className="row spread pageTitle">
      <div className="min-w-0">
        <div className="row" style={{ gap: 8, minWidth: 0 }}>
          <h1 className="truncate">{s.sample.name}</h1>
          <span className={'badge ' + (s.study.fixture === 'local' ? 'badgeLocal' : '')}>
            {s.study.fixture === 'local' ? 'Local' : 'Demo · simulated'}
          </span>
        </div>
        <Breadcrumbs />
      </div>
      <div className="row" style={{ gap: 6 }}>
        {s.exclude && (
          <button
            className="flat qcNotice"
            data-testid="qc-exclusion-notice"
            title="This workspace excludes events flagged by flow-rate QC. Click to include all events."
            onClick={() => s.setExclude(false)}
          >
            QC-flagged events excluded · Include all
          </button>
        )}
        <History />
        <button
          className="flat"
          title="Zen focus mode (Z)"
          aria-label="Zen focus mode"
          onClick={() => s.setZen(!s.zen)}
        >
          <Icon name="expand" size={14} />
        </button>
        <button className="flat" title="Toggle progression grid" data-testid="grid-toggle" onClick={toggle}>
          <Icon name={grid ? 'grid' : 'focus'} size={15} />
          {grid ? '2 × 3' : '2 × 2'}
        </button>
          <button
            className="flat"
            data-testid="popout-strategy"
            title="Open the full gating hierarchy progression in a separate window"
            onClick={s.openStrategy}
          >
            Strategy <Icon name="popout" size={14} />
          </button>
        <AutoGate />
      </div>
    </div>
  );
}

function Options({
  hasFmo,
  fmoMatch,
  firstFmoCh,
}: {
  hasFmo: boolean;
  fmoMatch: boolean;
  firstFmoCh?: string;
}) {
  const s = useStudio();
  const { data, gates, view: v, setView, lut, setLut, fmo, setFmo } = s;
  const hist = v.type === 'histogram' || v.type === 'ridge';
  function axis(k: 'x' | 'y', ch: string) {
    const t = defaultTransformForChannel(data.channels[resolveChannelIndex(data, ch)], data.modality);
    setView({ ...v, [k]: ch, ['t' + k]: t });
  }
  return (
    <div className="row options">
      <div className="axisPair">
        <Channel axis="X" ds={data} value={v.x} onChange={(a) => axis('x', a)} />
        <AxisScale axis="x" />
      </div>
      <button
        type="button"
        className="flat iconOnly swapBtn"
        title={hist ? 'Swap unavailable on 1D plots' : 'Swap X and Y axes (X)'}
        aria-label="Swap axes"
        disabled={hist}
        onClick={s.swapAxes}
      >
        <Icon name="swap" size={14} />
      </button>
      <div className={'axisPair' + (hist ? ' disabled' : '')}>
        <label className="channel">
          <b>Y</b>
          <select
            aria-label="Y channel"
            disabled={hist}
            value={v.y}
            onChange={(e) => axis('y', e.target.value)}
          >
            {data.channels.map((c) => (
              <option key={c.index} value={c.name}>
                {c.stain && c.stain !== c.name ? c.stain + ' · ' : ''}
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <AxisScale axis="y" disabled={hist} />
      </div>
      <select
        aria-label="Plot type"
        data-testid="plot-type"
        value={v.type}
        onChange={(e) => setView({ ...v, type: e.target.value as View['type'] })}
      >
        {Object.entries(modes).map(([k, l]) => (
          <option key={k} value={k}>
            {l}
          </option>
        ))}
      </select>
      <select
        aria-label="Colormap"
        data-testid="lut-select"
        value={lut}
        onChange={(e) => setLut(e.target.value as ColormapName)}
      >
        {['Viridis', 'Turbo', 'Plasma', 'Magma', 'Jet'].map((a) => (
          <option key={a} value={a.toLowerCase()}>
            {a}
          </option>
        ))}
      </select>
      <label
        title={
          hasFmo
            ? 'Fluorescence minus-one (FMO) control · 99th percentile threshold in parent population'
            : 'Load an FMO control tube to overlay the 99th percentile boundary'
        }
      >
        <input
          type="checkbox"
          data-testid="fmo-toggle"
          disabled={!hasFmo}
          checked={hasFmo && fmo && fmoMatch}
          onChange={(e) => {
            setFmo(e.target.checked);
            if (e.target.checked && !fmoMatch && firstFmoCh) {
              const targetGate = gates.find(
                (g) =>
                  g.type !== 'boolean' &&
                  (g.xChannel === firstFmoCh || ('yChannel' in g && g.yChannel === firstFmoCh)),
              );
              if (targetGate) {
                s.select(targetGate.id);
              } else {
                const t = defaultTransformForChannel(
                  data.channels[resolveChannelIndex(data, firstFmoCh)],
                  data.modality,
                );
                setView(hist ? { ...v, x: firstFmoCh, tx: t } : { ...v, y: firstFmoCh, ty: t });
              }
            }
          }}
        />{' '}
        FMO
      </label>

      {(s.study.comp || s.disabledComp) && (
        <label title="Apply compensation matrix">
          <input type="checkbox" data-testid="comp-toggle" checked={!!s.study.comp} onChange={s.toggleComp} />
          Compensate
        </label>
      )}
    </div>
  );
}

function Progression({ grid = false }: { grid?: boolean }) {
  const s = useStudio();
  const { gates, gate, data, lut } = s;
  const strategy = popout === 'strategy';
  const pref = [
    'ai_cells',
    'ai_singlets',
    'ai_live',
    'ai_lymphocytes',
    'ai_t_cells',
    'ai_cd4_t',
    'ai_cd4_cm',
  ];
  const order = [...new Set([...pref.map((id) => gates.find((g) => g.id === id)), ...gates])].filter(
    (g): g is GateNode => !!g && (strategy || (g.type !== 'boolean' && g.id !== gate?.id)),
  );
  const panelCount = strategy && order.length ? order.length : grid ? 6 : 4;
  const subset = grid || strategy ? order : [order[0], order[1], order[4], order[5], ...order];
  const panels: Array<{ g?: GateNode; view: View; title: string }> = [...new Set(subset)]
    .filter(Boolean)
    .slice(0, panelCount)
    .map((g) => ({ g, view: viewFor(data, g), title: g.name }));
  const unique = data.channels.filter((c) => !/^time$/i.test(c.name));
  for (let i = 0; panels.length < panelCount && unique.length; i++) {
    const a = unique[(i + 2) % unique.length],
      b = unique[(i + 3) % unique.length];
    panels.push({
      title: a.stain || a.name,
      view: {
        x: a.name,
        y: b.name,
        tx: defaultTransformForChannel(a, data.modality),
        ty: defaultTransformForChannel(b, data.modality),
        type: i % 2 ? 'histogram' : 'density',
      },
    });
  }

  return (
    <div className="progression">
      {panels.map(({ g, view, title }, i) => {
        const id = g?.id ?? 'root';
        const focus = () => s.select(id, gates, g ? undefined : view);
        const open = () => s.openPlot(id, g ? undefined : view);
        const selected = strategy && (g ? g.id === gate?.id : s.view.x === view.x && s.view.y === view.y);
        return (
          <section
            key={g?.id ?? i}
            className={'card mini' + (selected ? ' focused' : '')}
            role="button"
            tabIndex={0}
            aria-label={'Focus ' + title}
            aria-pressed={strategy ? !!selected : undefined}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                focus();
              }
            }}
            onClick={focus}
            onDoubleClick={(e) => {
              e.stopPropagation();
              open();
            }}
          >
            <div className="row plotHeader">
              <strong className="truncate" title={title}>
                {title}
              </strong>
              <code className="ml-auto">
                {g ? pct(s.count(g.id), s.count(g.parentId)) : modes[view.type].split(' ').at(-1)}
              </code>
              <button
                className="flat popButton"
                data-testid={'popout-mini-' + i}
                title={'Pop out ' + title}
                onClick={(e) => {
                  e.stopPropagation();
                  open();
                }}
              >
                <Icon name="popout" size={14} />
              </button>
            </div>
            <CytoPlot v={view} gate={g} lut={lut} small />
          </section>
        );
      })}
    </div>
  );
}

// User-built side plots. Each slot is either empty (a dashed "make new plot" box)
// or a plot of one population on chosen axes. Saved in this browser between visits.
type SidePlot = { gateId: string; view: View } | null;
const SIDE_PLOTS_KEY = 'flowcyto.sidePlots.v1';
const MAX_SIDE_PLOTS = 6;
function loadSidePlots(): SidePlot[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SIDE_PLOTS_KEY) ?? '[]');
    if (Array.isArray(raw))
      return Array.from({ length: MAX_SIDE_PLOTS }, (_, i) => {
        const p = raw[i];
        return p && typeof p.gateId === 'string' && p.view && typeof p.view.x === 'string' ? p : null;
      });
  } catch {
    /* Ignore unreadable storage. */
  }
  return Array(MAX_SIDE_PLOTS).fill(null);
}
function populationDepth(gates: GateNode[], g: GateNode): number {
  let depth = 0;
  for (let p = g.parentId; p && depth < 32; depth++) p = gates.find((x) => x.id === p)?.parentId ?? null;
  return depth;
}
function SidePlots({
  count,
  slots,
  setSlot,
}: {
  count: number;
  slots: SidePlot[];
  setSlot: (i: number, p: SidePlot) => void;
}) {
  const s = useStudio();
  const { gates, data, lut } = s;
  const channelOk = (name: string) => resolveChannelIndex(data, name) >= 0;
  return (
    <div className="progression" data-testid="side-plots">
      {slots.slice(0, count).map((slot, i) => {
        if (!slot || !channelOk(slot.view.x) || !channelOk(slot.view.y))
          return (
            <button
              type="button"
              key={'empty-' + i}
              className="card mini emptySlot"
              data-testid={'new-plot-' + i}
              title="Make a new plot of the selected population on the current axes"
              onClick={() => {
                const { zoom: _zoom, ...view } = s.view;
                setSlot(i, { gateId: s.gateId, view });
              }}
            >
              <span className="emptyPlus" aria-hidden>
                +
              </span>
              <span>Make new plot</span>
            </button>
          );
        const g = gates.find((x) => x.id === slot.gateId);
        const gateId = g?.id ?? 'root';
        const name = g?.name ?? 'All Events';
        const axes = (n: string) => {
          const ch = data.channels[resolveChannelIndex(data, n)];
          return ch?.stain?.trim() && ch.stain.trim() !== ch.name ? ch.stain.trim() : n;
        };
        const hist = slot.view.type === 'histogram' || slot.view.type === 'ridge';
        const focus = () => s.select(gateId, gates, slot.view, gateId !== 'root');
        return (
          <section
            key={'plot-' + i}
            className="card mini userPlot"
            data-testid={'side-plot-' + i}
            role="button"
            tabIndex={0}
            aria-label={'Open plot of ' + name + ' in the main view'}
            title="Click to open in the main plot · Double-click to pop out"
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                focus();
              }
            }}
            onClick={focus}
            onDoubleClick={(e) => {
              e.stopPropagation();
              s.openPlot(gateId, slot.view);
            }}
          >
            <div className="row plotHeader">
              <label
                className="gatedOn"
                title="Population this plot shows. Click to change."
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <span className="muted">Gated on</span>
                <select
                  data-testid={'gated-on-' + i}
                  aria-label="Gated on population"
                  value={gateId}
                  onChange={(e) => setSlot(i, { ...slot, gateId: e.target.value })}
                >
                  <option value="root">All Events</option>
                  {gates.map((x) => (
                    <option key={x.id} value={x.id}>
                      {'\u00a0\u00a0'.repeat(populationDepth(gates, x) + 1) + x.name}
                    </option>
                  ))}
                </select>
              </label>
              <code className="ml-auto truncate" title={hist ? axes(slot.view.x) : axes(slot.view.x) + ' × ' + axes(slot.view.y)}>
                {num(s.count(gateId))} events
              </code>
              <button
                className="flat popButton"
                data-testid={'popout-side-' + i}
                title="Pop out"
                onClick={(e) => {
                  e.stopPropagation();
                  s.openPlot(gateId, slot.view);
                }}
              >
                <Icon name="popout" size={14} />
              </button>
              <button
                className="flat popButton"
                data-testid={'remove-plot-' + i}
                title="Remove this plot"
                aria-label="Remove this plot"
                onClick={(e) => {
                  e.stopPropagation();
                  setSlot(i, null);
                }}
              >
                ×
              </button>
            </div>
            <CytoPlot v={slot.view} gate={g} lut={lut} small subset />
          </section>
        );
      })}
    </div>
  );
}

function Metrics() {
  const s = useStudio();
  const { data, view: v, gate } = s;
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const x = data.columns[resolveChannelIndex(data, v.x)];
  const y = data.columns[resolveChannelIndex(data, v.y)];
  const selected = s.mask(gate?.id);
  const ready = !!s.ev && (!gate || !!selected);
  const cachedMfi = useRef<[number, number]>([NaN, NaN]);
  const [mx, my] = useMemo(() => {
    if (!ready || !x || !y) return [NaN, NaN];
    if (isGateDragging()) return cachedMfi.current;
    let sumX = 0,
      sumY = 0,
      nx = 0,
      ny = 0;
    for (let i = 0; i < x.length; i++)
      if (!selected || selected[i]) {
        const xv = x[i],
          yv = y[i];
        if (Number.isFinite(xv)) {
          sumX += xv;
          nx++;
        }
        if (Number.isFinite(yv)) {
          sumY += yv;
          ny++;
        }
      }
    const next: [number, number] = [nx ? sumX / nx : NaN, ny ? sumY / ny : NaN];
    cachedMfi.current = next;
    return next;
  }, [x, y, selected, ready]);
  const count = s.count(gate?.id);
  return (
    <div className="metrics">
      <div>
        <h3>Events</h3>
        <code data-testid="gate-count">{num(count)}</code>
      </div>
      <div>
        <h3>
          {gate?.parentId?.startsWith('Cluster_')
            ? '% of ' + num(s.count(gate.parentId)) + ' sampled'
            : '% Parent'}
        </h3>
        <code>{pct(count, s.count(gate?.parentId))}</code>
      </div>
      <div>
        <h3>% Total</h3>
        <code>{pct(count, s.count())}</code>
      </div>
      <div title={'Mean intensity · ' + v.x}>
        <h3>X MFI</h3>
        <code>{num(mx, 1)}</code>
      </div>
      <div className={hist ? 'muted' : undefined} title={hist ? 'Unused on 1D plots' : 'Mean intensity · ' + v.y}>
        <h3>Y MFI</h3>
        <code>{hist ? '—' : num(my, 1)}</code>
      </div>
    </div>
  );
}

function PlotHeader() {
  const s = useStudio();
  const { data, gate, gates, view: v, setView } = s;
  const children = gates.filter((g) => g.parentId === (gate?.id ?? null));
  const child = children[0];
  const native = viewFor(data, gate);
  const customView =
    gate &&
    (v.x !== native.x ||
      v.y !== native.y ||
      JSON.stringify(v.tx) !== JSON.stringify(native.tx) ||
      JSON.stringify(v.ty) !== JSON.stringify(native.ty));

  return (
    <div className="row plotHeader">
      {s.zen && !popout && (
        <button
          type="button"
          className="flat"
          title="Exit Zen mode (Esc / Z)"
          onClick={() => s.setZen(false)}
        >
          <Icon name="back" size={14} /> Exit Zen
        </button>
      )}
      <strong
        title="Double-click to open this population"
        className="truncate"
        onDoubleClick={() => s.openPlot(s.gateId, v, s.index, s.drilled)}
      >
        {gate?.name ?? 'All Events'}
      </strong>
      {gate && !s.drilled && isGateCompatible(data, gate, v) && (
        <span
          className="plotContext"
          title="The plot renders all events in the parent population so you can see and edit this gate in context"
        >
          on {gate.parentId ? (gates.find((g) => g.id === gate.parentId)?.name ?? 'All Events') : 'All Events'} (
          {num(s.count(gate.parentId ?? 'root'))})
        </span>
      )}
      {s.drilled && gate ? (
        <button
          type="button"
          className="flat drillBadge"
          title="Currently viewing events inside this gate · click to return to parent axes"
          onClick={() => s.select(gate.id, gates, native, false)}
        >
          Subset ←
        </button>
      ) : (
        gate && (
          <button
            type="button"
            className="flat drillAction"
            title="Inspect events inside this gate in-place (double-click gate on plot to open pop-out)"
            onClick={() => s.drillGate(gate.id, true)}
          >
            Enter Subset
          </button>
        )
      )}
      {customView && (
        <button className="flat" onClick={() => setView(native)}>
          Reset axes
        </button>
      )}
      {popout && children.length > 0 && (
        <select
          className="childPicker"
          aria-label="Child population"
          value=""
          onChange={(e) => s.select(e.target.value)}
        >
          <option disabled value="">
            Children ({children.length})
          </option>
          {children.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      )}
      <div className="ml-auto" />
      <GateInspector />
      <div className="row tools" role="toolbar" aria-label="Gate tools">
        {tools.map((t) => (
          <button
            key={t}
            data-testid={'tool-' + t}
            className={s.tool === t ? 'active' : ''}
            title={toolLabels[t]}
            aria-label={t}
            onClick={() => s.setTool(t)}
          >
            <Icon name={t} size={15} />
          </button>
        ))}
      </div>
      <span className="toolSep" aria-hidden />
      <button
        className="flat deleteBtn"
        data-testid="delete-gate"
        title={gate?.type === 'quadrant' ? 'Delete linked quadrants (Del)' : 'Delete gate (Del)'}
        disabled={!gate}
        onClick={s.remove}
      >
        <Icon name="trash" size={15} />
      </button>

      {popout ? (
        <button
          data-testid="popout-child"
          aria-label="Open Child Window"
          title={'Open Child Window · ' + (child?.name ?? gate?.name ?? 'All Events')}
          onClick={() => (child ? s.openPlot(child.id) : s.openPlot(s.gateId, v, s.index, true))}
        >
          Pop Out Child <Icon name="popout" size={14} />
        </button>
      ) : (
        <button
          className="flat popButton"
          data-testid="popout-primary"
          title="Pop out graph"
          onClick={() => s.openPlot(s.gateId, v, s.index, s.drilled)}
        >
          <Icon name="popout" size={15} />
        </button>
      )}
    </div>
  );
}

export function CanvasWorkspace() {
  const s = useStudio();
  const { gate, data, view: v, lut, fmo } = s;
  const [grid, setGrid] = useState(false);
  const [sidePlots, setSidePlots] = useState<SidePlot[]>(loadSidePlots);
  const setSidePlot = (i: number, p: SidePlot) =>
    setSidePlots((prev) => {
      const next = prev.map((x, j) => (j === i ? p : x));
      try {
        localStorage.setItem(SIDE_PLOTS_KEY, JSON.stringify(next));
      } catch {
        /* Storage full or unavailable: keep in memory only. */
      }
      return next;
    });
  const fmoSamples = useMemo(
    () => s.study.samples.filter((a) => a.role === 'fmo'),
    [s.study.samples],
  );
  const matchedFmo = useMemo(
    () => matchFmoControl(fmoSamples, data, v),
    [fmoSamples, data, v.x, v.y, v.type],
  );
  const firstFmoCh = useMemo(() => firstFmoChannel(fmoSamples, data), [fmoSamples, data]);
  const fmoParentId =
    s.drilled && gate
      ? gate.id
      : isGateCompatible(data, gate, v)
        ? (gate?.parentId ?? null)
        : (gate?.id ?? null);
  const threshold = useResult(
    async () =>
      matchedFmo && fmo
        ? (
            await run(
              'fmoCheck',
              matchedFmo.ctrl.data,
              matchedFmo.channel,
              s.gates,
              fmoParentId,
              s.exclude ? matchedFmo.ctrl.qc.mask : undefined,
            )
          )?.thresholdRaw
        : undefined,
    [matchedFmo?.ctrl.data, matchedFmo?.channel, fmo, s.gates, fmoParentId, s.exclude],
  );
  const fmoGuide: FmoGuide | undefined =
    fmo && matchedFmo && threshold.value !== undefined
      ? {
          axis: matchedFmo.axis,
          label: matchedFmo.label,
          pos: forwardTransformValue(threshold.value, matchedFmo.axis === 'x' ? v.tx : v.ty),
        }
      : undefined;

  if (popout === 'strategy')
    return (
      <main className="strategyWindow" data-testid="popout-strategy-window">
        <WindowHeader />
        <div className="row strategyFocus">
          <Breadcrumbs />
          <code className="ml-auto" data-testid="gate-count">
            {num(s.count(s.gateId))} events
          </code>
          <button onClick={() => s.openPlot(s.gateId, s.view, s.index, s.drilled)}>
            Open Graph <Icon name="popout" size={14} />
          </button>
        </div>
        <Progression grid />
      </main>
    );
  return (
    <div
      className={popout ? 'graphWindow' : 'workspace'}
      data-testid={popout ? 'popout-graph-window' : undefined}
    >
      {!s.zen && <WorkspaceHeader grid={grid} toggle={() => setGrid(!grid)} />}
      {!s.zen && <Options hasFmo={fmoSamples.length > 0} fmoMatch={!!matchedFmo} firstFmoCh={firstFmoCh} />}
      <div className={'plots ' + (grid && !s.zen ? 'six' : '')}>
        <section className="card primaryPlot">
          <PlotHeader />
          <CytoPlot v={v} gate={gate} lut={lut} fmo={fmoGuide} />
          {s.tool !== 'select' ? (
            <div className="drawHint">
              {s.tool === 'polygon'
                ? 'Click vertices · Backspace undoes · Click start vertex to close'
                : s.tool === 'quadrant'
                  ? 'Click to split into Q1–Q4'
                  : 'Drag to draw'}{' '}
              · Child of{' '}
              {(() => {
                const parentId =
                  s.drilled && gate
                    ? gate.id
                    : isGateCompatible(data, gate, v)
                      ? (gate?.parentId ?? null)
                      : (gate?.id ?? null);
                return parentId ? (s.gates.find((g) => g.id === parentId)?.name ?? 'All Events') : 'All Events';
              })()}{' '}
              · Esc cancels
            </div>
          ) : (
            <Metrics />
          )}
        </section>
        {!popout && !s.zen && <SidePlots count={grid ? 6 : 4} slots={sidePlots} setSlot={setSidePlot} />}
      </div>
    </div>
  );
}
