import { useEffect, useRef } from 'react';
import {
  buildColormapLut,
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
  const drawing = !small && s.tool !== 'select';
  const selected = s.mask(gate?.id);
  const overlay = v.type === 'dot' || v.type === 'ridge';
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const x = data.channels[resolveChannelIndex(data, v.x)],
    y = data.channels[resolveChannelIndex(data, v.y)];
  const compatible = isGateCompatible(data, gate, v);
  // When viewing a gate on its defining axes, plot its parent population so all sibling
  // clusters (e.g. all 4 quadrants, doublets vs singlets) remain visible around the boundary.
  // When viewing a 1D histogram of a 2D gate or exploring other axes, plot the selected child.
  // A tool change never alters which population is plotted.
  const mask = overlay || compatible ? s.mask(gate?.parentId) : selected;
  const drawParentId = compatible ? (gate?.parentId ?? null) : (gate?.id ?? null);
  const original = viewFor(data, gate);
  const shown = compatible && !drawing ? gate : undefined;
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
  const axes = (name: string, stain: string) =>
    small ? stain || name : stain && name !== stain ? stain + '  ·  ' + name : name;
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
        {!small &&
          value &&
          (value.edgeX > value.events * 0.01 || (!hist && value.edgeY > value.events * 0.01)) && (
            <code className="marginPill" title="Fraction of plotted events at or beyond the axis limits">
              Edge{' '}
              {value.edgeX > value.events * 0.01 &&
                'X ' + ((100 * value.edgeX) / value.events).toFixed(1) + '% '}
              {!hist &&
                value.edgeY > value.events * 0.01 &&
                'Y ' + ((100 * value.edgeY) / value.events).toFixed(1) + '%'}
            </code>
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
                  key={g.id}
                  title={'Double-click to open ' + g.name}
                  onDoubleClick={() => s.openPlot(g.id, v)}
                  className={'quad ' + g.region + (g.id === shown.id ? ' picked' : '')}
                >
                  {g.region}　{label}
                </button>
              ),
          )}
        <GateOverlay
          saved={original}
          current={v}
          gate={shown}
          parentId={drawParentId}
          studio={small ? undefined : s}
        />
        <b className="xlabel">{axes(x.name, x.stain)}</b>
        <b className="ylabel">
          {hist ? (v.type === 'ridge' ? 'All / parent / gate' : 'Relative density') : axes(y.name, y.stain)}
        </b>
      </div>
    </div>
  );
}
