import { useRef, useState, useEffect, type MouseEvent, type PointerEvent } from 'react';
import {
  forwardTransformValue,
  inverseTransformValue,
  type TransformSpec,
  type GateNode,
} from '@flowcyto/cyto-core';
import type { View } from '../../store/model';
import { getState } from '../../store/windowManager';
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
        [g.cx - g.rx * Math.cos(g.angleRad), g.cy - g.rx * Math.sin(g.angleRad)],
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
      if (i === 3) return { ...g, angleRad: Math.atan2(g.cy - y, g.cx - x) };
      return i === 2
        ? { ...g, cx: x, cy: y }
        : { ...g, [i ? 'ry' : 'rx']: Math.max(0.001, Math.hypot(x - g.cx, y - g.cy)) };
    case 'rectangle': {
      const [u, v] = handles(g)[(i + 2) % 4];
      return { ...g, xMin: Math.min(u, x), xMax: Math.max(u, x), yMin: Math.min(v, y), yMax: Math.max(v, y) };
    }
  }
}
const clampRange = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export function translateGate(g: Shape, fromSaved: Pt, toSaved: Pt): Shape {
  let dx = toSaved[0] - fromSaved[0];
  let dy = toSaved[1] - fromSaved[1];
  const clamp = g.coordinateSpace !== 'raw';
  switch (g.type) {
    case 'rectangle':
      if (clamp) {
        dx = clampRange(dx, -g.xMin, 1 - g.xMax);
        dy = clampRange(dy, -g.yMin, 1 - g.yMax);
      }
      return { ...g, xMin: g.xMin + dx, xMax: g.xMax + dx, yMin: g.yMin + dy, yMax: g.yMax + dy };
    case 'polygon': {
      if (clamp && g.vertices.length) {
        let minX = Infinity,
          maxX = -Infinity,
          minY = Infinity,
          maxY = -Infinity;
        for (const [vx, vy] of g.vertices) {
          if (vx < minX) minX = vx;
          if (vx > maxX) maxX = vx;
          if (vy < minY) minY = vy;
          if (vy > maxY) maxY = vy;
        }
        dx = clampRange(dx, -minX, 1 - maxX);
        dy = clampRange(dy, -minY, 1 - maxY);
      }
      return { ...g, vertices: g.vertices.map(([vx, vy]) => [vx + dx, vy + dy]) };
    }
    case 'ellipse':
      if (clamp) {
        dx = clampRange(dx, -g.cx, 1 - g.cx);
        dy = clampRange(dy, -g.cy, 1 - g.cy);
      }
      return { ...g, cx: g.cx + dx, cy: g.cy + dy };
    case 'range':
      if (clamp) dx = clampRange(dx, -g.min, 1 - g.max);
      return { ...g, min: g.min + dx, max: g.max + dx };
    case 'quadrant': {
      const cx = clamp ? clampRange(g.cx + dx, 0, 1) : g.cx + dx;
      const cy = clamp ? clampRange(g.cy + dy, 0, 1) : g.cy + dy;
      return { ...g, cx, cy };
    }
  }
}
function distToSegment([px, py]: Pt, [ax, ay]: Pt, [bx, by]: Pt): number {
  const vx = bx - ax,
    vy = by - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? clampRange(((px - ax) * vx + (py - ay) * vy) / len2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}
export function hitGateBody(g: Shape, viewPt: Pt, mapFn: (p: Pt, reverse?: boolean) => Pt): boolean {
  const [px, py] = viewPt;
  switch (g.type) {
    case 'rectangle': {
      const [x0, y0] = mapFn([g.xMin, g.yMin]);
      const [x1, y1] = mapFn([g.xMax, g.yMax]);
      const loX = Math.min(x0, x1),
        hiX = Math.max(x0, x1),
        loY = Math.min(y0, y1),
        hiY = Math.max(y0, y1);
      return px >= loX - 0.014 && px <= hiX + 0.014 && py >= loY - 0.014 && py <= hiY + 0.014;
    }
    case 'polygon': {
      const verts = g.vertices.map((v) => mapFn(v));
      if (verts.length < 3) return false;
      let inside = false;
      for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
        const [xi, yi] = verts[i];
        const [xj, yj] = verts[j];
        if (distToSegment(viewPt, verts[j], verts[i]) <= 0.015) return true;
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    }
    case 'ellipse': {
      const [sx, sy] = mapFn(viewPt, true);
      const dx = sx - g.cx,
        dy = sy - g.cy;
      const c = Math.cos(g.angleRad),
        s = Math.sin(g.angleRad);
      const u = (dx * c + dy * s) / Math.max(1e-6, g.rx);
      const v = (-dx * s + dy * c) / Math.max(1e-6, g.ry);
      return u * u + v * v <= 1.08;
    }
    case 'range': {
      const [x0] = mapFn([g.min, 0.5]);
      const [x1] = mapFn([g.max, 0.5]);
      return px >= Math.min(x0, x1) - 0.014 && px <= Math.max(x0, x1) + 0.014;
    }
    case 'quadrant': {
      const [cx, cy] = mapFn([g.cx, g.cy]);
      return Math.abs(px - cx) <= 0.022 || Math.abs(py - cy) <= 0.022;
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
export function nudge(g: Shape, saved: View, current: View, key: string, step: number) {
  const { map } = projection(g, saved, current);
  const anchor = handles(g)[0],
    [x, y] = map(anchor);
  return translateGate(
    g,
    anchor,
    map(
      [
        x + (key === 'ArrowRight' ? step : key === 'ArrowLeft' ? -step : 0),
        y + (key === 'ArrowUp' ? step : key === 'ArrowDown' ? -step : 0),
      ],
      true,
    ),
  );
}
let activeGateDrags = 0;
export function isGateDragging(): boolean {
  return activeGateDrags > 0;
}
export function GateOverlay({
  gate,
  parentId,
  studio: s,
  saved,
  current,
}: {
  gate?: Shape;
  parentId?: string | null;
  studio?: Studio;
  saved: View;
  current: View;
}) {
  const { map, outline, changed } = projection(gate, saved, current);
  const tool = s?.tool ?? 'select';
  const [points, setPoints] = useState<Pt[]>([]),
    [preview, setPreview] = useState<Shape>(),
    [hoverBody, setHoverBody] = useState(false),
    [draggingBody, setDraggingBody] = useState(false);
  const drag = useRef<{
    from: Pt;
    fromSaved: Pt;
    index: number;
    moveBody: boolean;
    before: GateNode[];
    originStudy: Studio['study'];
    originIndex: number;
    gate?: Shape;
    pointerId: number;
    el: HTMLDivElement;
  }>(null);
  const studioRef = useRef(s);
  studioRef.current = s;
  const lastDragGatesRef = useRef<GateNode[] | null>(null);

  function cancelDrag(revert: boolean) {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    lastDragGatesRef.current = null;
    activeGateDrags = Math.max(0, activeGateDrags - 1);
    setDraggingBody(false);
    setPreview(undefined);
    try {
      if (d.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
    } catch {
      /* Element may already be detached. */
    }
    if (revert && d.gate && studioRef.current) {
      studioRef.current.edit(d.gate, false, d.before);
    }
  }

  useEffect(() => {
    // External gate tree change (e.g. Undo/Redo or remote sync) cancels any in-flight drag without reverting.
    if (drag.current && s?.gates !== lastDragGatesRef.current) cancelDrag(false);
  }, [s?.gates]);

  useEffect(() => {
    setPoints([]);
    setHoverBody(false);
    cancelDrag(true);
  }, [tool, s?.gateId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && drag.current) {
        e.preventDefault();
        cancelDrag(true);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      const d = drag.current;
      if (!d) return;
      const cur = getState();
      const canRevert =
        !!d.gate &&
        lastDragGatesRef.current !== null &&
        cur?.study.fixture === d.originStudy.fixture &&
        cur.study.comp === d.originStudy.comp &&
        cur.study.model === d.originStudy.model &&
        cur.study.workspace === d.originStudy.workspace &&
        cur.study.samples.length === d.originStudy.samples.length &&
        cur.study.samples.every((sample, i) =>
          i === d.originIndex
            ? sample.data === d.originStudy.samples[i]?.data && sample.gates === lastDragGatesRef.current
            : sample.data === d.originStudy.samples[i]?.data && sample.gates === d.originStudy.samples[i]?.gates,
        );
      cancelDrag(canRevert);
    };
  }, []);
  function position(e: MouseEvent): Pt {
    const r = e.currentTarget.getBoundingClientRect(),
      clip = (v: number) => Math.max(0, Math.min(1, v));
    return [clip((e.clientX - r.left) / r.width), clip(1 - (e.clientY - r.top) / r.height)];
  }
  function shape(a: Pt, b: Pt): Shape {
    const { x, y, tx, ty } = s!.view;
    const base = {
      id: 'gate_' + Date.now(),
      name: tool[0].toUpperCase() + tool.slice(1) + ' ' + (s!.gates.length + 1),
      parentId: parentId !== undefined ? parentId : (s!.gate?.id ?? null),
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
    if (!s) return;
    const handle = Number((e.target as HTMLElement).dataset.index ?? -1);
    if (tool === 'select' && gate?.type === 'polygon' && (e.altKey || e.button === 2) && handle >= 0) {
      if (gate.vertices.length > 3)
        s.edit({ ...gate, vertices: gate.vertices.filter((_, i) => i !== handle) }, true, s.gates);
      return;
    }
    if (e.button !== 0) return;
    const from = position(e);
    if (tool === 'polygon') {
      if (!points.length || Math.hypot(points.at(-1)![0] - from[0], points.at(-1)![1] - from[1]) > 0.005)
        setPoints([...points, from]);
      return;
    }
    if (tool === 'select' && gate?.type === 'polygon' && e.shiftKey && handle < 0) {
      const vertices = [...gate.vertices];
      const edge = vertices.findIndex(
        (v, i) => distToSegment(from, map(v), map(vertices[(i + 1) % vertices.length])) < 0.02,
      );
      if (edge >= 0) {
        vertices.splice(edge + 1, 0, map(from, true));
        s.edit({ ...gate, vertices }, true, s.gates);
      }
      return;
    }
    const index = handle;
    const moveBody = tool === 'select' && index < 0 && !!gate && hitGateBody(gate, from, map);
    if (tool === 'select' && index < 0 && !moveBody) return;
    if (moveBody) setDraggingBody(true);
    if (!drag.current) activeGateDrags++;
    lastDragGatesRef.current = null;
    drag.current = {
      from,
      fromSaved: map(from, true),
      index,
      moveBody,
      before: s.gates,
      originStudy: s.study,
      originIndex: s.index,
      gate,
      pointerId: e.pointerId,
      el: e.currentTarget,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function update(e: PointerEvent<HTMLDivElement>, end = false) {
    const d = drag.current;
    if (!s) return;
    const p = position(e);
    if (!d) {
      if (tool === 'select' && gate) {
        const onHandle = Number((e.target as HTMLElement).dataset.index ?? -1) >= 0;
        setHoverBody(!onHandle && hitGateBody(gate, p, map));
      } else if (hoverBody) {
        setHoverBody(false);
      }
      return;
    }
    if (d.gate && p[0] === d.from[0] && p[1] === d.from[1] && d.before === s.gates) {
      if (end) cancelDrag(false);
      return;
    }
    if (d.moveBody && d.gate) {
      lastDragGatesRef.current = s.edit(translateGate(d.gate, d.fromSaved, map(p, true)), end, d.before);
    } else if (d.index >= 0 && d.gate) {
      lastDragGatesRef.current = s.edit(move(d.gate, d.index, map(p, true)), end, d.before);
    } else {
      const g = shape(d.from, p);
      if (!end) setPreview(g);
      else if (
        g.type === 'quadrant' ||
        (Math.abs(p[0] - d.from[0]) > 0.002 && (g.type === 'range' || Math.abs(p[1] - d.from[1]) > 0.002))
      )
        s.add(g);
    }
    if (end) cancelDrag(false);
  }
  return (
    <div
      className={hoverBody || draggingBody ? 'gateOverlay hover-body' : 'gateOverlay'}
      style={{
        ...(gate?.color && { '--gate': gate.color }),
        clipPath: changed ? 'inset(-6px)' : undefined,
        cursor: tool !== 'select' ? 'crosshair' : draggingBody ? 'grabbing' : hoverBody ? 'grab' : 'default',
      }}
      onContextMenu={(e) => {
        if (gate?.type === 'polygon') e.preventDefault();
      }}
      onPointerDown={down}
      onPointerMove={(e) => update(e)}
      onPointerUp={(e) => update(e, true)}
      onPointerLeave={() => {
        if (!drag.current) setHoverBody(false);
      }}
      onPointerCancel={() => {
        cancelDrag(true);
      }}
      onDoubleClick={(e) => {
        if (s && tool === 'select' && gate) {
          const p = position(e);
          if (gate.type === 'quadrant') {
            const [x, y] = map(p, true);
            const region = y >= gate.cy ? (x < gate.cx ? 'Q1' : 'Q2') : x < gate.cx ? 'Q4' : 'Q3';
            const target = s.gates.find(
              (g) =>
                g.type === 'quadrant' &&
                g.parentId === gate.parentId &&
                g.xChannel === gate.xChannel &&
                g.yChannel === gate.yChannel &&
                g.region === region,
            );
            if (target) s.openPlot(target.id, current);
          } else if (hitGateBody(gate, p, map)) s.openPlot(gate.id, current);
        }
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
              className={gate.type === 'ellipse' && i === 3 ? 'handle rotateHandle' : 'handle'}
              title={
                gate.type === 'ellipse' && i === 3
                  ? 'Rotate ellipse'
                  : gate.type === 'polygon'
                    ? 'Alt-click to remove · Shift-click edge to insert'
                    : undefined
              }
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
