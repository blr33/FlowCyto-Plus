import { useState, useMemo, useEffect, useRef } from 'react';
import {
  defaultTransformForChannel,
  resolveChannelIndex,
  forwardTransformValue,
  type GateNode,
  type ColormapName,
} from '@flowcyto/cyto-core';
import { popout } from '../store/windowManager';
import { useStudio, viewFor, type Drawing } from '../store/workspaceStore';
import { useResult, run } from '../store/compute';
import { AxisScale, GateInspector } from './GateInspector';
import { CytoPlot, isGateCompatible } from './plots/CytoPlot';
import { isGateDragging } from './plots/GateOverlay';
import { Channel, Icon, num, pct } from './UI';
import type { View } from '../workers/engine';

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

function Ribbon() {
  const s = useStudio(),
    { qc, highlight, setHighlight } = s;
  const [hover, setHover] = useState<number>();
  const [collapsed, setCollapsed] = useState(false);
  const bin = qc.bins[hover ?? highlight ?? -1];
  const max = Math.max(...qc.bins.map((b) => b.flowRate), 0.0001);
  return (
    <section
      className={'ribbon card' + (collapsed ? ' collapsed' : '')}
      title="PeacoQC-style equal-event bins · acquisition time in instrument units"
    >
      <div className="row spread">
        <div className="row">
          <button
            type="button"
            className="flat"
            aria-label={collapsed ? 'Expand QC timeline' : 'Collapse QC timeline'}
            onClick={() => setCollapsed(!collapsed)}
          >
            <Icon name={collapsed ? 'right' : 'down'} size={13} />
            <Icon name="pulse" size={14} />
            <strong>Flow-rate QC</strong>
          </button>
          <span className={qc.flaggedBinCount ? 'warn' : 'good'}>
            {qc.flaggedBinCount} / {qc.totalBins} bins flagged
          </span>
          <code className="muted">
            {bin
              ? num(bin.startTime) +
                '–' +
                num(bin.endTime) +
                ' · ' +
                num(bin.flowRate, 2) +
                ' events/unit ' +
                bin.reasons.join(', ')
              : num(qc.goodEvents) + ' retained (' + num(qc.goodEventFraction * 100, 1) + '%)'}
          </code>
        </div>
        <label>
          <input
            data-testid="exclude-qc"
            type="checkbox"
            checked={s.exclude}
            onChange={(e) => s.setExclude(e.target.checked)}
          />{' '}
          Exclude flagged events
        </label>
      </div>
      {!collapsed && (
        <>
          <div className="bars" onMouseLeave={() => setHover(undefined)}>
            {qc.bins.map((b, i) => (
              <button
                key={i}
                title={'Bin ' + (i + 1) + ' · ' + num(b.startTime) + '–' + num(b.endTime)}
                aria-label={'QC bin ' + (i + 1)}
                className={(b.flagged ? 'flagged ' : '') + (highlight === i ? 'pin' : '')}
                onMouseEnter={() => setHover(i)}
                onClick={() => setHighlight(highlight === i ? undefined : i)}
              >
                <i style={{ height: Math.max(5, (b.flowRate / max) * 100) + '%' }} />
              </button>
            ))}
          </div>
          <div className="row spread">
            {[0, 0.25, 0.5, 0.75, 1].map((f) => (
              <code key={f}>
                {num(qc.bins[Math.round((qc.totalBins - 1) * f)]?.[f === 1 ? 'endTime' : 'startTime'])}
              </code>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function History() {
  const s = useStudio();
  return (
    <div className="row" style={{ gap: 2 }}>
      <button
        className="flat iconOnly"
        title="Undo (⌘Z)"
        aria-label="Undo"
        disabled={!s.history.past.length}
        onClick={() => s.travel()}
      >
        <Icon name="undo" size={15} />
      </button>
      <button
        className="flat iconOnly"
        title="Redo (⇧⌘Z)"
        aria-label="Redo"
        disabled={!s.history.future.length}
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
    <button className="primary" data-testid="ai-propose-gates" onClick={s.propose}>
      <Icon name="ai" size={14} /> Auto-Gate
    </button>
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
        <h1 className="truncate">{s.sample.name}</h1>
        <Breadcrumbs />
      </div>
      <div className="row" style={{ gap: 6 }}>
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
        <button className="flat" data-testid="popout-strategy" onClick={s.openStrategy}>
          Strategy <Icon name="popout" size={14} />
        </button>
        <AutoGate />
      </div>
    </div>
  );
}

function Options({ ctrl }: { ctrl: boolean }) {
  const s = useStudio();
  const { data, gates, view: v, setView, lut, setLut, fmo, setFmo } = s;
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
        title="Swap X and Y axes (X)"
        aria-label="Swap axes"
        onClick={s.swapAxes}
      >
        <Icon name="swap" size={14} />
      </button>
      <div className="axisPair">
        <Channel axis="Y" ds={data} value={v.y} onChange={(a) => axis('y', a)} />
        <AxisScale axis="y" />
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
      <label title="CCR7 minus-one control · 99th percentile in CD4+">
        <input
          type="checkbox"
          data-testid="fmo-toggle"
          disabled={!ctrl}
          checked={!!ctrl && fmo && v.y === 'BV605-A'}
          onChange={(e) => {
            setFmo(e.target.checked);
            if (e.target.checked && v.y !== 'BV605-A')
              s.select(gates.find((g) => g.type === 'quadrant' && g.yChannel === 'BV605-A')?.id ?? 'root');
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
        const focus = () => s.select(id, gates, view);
        const open = () => s.openPlot(id, view);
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

function Metrics() {
  const s = useStudio();
  const { data, view: v, gate } = s;
  const x = data.columns[resolveChannelIndex(data, v.x)];
  const y = data.columns[resolveChannelIndex(data, v.y)];
  const selected = s.mask(gate?.id);
  const ready = !!s.ev && (!gate || !!selected);
  const cachedMfi = useRef<[number, number]>([NaN, NaN]);
  const [mx, my] = useMemo(() => {
    if (!ready) return [NaN, NaN];
    if (isGateDragging()) return cachedMfi.current;
    let sumX = 0,
      sumY = 0,
      n = 0;
    for (let i = 0; i < x.length; i++)
      if (!selected || selected[i]) {
        sumX += x[i];
        sumY += y[i];
        n++;
      }
    const next: [number, number] = [sumX / n, sumY / n];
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
      <div title={'Mean intensity · ' + v.y}>
        <h3>Y MFI</h3>
        <code>{num(my, 1)}</code>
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
      {s.drilled && gate ? (
        <button
          type="button"
          className="flat drillBadge"
          title="Currently viewing this subset · click to step back to parent"
          onClick={() => s.select(gate.id, gates, v, false)}
        >
          Subset · ← Parent
        </button>
      ) : (
        gate && (
          <button
            type="button"
            className="flat drillAction"
            title="Inspect events inside this gate (or double-click gate on plot)"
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
      <GateInspector key={s.gateId} />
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
  const ctrl = s.study.fixture === 'pbmc' ? s.study.samples.find((a) => a.role === 'fmo') : undefined;
  const threshold = useResult(
    async () =>
      ctrl && fmo ? (await run('propose', data, ctrl.data)).check?.suggestedThresholdRaw : undefined,
    [data, ctrl, fmo],
  );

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
      {!s.zen && <Options ctrl={!!ctrl} />}
      <div className={'plots ' + (grid && !s.zen ? 'six' : '')}>
        <section className="card primaryPlot">
          <PlotHeader />
          <CytoPlot
            v={v}
            gate={gate}
            lut={lut}
            fmo={
              fmo && v.y === 'BV605-A' && threshold.value !== undefined
                ? forwardTransformValue(threshold.value, v.ty)
                : undefined
            }
          />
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
        {!popout && !s.zen && <Progression grid={grid} />}
      </div>
      {!popout && !s.zen && <Ribbon />}
    </div>
  );
}
