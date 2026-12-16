import { useState, useMemo, useEffect } from 'react';
import {
  defaultTransformForChannel,
  resolveChannelIndex,
  forwardTransformValue,
  type GateNode,
  type TransformSpec,
  type ColormapName,
} from '@flowcyto/cyto-core';
import { popout } from '../store/windowManager';
import { useStudio, viewFor, type Drawing } from '../store/workspaceStore';
import { useResult, run } from '../store/compute';
import { CytoPlot } from './plots/CytoPlot';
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
const scales = { logicle: 'Logicle', arcsinh: 'Arcsinh', linear: 'Linear', log10: 'Log10' };
const tools: Drawing[] = ['select', 'polygon', 'rectangle', 'ellipse', 'quadrant', 'range'];
function Ribbon() {
  const s = useStudio(),
    { qc, highlight, setHighlight } = s;
  const [hover, setHover] = useState<number>();
  const bin = qc.bins[hover ?? highlight ?? -1];
  const max = Math.max(...qc.bins.map((b) => b.flowRate), 0.0001);
  return (
    <section
      className="ribbon card"
      title="PeacoQC-style equal-event bins · acquisition time in instrument units"
    >
      <div className="row spread">
        <div className="row">
          <Icon name="pulse" />
          <strong>Flow-rate QC</strong>
          <span className="smallText">PeacoQC-style</span>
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
    </section>
  );
}

function History() {
  const s = useStudio();
  return (
    <>
      <button title="Undo" aria-label="Undo" disabled={!s.history.past.length} onClick={() => s.travel()}>
        <Icon name="undo" />
      </button>
      <button
        title="Redo"
        aria-label="Redo"
        disabled={!s.history.future.length}
        onClick={() => s.travel(true)}
      >
        <Icon name="redo" />
      </button>
    </>
  );
}

function AutoGate() {
  const s = useStudio();
  return (
    <button className="primary" data-testid="ai-propose-gates" onClick={s.propose}>
      <Icon name="ai" /> Auto-Gate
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
        data-testid="theme-toggle"
        title={s.light ? 'Dark Mode' : 'Light Mode'}
        onClick={() => s.setLight(!s.light)}
      >
        <Icon name={s.light ? 'moon' : 'sun'} />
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
          <button onDoubleClick={() => s.openPlot(g.id)} onClick={() => s.select(g.id)}>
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
      <div className="row">
        <History />
        <button title="Toggle progression grid" data-testid="grid-toggle" onClick={toggle}>
          <Icon name={grid ? 'grid' : 'focus'} />
          {grid ? '2 × 3' : '2 × 2'}
        </button>
        <button data-testid="popout-strategy" onClick={s.openStrategy}>
          Pop Out Strategy <Icon name="popout" />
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
  function scale(t: TransformSpec['type']) {
    const make = (name: string): TransformSpec => {
      const range = data.channels[resolveChannelIndex(data, name)].range || 262144;
      if (t === 'logicle') return { type: t, W: 0.5, T: range, M: 4.5, A: 0 };
      if (t === 'arcsinh') return { type: t, cofactor: 5, min: -5, max: range };
      if (t === 'linear') return { type: t, min: 0, max: range };
      return { type: t, maxDecade: Math.log10(range) };
    };
    setView({ ...v, tx: make(v.x), ty: make(v.y) });
  }

  return (
    <div className="row options card">
      <Channel axis="X" ds={data} value={v.x} onChange={(a) => axis('x', a)} />
      <Channel axis="Y" ds={data} value={v.y} onChange={(a) => axis('y', a)} />
      <select
        aria-label="Transform"
        data-testid="transform-select"
        value={v.tx.type === v.ty.type ? v.tx.type : ''}
        onChange={(e) => scale(e.target.value as TransformSpec['type'])}
      >
        <option disabled value="">
          Mixed
        </option>
        {Object.entries(scales).map(([k, l]) => (
          <option key={k} value={k}>
            {l}
          </option>
        ))}
      </select>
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
          >
            <div className="row plotHeader">
              <strong className="truncate" title={title} onDoubleClick={strategy ? open : undefined}>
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
                <Icon name="popout" size={15} />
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
  const [mx, my] = useMemo(() => {
    if (!ready) return [NaN, NaN];
    let sumX = 0,
      sumY = 0,
      n = 0;
    for (let i = 0; i < x.length; i++)
      if (!selected || selected[i]) {
        sumX += x[i];
        sumY += y[i];
        n++;
      }
    return [sumX / n, sumY / n];
  }, [x, y, selected, ready]);
  const count = s.count(gate?.id);
  return (
    <div className="metrics">
      <div>
        <h3>Events</h3>
        <code data-testid="gate-count">{num(count)}</code>
      </div>
      <div>
        <h3>% Parent</h3>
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
      <strong
        title="Double-click to open this population"
        className="truncate"
        onDoubleClick={() => s.openPlot(s.gateId, v)}
      >
        {gate?.name ?? 'All Events'}
      </strong>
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
      <div className="row tools">
        {tools.map((t) => (
          <button
            key={t}
            data-testid={'tool-' + t}
            className={s.tool === t ? 'active' : ''}
            title={t === 'range' ? '1D range' : t === 'select' ? 'Select / Drag' : t}
            aria-label={t}
            onClick={() => {
              if (t === 'range') setView({ ...v, type: 'histogram' });
              else if (t !== 'select' && ['ridge', 'histogram'].includes(v.type))
                setView({ ...v, type: 'density' });
              s.setTool(t);
            }}
          >
            <Icon name={t} size={17} />
          </button>
        ))}
        <button data-testid="delete-gate" title="Delete gate" disabled={!gate} onClick={s.remove}>
          <Icon name="trash" />
        </button>
      </div>

      {popout ? (
        <button
          data-testid="popout-child"
          aria-label="Open Child Window"
          title={'Open Child Window · ' + (child?.name ?? gate?.name ?? 'All Events')}
          onClick={() => (child ? s.openPlot(child.id) : s.openPlot(s.gateId, v))}
        >
          Pop Out Child <Icon name="popout" />
        </button>
      ) : (
        <button
          className="flat popButton"
          data-testid="popout-primary"
          title="Pop out graph"
          onClick={() => s.openPlot(s.gateId, v)}
        >
          <Icon name="popout" />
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
          <button onClick={() => s.openPlot(s.gateId, s.view)}>
            Open Graph <Icon name="popout" />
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
      <WorkspaceHeader grid={grid} toggle={() => setGrid(!grid)} />
      <Options ctrl={!!ctrl} />
      <div className={'plots ' + (grid ? 'six' : '')}>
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
                ? 'Click vertices, double-click to close'
                : s.tool === 'quadrant'
                  ? 'Click the Q2 split point'
                  : 'Drag to draw'}{' '}
              · Parent {gate?.name ?? 'All Events'} · Esc cancels
            </div>
          ) : (
            <Metrics />
          )}
        </section>
        {!popout && <Progression grid={grid} />}
      </div>
      {!popout && <Ribbon />}
    </div>
  );
}
