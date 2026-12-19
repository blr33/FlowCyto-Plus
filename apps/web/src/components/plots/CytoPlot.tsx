import { useEffect, useRef, useState } from 'react';
import {
  buildColormapLut,
  defaultTransformForChannel,
  generateAxisTicks,
  resolveChannelIndex,
  type ChannelMeta,
  type ColormapName,
  type FcsDataset,
  type GateNode,
  type TransformSpec,
} from '@flowcyto/cyto-core';
import { run, useResult } from '../../store/compute';
import type { jobs, View } from '../../workers/engine';
import { useStudio, viewFor } from '../../store/workspaceStore';
import { isValidTransform } from '../GateInspector';
import { GateOverlay } from './GateOverlay';
import { quadrantLabels } from '../../store/gates';
import {
  fromScreen,
  normalizeZoom,
  panZoom,
  toScreen,
  zoomAbout,
  zoomFactor,
  type Pt,
  type Zoom,
} from '../../store/zoom';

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
function fmtTick(v: number): string {
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1e4 || a < 0.01) return v.toExponential(0).replace('e+', 'e');
  return String(Number(v.toPrecision(2)));
}
function Ticks({
  spec,
  y = false,
  small,
  range,
}: {
  spec: TransformSpec;
  y?: boolean;
  small: boolean;
  /** Visible window in normalized display space when zoomed. */
  range?: [number, number];
}) {
  let rawTicks: ReturnType<typeof generateAxisTicks>;
  try {
    if (range && spec.type === 'linear') {
      // A zoomed linear axis is itself a linear axis: regenerate clean ticks for the window.
      const lo = spec.min ?? 0,
        span = (spec.max ?? 262144) - lo;
      rawTicks = generateAxisTicks({ ...spec, min: lo + range[0] * span, max: lo + range[1] * span });
    } else {
      rawTicks = generateAxisTicks(spec);
      if (range && range[1] > range[0]) {
        const span = range[1] - range[0];
        const visible = rawTicks
          .map((t) => ({ ...t, position: (t.position - range[0]) / span }))
          .filter((t) => t.position >= -1e-6 && t.position <= 1 + 1e-6);
        // Deep zoom on a log-like axis can leave fewer than two labelled ticks;
        // promote minor ticks and label them with their value.
        rawTicks =
          visible.filter((t) => t.major).length >= 2
            ? visible
            : visible.map((t) => (t.major ? t : { ...t, major: true, label: fmtTick(t.value) }));
      }
    }
  } catch {
    return null;
  }
  const minGap = small ? 0.16 : 0.087;
  const majors = rawTicks.filter((t) => t.major);
  const zeroTick = majors.find((t) => t.value === 0);
  const kept: typeof majors = [];
  if (zeroTick) kept.push(zeroTick);
  for (const t of majors) {
    if (t === zeroTick) continue;
    if (kept.every((k) => Math.abs(t.position - k.position) >= minGap)) kept.push(t);
  }
  kept.sort((a, b) => a.position - b.position);
  return (
    <>
      {kept.map(({ position, label }, i) => {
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
      })}
    </>
  );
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
export type FmoGuide = {
  pos: number;
  axis: 'x' | 'y';
  label: string;
};
export function CytoPlot({
  v,
  gate,
  lut,
  small = false,
  fmo,
  subset = false,
}: {
  v: View;
  gate?: GateNode;
  lut: ColormapName;
  small?: boolean;
  fmo?: FmoGuide;
  /** Always plot the events inside `gate` (its subset), never its parent population. */
  subset?: boolean;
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
  const isDrilled = !!gate && (subset || (!small && !!s.drilled));
  const compatible = !isDrilled && isGateCompatible(data, gate, v);
  // FlowJo-style plot model:
  // - When viewing a gate on its defining axes (not drilled in), plot its parent population
  //   so ALL sibling clusters & sibling gates on (parentId, X, Y) appear together.
  // - When drilled into a leaf gate, viewing other axes, or plotting a 1D histogram of a 2D gate,
  //   plot strictly the selected subset so new child gates nest under it.
  const plottedParentId = isDrilled ? gate.id : compatible ? (gate?.parentId ?? null) : (gate?.id ?? null);
  const mask = isDrilled || !compatible ? selected : s.mask(gate?.parentId);
  const overlaySelected = overlay && !isDrilled && compatible ? selected : undefined;
  const drawParentId = plottedParentId;
  const original = viewFor(data, gate);

  // Zoom is local to this plot and never changes gates. It resets when the axes,
  // scales, plot dimensionality, or plotted population change.
  const surface = useRef<HTMLDivElement>(null);
  const [zoomState, setZoomState] = useState<Zoom | undefined>();
  const [boxZoom, setBoxZoom] = useState(false);
  const [box, setBox] = useState<{ a: Pt; b: Pt } | null>(null);
  const zoomKey = JSON.stringify([v.x, v.y, v.tx, v.ty, hist, plottedParentId]);
  useEffect(() => {
    setZoomState(undefined);
    setBoxZoom(false);
    setBox(null);
  }, [zoomKey]);
  useEffect(() => {
    if (s.tool !== 'select') setBoxZoom(false);
  }, [s.tool]);
  const zoom = small ? undefined : zoomState;
  const setZoom = (next: Zoom | undefined) =>
    setZoomState(normalizeZoom(next && hist ? { x: next.x, y: [0, 1] } : next));
  const zv: View = zoom ? { ...v, zoom } : v;
  const zoomBy = (factor: number, center?: Pt) => {
    const c = center ?? (zoom ? fromScreen(zoom, [0.5, 0.5]) : ([0.5, 0.5] as Pt));
    setZoom(zoomAbout(zoom, c, factor, hist ? 1 : factor));
  };
  const zoomRef = useRef({ zoom, hist, setZoom });
  zoomRef.current = { zoom, hist, setZoom };
  // Ctrl/Cmd + wheel (and trackpad pinch) zooms about the cursor; plain wheel pans once zoomed.
  // Native listener because React wheel handlers are passive and cannot preventDefault.
  useEffect(() => {
    const el = surface.current;
    if (!el || small) return;
    const onWheel = (e: WheelEvent) => {
      const { zoom: z, hist: h, setZoom: set } = zoomRef.current;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const p: Pt = [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height];
        const f = Math.exp(Math.max(-1, Math.min(1, e.deltaY * unit * 0.01)));
        set(zoomAbout(z, fromScreen(z, p), f, h ? 1 : f));
      } else if (z) {
        e.preventDefault();
        const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
        set(panZoom(z, (dx * unit) / r.width, h ? 0 : (-dy * unit) / r.height));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [small]);
  useEffect(() => {
    if (!boxZoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setBoxZoom(false);
        setBox(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [boxZoom]);
  const boxPoint = (e: React.PointerEvent<HTMLDivElement>): Pt => {
    const r = e.currentTarget.getBoundingClientRect();
    const clip = (n: number) => Math.max(0, Math.min(1, n));
    return [clip((e.clientX - r.left) / r.width), clip(1 - (e.clientY - r.top) / r.height)];
  };
  const finishBox = () => {
    if (box) {
      const [a, b] = [fromScreen(zoom, box.a), fromScreen(zoom, box.b)];
      const wide = Math.abs(box.a[0] - box.b[0]) > 0.01;
      const tall = hist || Math.abs(box.a[1] - box.b[1]) > 0.01;
      if (wide && tall) {
        setZoom({
          x: [Math.min(a[0], b[0]), Math.max(a[0], b[0])],
          y: hist ? [0, 1] : [Math.min(a[1], b[1]), Math.max(a[1], b[1])],
        });
        setBoxZoom(false);
      }
    }
    setBox(null);
  };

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
            zv,
            mask,
            overlaySelected,
            !small && (v.type === 'density' || v.type === 'dot') ? 512 : 256,
          )
        : undefined,
    [data, ready, small, JSON.stringify(zv), mask, overlaySelected ?? null],
  );
  useEffect(() => {
    if (canvas.current && value) paint(canvas.current, value, lut, zv, light);
  }, [value, lut, light]);

  // Zero-click hover backgating over the active density canvas (computed in worker using cached columns).
  const hoveredMask =
    !small && !hist && s.hoveredGateId && s.hoveredGateId !== gate?.id && s.hoveredGateId !== 'root'
      ? s.mask(s.hoveredGateId)
      : undefined;
  const backgateRes = useResult(
    async () => (hoveredMask ? run('backgate', data, zv, hoveredMask, mask, 256) : undefined),
    [hoveredMask ?? null, mask ?? null, data, v.x, v.y, JSON.stringify(v.tx), JSON.stringify(v.ty), JSON.stringify(zoom ?? null)],
  );
  useEffect(() => {
    const el = backgateCanvas.current;
    if (!el) return;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    const size = backgateRes.value?.bins ?? 256;
    if (el.width !== size || el.height !== size) {
      el.width = size;
      el.height = size;
    }
    ctx.clearRect(0, 0, size, size);
    const grid = backgateRes.value?.grid;
    if (!grid || !hoveredMask || small || hist) return;
    const img = ctx.createImageData(size, size);
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        if (!grid[py * size + px]) continue;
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
    }
    ctx.putImageData(img, 0, 0);
  }, [backgateRes.value, hoveredMask, small, hist, light]);

  useEffect(() => {
    if (s.dialog && axisPicker) setAxisPicker(null);
  }, [s.dialog, axisPicker]);

  useEffect(() => {
    if (!axisPicker) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof HTMLElement) || !e.target.closest('.axisPicker,.axisBtn')) {
        setAxisPicker(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAxisPicker(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [axisPicker]);

  const autoFitMargins = () => {
    if (small || !value || !value.events) return;
    const next = { ...v };
    let switchedToLogicle = false;
    const expandAxis = (
      spec: TransformSpec,
      ch: ChannelMeta,
      lowCount: number,
      highCount: number,
    ): TransformSpec => {
      const lowFrac = lowCount / value.events;
      const highFrac = highCount / value.events;
      const range = Number.isFinite(ch.range) && ch.range > 0 ? ch.range : 262144;
      if (lowFrac <= 0.01 && highFrac <= 0.01) return spec;
      if (spec.type === 'linear') {
        let min = spec.min ?? 0;
        let max = spec.max ?? range;
        if (highFrac > 0.01) max = Math.max(max * 1.25, range * 1.25);
        if (lowFrac > 0.01) min = min >= 0 ? -Math.max(1000, (max - min) * 0.1) : min * 2;
        return { ...spec, min, max };
      }
      if (spec.type === 'arcsinh') {
        let min = spec.min ?? -5;
        let max = spec.max ?? range;
        if (highFrac > 0.01) max = Math.max(max * 1.5, range * 1.5);
        if (lowFrac > 0.01) min = Math.min(min * 2, min - Math.max(50, range * 0.05));
        return { ...spec, min, max };
      }
      if (spec.type === 'logicle') {
        let T = spec.T;
        let W = spec.W;
        let A = spec.A;
        if (highFrac > 0.01) T = Math.min(1e12, T * 1.5);
        if (lowFrac > 0.01) {
          const maxW = Math.max(0.05, Math.floor((Math.min(spec.M / 2, (spec.M - A) / 2) - 0.05) * 100) / 100);
          if (W + 0.05 <= maxW) {
            W = Math.min(maxW, Number((W + 0.25).toFixed(2)));
          } else {
            const maxA = Math.max(A, Number((spec.M - 2 * W - 0.05).toFixed(2)));
            A = Math.min(maxA, Number((A + 0.25).toFixed(2)));
          }
        }
        return { ...spec, T, W, A };
      }
      if (spec.type === 'log10') {
        const minDecade = spec.minDecade ?? 0;
        const maxDecade = spec.maxDecade ?? Math.max(1, Math.log10(range));
        if (lowFrac > 0.01 && minDecade <= 0) {
          switchedToLogicle = true;
          return {
            type: 'logicle',
            W: 0.5,
            T: Math.min(1e12, Math.max(range, Math.pow(10, highFrac > 0.01 ? maxDecade + 0.5 : maxDecade))),
            M: 4.5,
            A: 0,
          };
        }
        return {
          ...spec,
          minDecade: lowFrac > 0.01 ? Math.max(0, minDecade - 0.5) : minDecade,
          maxDecade: highFrac > 0.01 ? Math.min(12, maxDecade + 0.5) : maxDecade,
        };
      }
      return spec;
    };
    const candX = expandAxis(next.tx, x, value.edgeLowX, value.edgeHighX);
    if (isValidTransform(candX)) next.tx = candX;
    if (!hist) {
      const candY = expandAxis(next.ty, y, value.edgeLowY, value.edgeHighY);
      if (isValidTransform(candY)) next.ty = candY;
    }
    s.setView(next);
    s.notify(
      switchedToLogicle
        ? 'Switched Log10 axis with negative/zero events to Logicle scale'
        : 'Expanded axis scale limits to include edge events',
    );
  };

  const axes = (name: string, stain: string) => {
    const cleanStain = stain.trim();
    return small ? cleanStain || name : cleanStain && name !== cleanStain ? cleanStain + ' · ' + name : name;
  };
  const filteredChannels = axisPicker
    ? data.channels.filter((ch) =>
        (ch.stain + ' ' + ch.name).toLowerCase().includes(axisSearch.trim().toLowerCase()),
      )
    : [];

  return (
    <div className={'plot ' + (small ? 'small' : '')} data-testid={small ? 'mini-plot' : 'primary-plot'}>
      <div className="surface" ref={surface}>
        <svg className="ticks absolute inset-0 w-full h-full">
          <Ticks spec={v.tx} small={small} range={zoom?.x} />
          {!hist && <Ticks spec={v.ty} y small={small} range={zoom?.y} />}
        </svg>
        <canvas
          data-events={value?.events}
          ref={canvas}
          aria-label={v.x + ' by ' + v.y}
          className="absolute inset-0 w-full h-full"
        />
        {hoveredMask && <canvas ref={backgateCanvas} aria-hidden className="backgateCanvas absolute inset-0 w-full h-full pointer-events-none" />}
        {!small &&
          !zoom &&
          value &&
          value.events > 0 &&
          (value.edgeX > value.events * 0.01 || (!hist && value.edgeY > value.events * 0.01)) && (
            <button
              type="button"
              className="marginPill"
              style={{ pointerEvents: s.tool === 'select' ? 'auto' : 'none' }}
              onClick={autoFitMargins}
              title="Fraction of plotted events on the axis margin — click to adjust scale limits"
            >
              Edge{' '}
              {value.edgeX > value.events * 0.01 &&
                'X ' + ((100 * value.edgeX) / value.events).toFixed(1) + '% '}
              {!hist &&
                value.edgeY > value.events * 0.01 &&
                'Y ' + ((100 * value.edgeY) / value.events).toFixed(1) + '%'}
            </button>
          )}
        {!small && value?.events === 0 && !error && (
          <span className="emptyPlotNotice" aria-live="polite">
            0 events in this population
          </span>
        )}
        {error && <span className="warn">{error}</span>}
        {fmo !== undefined &&
          Number.isFinite(fmo.pos) &&
          !(fmo.axis === 'y' && hist) && (() => {
            const offScale = fmo.pos < 0 || fmo.pos > 1;
            const pos = zoom ? toScreen(zoom, [fmo.pos, fmo.pos])[fmo.axis === 'x' ? 0 : 1] : fmo.pos;
            if (zoom && !offScale && (pos < 0 || pos > 1)) return null;
            const clamped = Math.max(0, Math.min(1, pos)) * 100;
            return fmo.axis === 'x' ? (
              <div className="threshold vertical" style={{ left: clamped + '%' }}>
                <span>{fmo.label} · P99{offScale ? ' (off-scale)' : ''}</span>
              </div>
            ) : (
              <div className="threshold" style={{ bottom: clamped + '%' }}>
                {fmo.label} · P99{offScale ? ' (off-scale)' : ''}
              </div>
            );
          })()}
        {shown?.type === 'quadrant' &&
          !small &&
          quadrantLabels(s.gates, shown, s.count).map(
            ({ g, label }) =>
              g.type === 'quadrant' && (
                <button
                  type="button"
                  key={g.id}
                  style={{ pointerEvents: s.tool === 'select' ? 'auto' : 'none' }}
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
          current={zv}
          gate={shown}
          siblings={siblings}
          parentId={drawParentId}
          data={data}
          studio={small ? undefined : s}
        />
        {boxZoom && !small && (
          <div
            className="zoomBoxLayer"
            data-testid="zoom-box-layer"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              const p = boxPoint(e);
              setBox({ a: p, b: p });
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* Synthetic pointer event */
              }
            }}
            onPointerMove={(e) => box && setBox({ a: box.a, b: boxPoint(e) })}
            onPointerUp={finishBox}
            onPointerCancel={() => setBox(null)}
          >
            {box && (
              <div
                className="zoomBox"
                style={{
                  left: Math.min(box.a[0], box.b[0]) * 100 + '%',
                  width: Math.abs(box.a[0] - box.b[0]) * 100 + '%',
                  bottom: hist ? 0 : Math.min(box.a[1], box.b[1]) * 100 + '%',
                  height: hist ? '100%' : Math.abs(box.a[1] - box.b[1]) * 100 + '%',
                }}
              />
            )}
          </div>
        )}
        {!small && (
          <div className="zoomBar" data-testid="zoom-bar" onPointerDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={'flat' + (boxZoom ? ' active' : '')}
              aria-pressed={boxZoom}
              title="Zoom to area: drag a box on the plot (Esc to cancel)"
              onClick={() => {
                if (!boxZoom && s.tool !== 'select') s.setTool('select');
                setBoxZoom(!boxZoom);
                setBox(null);
              }}
            >
              ⬚
            </button>
            <button type="button" className="flat" title="Zoom in (Ctrl/⌘ + scroll)" onClick={() => zoomBy(0.5)}>
              +
            </button>
            <button
              type="button"
              className="flat"
              title="Zoom out"
              disabled={!zoom}
              onClick={() => zoomBy(2)}
            >
              −
            </button>
            {zoom && (
              <button
                type="button"
                className="flat"
                title="Reset zoom to full scale. Scroll to pan while zoomed."
                onClick={() => setZoom(undefined)}
              >
                {zoomFactor(zoom, hist).toFixed(1)}×
                <br />
                Reset
              </button>
            )}
          </div>
        )}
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
