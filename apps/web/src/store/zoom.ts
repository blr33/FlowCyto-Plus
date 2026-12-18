// Plot zoom: a visible window inside the normalized display space [0, 1] x [0, 1]
// (post-transform coordinates). Zoom is a pure view concern: gate coordinates and
// gate membership are never affected; only drawing and pointer mapping change.

export type Pt = [number, number];
export type Zoom = { x: [number, number]; y: [number, number] };

/** Smallest visible span (64x magnification). */
export const MIN_ZOOM_SPAN = 1 / 64;
export const FULL_ZOOM: Zoom = { x: [0, 1], y: [0, 1] };

function clampAxis([a, b]: [number, number]): [number, number] {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return [0, 1];
  const lo = Math.min(a, b),
    hi = Math.max(a, b);
  const span = Math.min(1, Math.max(MIN_ZOOM_SPAN, hi - lo));
  let start = (lo + hi) / 2 - span / 2;
  if (start < 0) start = 0;
  if (start + span >= 1) return [1 - span, 1];
  return [start, start + span];
}

/** Clamp a window into [0, 1] with a minimum span; returns undefined when it covers the full plot. */
export function normalizeZoom(z: Zoom | undefined): Zoom | undefined {
  if (!z) return undefined;
  const x = clampAxis(z.x),
    y = clampAxis(z.y);
  const full = (r: [number, number]) => r[0] <= 1e-9 && r[1] >= 1 - 1e-9;
  return full(x) && full(y) ? undefined : { x, y };
}

/** Map a point in normalized display space to the zoomed screen fraction. */
export function toScreen(z: Zoom | undefined, [x, y]: Pt): Pt {
  if (!z) return [x, y];
  return [(x - z.x[0]) / (z.x[1] - z.x[0]), (y - z.y[0]) / (z.y[1] - z.y[0])];
}

/** Map a zoomed screen fraction back to normalized display space. */
export function fromScreen(z: Zoom | undefined, [x, y]: Pt): Pt {
  if (!z) return [x, y];
  return [z.x[0] + x * (z.x[1] - z.x[0]), z.y[0] + y * (z.y[1] - z.y[0])];
}

/**
 * Scale the window about a fixed point given in normalized display space.
 * factor < 1 zooms in, factor > 1 zooms out. Pass fy = 1 to keep the Y axis fixed (histograms).
 */
export function zoomAbout(z: Zoom | undefined, [cx, cy]: Pt, fx: number, fy = fx): Zoom | undefined {
  const cur = z ?? FULL_ZOOM;
  const scale = ([a, b]: [number, number], c: number, f: number): [number, number] => [
    c - (c - a) * f,
    c + (b - c) * f,
  ];
  return normalizeZoom({ x: scale(cur.x, cx, fx), y: scale(cur.y, cy, fy) });
}

/** Shift the window by a fraction of its own span. */
export function panZoom(z: Zoom | undefined, dxFrac: number, dyFrac: number): Zoom | undefined {
  if (!z) return undefined;
  const sx = z.x[1] - z.x[0],
    sy = z.y[1] - z.y[0];
  return normalizeZoom({
    x: [z.x[0] + dxFrac * sx, z.x[1] + dxFrac * sx],
    y: [z.y[0] + dyFrac * sy, z.y[1] + dyFrac * sy],
  });
}

/** Magnification of the most-zoomed axis, for display ("4.0x"). */
export function zoomFactor(z: Zoom | undefined, xOnly = false): number {
  if (!z) return 1;
  const fx = 1 / (z.x[1] - z.x[0]);
  return xOnly ? fx : Math.max(fx, 1 / (z.y[1] - z.y[0]));
}
