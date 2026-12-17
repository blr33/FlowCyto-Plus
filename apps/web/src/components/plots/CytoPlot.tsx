import { useEffect, useRef, useState } from 'react';
import {
  buildColormapLut,
  defaultTransformForChannel,
  forwardTransformValue,
  generateAxisTicks,
  resolveChannelIndex,
  type ColormapName,
  type FcsDataset,
  type GateNode,
  type TransformSpec,
} from '@flowcyto/cyto-core';
import { run, useResult } from '../../store/compute';
import type { jobs, View } from '../../workers/engine';
import { useStudio, viewFor } from '../../store/workspaceStore';
import { GateOverlay } from './GateOverlay';
import { quadrantLabels } from '../../store/gates';

type Raster = ReturnType<typeof jobs.plot>;
export function paint(canvas: HTMLCanvasElement, r: Raster, lutName: ColormapName, v: View, light: boolean) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const size = r.lines || r.contours ? 768 : Math.sqrt(r.counts.length);
  canvas.width = canvas.height = size;
  const lut = buildColormapLut(lutName);
  if (r.lines) {
    r.lines.forEach(({ kde, maxKde }, i) => {
      const color = (light ? ['#344980', '#a45314', '#287057'] : ['#acbbeb', '#eeb76d', '#79c5a0'])[i];
      const base = size - i * size * 0.29;
      ctx.beginPath();
      ctx.moveTo(0, base);
      kde.forEach((z, j) =>
        ctx.lineTo(
          (j * size) / (kde.length - 1),
          base - (z / Math.max(0.001, maxKde)) * size * (r.lines.length === 1 ? 0.96 : 0.39),
        ),
      );
      ctx.lineTo(size, base);
      ctx.fillStyle = color + '4a';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = color;
      ctx.stroke();
    });
    return;
  }
  const { counts, density, contours } = r;
  if (!contours) {
    const img = ctx.createImageData(size, size);
    let max = 0;
    if (density) for (const z of density) max = Math.max(max, z);
    for (let i = 0; i < counts.length; i++) {
      const z = density?.[i] ?? counts[i];
      if (!z || (!counts[i] && z < 0.042)) continue;
      const off = (i ^ (size * (size - 1))) * 4;
      if (!density)
        img.data.set(
          r.overlay?.[i] ? [241, 153, 47, 255] : light ? [50, 65, 109, 180] : [204, 207, 231, 180],
          off,
        );
      else {
        const t = Math.log1p(z * 10) / Math.log1p(max * 10);
        const j = Math.round(255 * (0.075 + 0.925 * t)) * 3;
        img.data[off] = lut[j];
        img.data[off + 1] = lut[j + 1];
        img.data[off + 2] = lut[j + 2];
        img.data[off + 3] = counts[i] ? 255 : Math.min(230, z * 1700);
      }
    }
    ctx.putImageData(img, 0, 0);
  } else {
    contours.forEach(({ segments, quantile }, i) => {
      const j = Math.floor(quantile * 255) * 3;
      ctx.strokeStyle =
        v.type === 'zebra'
          ? i % 2
            ? '#888890'
            : light
              ? '#18181b'
              : '#fff'
          : 'rgb(' + lut.slice(j, j + 3).join(',') + ')';
      ctx.lineWidth = v.type === 'zebra' ? 5 : 2.4;
      ctx.beginPath();
      for (const [a, b, x, y] of segments) {
        ctx.moveTo(size * a, size * (1 - b));
        ctx.lineTo(size * x, size * (1 - y));
      }
      ctx.stroke();
    });
  }
}
function Ticks({ spec, y = false, small }: { spec: TransformSpec; y?: boolean; small: boolean }) {
  let last = -1;
  return generateAxisTicks(spec).map(({ position, label, major }, i) => {
    if (!major || position - last < (small ? 0.16 : 0.087)) return null;
    last = position;
    const p = position * 100 + '%',
      q = (1 - position) * 100 + '%';
    return (
      <g key={i} className={y ? 'yTick' : 'xTick'}>
        <line x1={y ? 0 : p} x2={y ? '100%' : p} y1={y ? q : 0} y2={y ? q : '100%'} />
        <text x={y ? -7 : p} y={y ? q : '100%'} dy={y ? 3 : 15} textAnchor={y ? 'end' : 'middle'}>
          {label}
        </text>
      </g>
    );
  });
}
export function isGateCompatible(
  data: FcsDataset,
  gate: GateNode | undefined,
  v: View,
): gate is Exclude<GateNode, { type: 'boolean' }> {
  if (!gate || gate.type === 'boolean') return false;
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const x = data.channels[resolveChannelIndex(data, v.x)];
  const y = data.channels[resolveChannelIndex(data, v.y)];
  return (
    resolveChannelIndex(data, gate.xChannel) === x?.index - 1 &&
    (gate.type === 'range' || (!hist && resolveChannelIndex(data, gate.yChannel) === y?.index - 1))
  );
}
export function CytoPlot({
  v,
  gate,
  lut,
  small = false,
  fmo,
}: {
  v: View;
  gate?: GateNode;
  lut: ColormapName;
  small?: boolean;
  fmo?: number;
}) {
  const s = useStudio(),
    { data, light } = s;
  const canvas = useRef<HTMLCanvasElement>(null);
  const backgateCanvas = useRef<HTMLCanvasElement>(null);
  const [axisPicker, setAxisPicker] = useState<'x' | 'y' | null>(null);
  const [axisSearch, setAxisSearch] = useState('');
  const selected = s.mask(gate?.id);
  const overlay = v.type === 'dot' || v.type === 'ridge';
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const x = data.channels[resolveChannelIndex(data, v.x)],
    y = data.channels[resolveChannelIndex(data, v.y)];
  const isDrilled = !small && !!s.drilled && !!gate;
  const compatible = !isDrilled && isGateCompatible(data, gate, v);
  // FlowJo-style plot model:
  // - When viewing a gate on its defining axes (not drilled in), plot its parent population
  //   so ALL sibling clusters & sibling gates on (parentId, X, Y) appear together.
  // - When drilled into a leaf gate, viewing other axes, or plotting a 1D histogram of a 2D gate,
  //   plot strictly the selected subset so new child gates nest under it.
  const plottedParentId = isDrilled ? gate.id : compatible ? (gate?.parentId ?? null) : (gate?.id ?? null);
  const mask = overlay || compatible ? s.mask(gate?.parentId) : selected;
  const drawParentId = plottedParentId;
  const original = viewFor(data, gate);

  const visibleGates = s.gates.filter(
    (g): g is Exclude<GateNode, { type: 'boolean' }> =>
      (g.parentId ?? null) === plottedParentId && isGateCompatible(data, g, v),
  );
  const shown = compatible ? (gate as Exclude<GateNode, { type: 'boolean' }>) : undefined;
  const seenQuads = new Set<string>();
  const siblings = visibleGates.filter((g) => {
    if (g.id === shown?.id) return false;
    if (g.type !== 'quadrant') return true;
    if (
      shown?.type === 'quadrant' &&
      shown.parentId === g.parentId &&
      shown.xChannel === g.xChannel &&
      shown.yChannel === g.yChannel &&
      shown.cx === g.cx &&
      shown.cy === g.cy
    ) {
      return false;
    }
    const key = `${g.parentId ?? 'root'}|${g.xChannel}|${g.yChannel}|${g.cx}|${g.cy}`;
    if (seenQuads.has(key)) return false;
    seenQuads.add(key);
    return true;
  });

  const ready = !!s.ev && (!gate || !!selected);
  const { value, error } = useResult(
    async () =>
      ready
        ? run(
            'plot',
            data,
            v,
            mask,
            overlay ? selected : undefined,
            !small && v.type === 'density' ? 512 : 256,
          )
        : undefined,
    [data, ready, small, JSON.stringify(v), mask, overlay ? selected : null],
  );
  useEffect(() => {
    if (canvas.current && value) paint(canvas.current, value, lut, v, light);
  }, [value, lut, light]);

  // Zero-click hover backgating over the active density canvas.
  const hoveredMask =
    !small && !hist && s.hoveredGateId && s.hoveredGateId !== gate?.id && s.hoveredGateId !== 'root'
      ? s.mask(s.hoveredGateId)
      : undefined;
  useEffect(() => {
    const el = backgateCanvas.current;
    if (!el) return;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    const size = 256;
    if (el.width !== size || el.height !== size) {
      el.width = size;
      el.height = size;
    }
    ctx.clearRect(0, 0, size, size);
    if (!hoveredMask || small || hist) return;
    const xIdx = resolveChannelIndex(data, v.x);
    const yIdx = resolveChannelIndex(data, v.y);
    if (xIdx < 0 || yIdx < 0) return;
    const xCol = data.columns[xIdx];
    const yCol = data.columns[yIdx];
    const img = ctx.createImageData(size, size);
    for (let i = 0; i < hoveredMask.length; i++) {
      if (!hoveredMask[i] || (mask && !mask[i])) continue;
      const nx = forwardTransformValue(xCol[i], v.tx);
      const ny = forwardTransformValue(yCol[i], v.ty);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
      const px = Math.min(size - 1, Math.max(0, Math.round(nx * (size - 1))));
      const py = Math.min(size - 1, Math.max(0, Math.round((1 - ny) * (size - 1))));
      for (let dy = -1; dy <= 1; dy++) {
        const yy = py + dy;
        if (yy < 0 || yy >= size) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = px + dx;
          if (xx < 0 || xx >= size) continue;
          const off = (yy * size + xx) * 4;
          img.data[off] = light ? 225 : 251;
          img.data[off + 1] = light ? 29 : 113;
          img.data[off + 2] = light ? 72 : 133;
          img.data[off + 3] = dx === 0 && dy === 0 ? 220 : 95;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }, [hoveredMask, mask, data, v.x, v.y, v.tx, v.ty, small, hist, light]);

  useEffect(() => {
    if (!axisPicker) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof HTMLElement) || !e.target.closest('.axisPicker,.axisBtn')) {
        setAxisPicker(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAxisPicker(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [axisPicker]);

  const autoFitMargins = () => {
    if (small) return;
    const next = { ...v };
    if (value && value.edgeX > value.events * 0.01) {
      if (next.tx.type === 'linear') next.tx = { ...next.tx, max: (next.tx.max ?? x.range ?? 262144) * 1.25 };
      else if (next.tx.type === 'logicle')
        next.tx = { ...next.tx, T: next.tx.T * 1.5, W: Math.min(1.5, next.tx.W + 0.25) };
      else if (next.tx.type === 'arcsinh')
        next.tx = { ...next.tx, max: (next.tx.max ?? x.range ?? 262144) * 1.5 };
    }
    if (value && !hist && value.edgeY > value.events * 0.01) {
      if (next.ty.type === 'linear') next.ty = { ...next.ty, max: (next.ty.max ?? y.range ?? 262144) * 1.25 };
      else if (next.ty.type === 'logicle')
        next.ty = { ...next.ty, T: next.ty.T * 1.5, W: Math.min(1.5, next.ty.W + 0.25) };
      else if (next.ty.type === 'arcsinh')
        next.ty = { ...next.ty, max: (next.ty.max ?? y.range ?? 262144) * 1.5 };
    }
    s.setView(next);
    s.notify('Expanded axis upper limits to include edge events');
  };

  const axes = (name: string, stain: string) =>
    small ? stain || name : stain && name !== stain ? stain + ' · ' + name : name;
  const filteredChannels = axisPicker
    ? data.channels.filter((ch) =>
        (ch.stain + ' ' + ch.name).toLowerCase().includes(axisSearch.trim().toLowerCase()),
      )
    : [];

  return (
    <div className={'plot ' + (small ? 'small' : '')} data-testid={small ? 'mini-plot' : 'primary-plot'}>
      <div className="surface">
        <svg className="ticks absolute inset-0 w-full h-full">
          <Ticks spec={v.tx} small={small} />
          {!hist && <Ticks spec={v.ty} y small={small} />}
        </svg>
        <canvas
          data-events={value?.events}
          ref={canvas}
          aria-label={v.x + ' by ' + v.y}
          className="absolute inset-0 w-full h-full"
        />
        {hoveredMask && <canvas ref={backgateCanvas} aria-hidden className="backgateCanvas absolute inset-0 w-full h-full pointer-events-none" />}
        {!small &&
          value &&
          (value.edgeX > value.events * 0.01 || (!hist && value.edgeY > value.events * 0.01)) && (
            <button
              type="button"
              className="marginPill"
              onClick={autoFitMargins}
              title="Fraction of plotted events on the axis margin — click to expand scale limits"
            >
              Edge{' '}
              {value.edgeX > value.events * 0.01 &&
                'X ' + ((100 * value.edgeX) / value.events).toFixed(1) + '% '}
              {!hist &&
                value.edgeY > value.events * 0.01 &&
                'Y ' + ((100 * value.edgeY) / value.events).toFixed(1) + '%'}
            </button>
          )}
        {error && <span className="warn">{error}</span>}
        {fmo !== undefined && (
          <div className="threshold" style={{ bottom: fmo * 100 + '%' }}>
            CCR7 FMO · P99
          </div>
        )}
        {shown?.type === 'quadrant' &&
          !small &&
          quadrantLabels(s.gates, shown, s.count).map(
            ({ g, label }) =>
              g.type === 'quadrant' && (
                <button
                  type="button"
                  key={g.id}
                  title={'Click to select · Double-click to open ' + g.name}
                  onClick={() => s.select(g.id, s.gates, v)}
                  onDoubleClick={() => s.drillGate(g.id)}
                  className={'quad ' + g.region + (g.id === shown.id ? ' picked' : '')}
                >
                  <span>{g.region}</span> <span>{label}</span>
                </button>
              ),
          )}
        <GateOverlay
          saved={original}
          current={v}
          gate={shown}
          siblings={siblings}
          parentId={drawParentId}
          studio={small ? undefined : s}
        />
        {small ? (
          <b className="xlabel">{axes(x.name, x.stain)}</b>
        ) : (
          <button
            type="button"
            className="flat xlabel axisBtn"
            title="Click to change X channel"
            onClick={() => {
              setAxisSearch('');
              setAxisPicker(axisPicker === 'x' ? null : 'x');
            }}
          >
            {axes(x.name, x.stain)}
          </button>
        )}
        {small || hist ? (
          <b className="ylabel">
            {hist ? (v.type === 'ridge' ? 'All / parent / gate' : 'Relative density') : axes(y.name, y.stain)}
          </b>
        ) : (
          <button
            type="button"
            className="flat ylabel axisBtn"
            title="Click to change Y channel"
            onClick={() => {
              setAxisSearch('');
              setAxisPicker(axisPicker === 'y' ? null : 'y');
            }}
          >
            {axes(y.name, y.stain)}
          </button>
        )}
        {axisPicker && !small && (
          <div className={'axisPicker card ' + axisPicker}>
            <div className="row spread">
              <strong>{axisPicker.toUpperCase()} Channel</strong>
              <button
                type="button"
                className="flat"
                onClick={() => {
                  s.swapAxes();
                  setAxisPicker(null);
                }}
              >
                Swap X↔Y
              </button>
            </div>
            <input
              autoFocus
              type="search"
              placeholder="Filter markers…"
              value={axisSearch}
              onChange={(e) => setAxisSearch(e.target.value)}
            />
            <div className="axisList">
              {filteredChannels.map((ch) => (
                <button
                  type="button"
                  key={ch.index}
                  className={'flat ' + (v[axisPicker] === ch.name ? 'active' : '')}
                  onClick={() => {
                    const spec = defaultTransformForChannel(ch, data.modality);
                    s.setView({
                      ...v,
                      [axisPicker]: ch.name,
                      ['t' + axisPicker]: spec,
                    });
                    setAxisPicker(null);
                  }}
                >
                  <span>{ch.stain && ch.stain !== ch.name ? ch.stain + ' · ' + ch.name : ch.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
