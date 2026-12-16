import { useRef, useState, useEffect, type PointerEvent } from 'react';
import {
  forwardTransformValue,
  inverseTransformValue,
  type TransformSpec,
  type GateNode,
} from '@flowcyto/cyto-core';
import type { View } from '../../store/model';
import type { Studio } from '../../store/workspaceStore';

type Pt = [number, number];
type Shape = Exclude<GateNode, { type: 'boolean' }>;
const point = ([x, y]: Pt) => [x * 1000, (1 - y) * 1000].join(',');
function handles(g: Shape): Pt[] {
  switch (g.type) {
    case 'polygon':
      return g.vertices;
    case 'quadrant':
      return [[g.cx, g.cy]];
    case 'range':
      return [
        [g.min, 0.5],
        [g.max, 0.5],
      ];
    case 'ellipse':
      return [
        [g.cx + g.rx * Math.cos(g.angleRad), g.cy + g.rx * Math.sin(g.angleRad)],
        [g.cx - g.ry * Math.sin(g.angleRad), g.cy + g.ry * Math.cos(g.angleRad)],
        [g.cx, g.cy],
      ];
    case 'rectangle':
      return [
        [g.xMin, g.yMin],
        [g.xMax, g.yMin],
        [g.xMax, g.yMax],
        [g.xMin, g.yMax],
      ];
  }
}
export function move(g: Shape, i: number, [x, y]: Pt): Shape {
  switch (g.type) {
    case 'polygon':
      return { ...g, vertices: g.vertices.map((p, j) => (j === i ? [x, y] : p)) };
    case 'range':
      return i ? { ...g, max: Math.max(x, g.min) } : { ...g, min: Math.min(g.max, x) };
    case 'quadrant':
      return { ...g, cx: x, cy: y };
    case 'ellipse':
      return i === 2
        ? { ...g, cx: x, cy: y }
        : { ...g, [i ? 'ry' : 'rx']: Math.max(0.001, Math.hypot(x - g.cx, y - g.cy)) };
    case 'rectangle': {
      const [u, v] = handles(g)[(i + 2) % 4];
      return { ...g, xMin: Math.min(u, x), xMax: Math.max(u, x), yMin: Math.min(v, y), yMax: Math.max(v, y) };
    }
  }
}
function geometry(g: Shape) {
  switch (g.type) {
    case 'polygon':
    case 'rectangle':
      return <polygon points={handles(g).map(point).join(' ')} />;
    case 'ellipse':
      return (
        <ellipse
          cx={g.cx * 1000}
          cy={(1 - g.cy) * 1000}
          rx={g.rx * 1000}
          ry={g.ry * 1000}
          transform={
            'rotate(' + (-180 * g.angleRad) / Math.PI + ' ' + g.cx * 1000 + ' ' + (1 - g.cy) * 1000 + ')'
          }
        />
      );
    case 'quadrant':
      return <path fill="none" d={'M0 ' + (1 - g.cy) * 1000 + 'H1000M' + g.cx * 1000 + ' 0V1000'} />;
    case 'range':
      return <rect x={g.min * 1000} width={(g.max - g.min) * 1000} height={1000} />;
  }
}
// Gate membership always uses the saved coordinates. When viewing a different
// scale, project the outline and map pointer motion back to those coordinates.
function projection(g: Shape | undefined, saved: View, current: View) {
  const raw = g?.coordinateSpace === 'raw';
  const changed = raw || JSON.stringify([saved.tx, saved.ty]) !== JSON.stringify([current.tx, current.ty]);
  function project(v: number, source: TransformSpec, target: TransformSpec, reverse: boolean) {
    if (!changed) return v;
    if (reverse) {
      const x = inverseTransformValue(v, target);
      return raw ? x : forwardTransformValue(x, source);
    }
    return forwardTransformValue(raw ? v : inverseTransformValue(v, source), target);
  }
  function map([x, y]: Pt, reverse = false): Pt {
    return [
      project(x, saved.tx, current.tx, reverse),
      g?.type === 'range' ? 0.5 : project(y, saved.ty, current.ty, reverse),
    ];
  }
  function outline(g: Shape) {
    if (!changed) return geometry(g);
    if (g.type === 'quadrant') {
      const [cx, cy] = map([g.cx, g.cy]);
      return geometry({ ...g, cx, cy });
    }
    if (g.type === 'range') return geometry({ ...g, min: map([g.min, 0])[0], max: map([g.max, 0])[0] });
    const path: Pt[] = [];
    if (g.type === 'ellipse') {
      const u = Math.cos(g.angleRad),
        v = Math.sin(g.angleRad);
      for (let j = 0; j < 144; j++) {
        const a = (j * Math.PI) / 72,
          x = g.rx * Math.cos(a),
          y = g.ry * Math.sin(a);
        path.push(map([g.cx + u * x - v * y, g.cy + v * x + u * y]));
      }
    } else {
      const vertices = handles(g);
      vertices.forEach(([x, y], i) => {
        const [u, v] = vertices[(i + 1) % vertices.length];
        const steps = g.type === 'rectangle' ? 1 : 32;
        for (let j = 0; j < steps; j++)
          path.push(map([x + ((u - x) * j) / steps, y + ((v - y) * j) / steps]));
      });
    }
    return <polygon points={path.map(point).join(' ')} />;
  }
  return { map, outline, changed };
}
export function GateOverlay({
  gate,
  studio: s,
  saved,
  current,
}: {
  gate?: Shape;
  studio?: Studio;
  saved: View;
  current: View;
}) {
  const { map, outline, changed } = projection(gate, saved, current);
  const tool = s?.tool ?? 'select';
  const [points, setPoints] = useState<Pt[]>([]),
    [preview, setPreview] = useState<Shape>();
  const drag = useRef<{ from: Pt; index: number; before: GateNode[]; gate?: Shape }>(null);
  useEffect(() => {
    setPoints([]);
    setPreview(undefined);
    drag.current = null;
  }, [tool, s?.gateId]);
  function position(e: PointerEvent): Pt {
    const r = e.currentTarget.getBoundingClientRect(),
      clip = (v: number) => Math.max(0, Math.min(1, v));
    return [clip((e.clientX - r.left) / r.width), clip(1 - (e.clientY - r.top) / r.height)];
  }
  function shape(a: Pt, b: Pt): Shape {
    const { x, y, tx, ty } = s!.view;
    const base = {
      id: 'gate_' + Date.now(),
      name: tool[0].toUpperCase() + tool.slice(1) + ' ' + (s!.gates.length + 1),
      parentId: s!.gate?.id ?? null,
      xChannel: x,
      yChannel: y,
      xTransform: tx,
      yTransform: ty,
      coordinateSpace: 'display' as const,
    };
    const [u, v] = a,
      [w, z] = b;
    switch (tool) {
      case 'ellipse':
        return {
          ...base,
          type: 'ellipse',
          cx: (u + w) / 2,
          cy: (z + v) / 2,
          rx: Math.abs(u - w) / 2,
          ry: Math.abs(z - v) / 2,
          angleRad: 0,
        };
      case 'range':
        return { ...base, type: 'range', min: Math.min(u, w), max: Math.max(u, w) };
      case 'polygon':
        return { ...base, type: 'polygon', vertices: points };
      case 'quadrant':
        return {
          ...base,
          type: 'quadrant',
          cx: w,
          cy: z,
          region: 'Q2',
          name: 'Quadrant Q2 · ' + (s!.gates.length + 1),
        };
      default:
        return {
          ...base,
          type: 'rectangle',
          xMin: Math.min(u, w),
          xMax: Math.max(u, w),
          yMin: Math.min(v, z),
          yMax: Math.max(v, z),
        };
    }
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (!s || e.button !== 0) return;
    const from = position(e);
    if (tool === 'polygon') {
      if (!points.length || Math.hypot(points.at(-1)![0] - from[0], points.at(-1)![1] - from[1]) > 0.005)
        setPoints([...points, from]);
      return;
    }
    const index = Number((e.target as HTMLElement).dataset.index ?? -1);
    if (tool === 'select' && index < 0) return;
    drag.current = { from, index, before: s.gates, gate };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function update(e: PointerEvent<HTMLDivElement>, end = false) {
    const d = drag.current;
    if (!s || !d) return;
    const p = position(e);
    if (d.index >= 0 && d.gate) s.edit(move(d.gate, d.index, map(p, true)), end, d.before);
    else {
      const g = shape(d.from, p);
      if (!end) setPreview(g);
      else if (
        g.type === 'quadrant' ||
        (Math.abs(p[0] - d.from[0]) > 0.002 && (g.type === 'range' || Math.abs(p[1] - d.from[1]) > 0.002))
      )
        s.add(g);
    }
    if (end) {
      drag.current = null;
      setPreview(undefined);
    }
  }
  return (
    <div
      className="gateOverlay"
      style={{
        clipPath: changed ? 'inset(-6px)' : undefined,
        cursor: tool === 'select' ? 'default' : 'crosshair',
      }}
      onPointerDown={down}
      onPointerMove={(e) => update(e)}
      onPointerUp={(e) => update(e, true)}
      onPointerCancel={() => {
        if (drag.current && s && gate) s.edit(drag.current.gate!, true, drag.current.before);
        drag.current = null;
        setPreview(undefined);
      }}
      onDoubleClick={() => {
        if (tool === 'polygon' && points.length >= 3) s?.add(shape(points[0], points[1]));
      }}
    >
      <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" className="absolute inset-0 w-full h-full">
        {gate && outline(gate)}
        {preview && geometry(preview)}
        {points.length > 0 && <polyline points={points.map(point).join(' ')} />}
      </svg>
      {s &&
        gate &&
        tool === 'select' &&
        handles(gate)
          .map((p) => map(p))
          .map(([x, y], i) => (
            <span
              className="handle"
              data-testid="gate-handle"
              key={i}
              data-index={i}
              style={{ left: x * 100 + '%', bottom: y * 100 + '%' }}
            />
          ))}
      {points.map(([x, y], i) => (
        <span className="handle" key={i} style={{ left: x * 100 + '%', bottom: y * 100 + '%' }} />
      ))}
    </div>
  );
}
