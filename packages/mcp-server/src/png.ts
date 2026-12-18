import { deflateSync } from 'node:zlib';
import {
  bin1D,
  bin2D,
  buildColormapLut,
  crc32,
  defaultTransformForChannel,
  extractContourLevels,
  forwardTransformValue,
  generateAxisTicks,
  resolveChannelIndex,
  smoothGrid2D,
  type ColormapName,
  type FcsDataset,
  type GateNode,
  type TransformSpec,
} from '@flowcyto/cyto-core';

export interface ExportPlotPngOptions {
  xChannel: string;
  yChannel?: string;
  xTransform?: TransformSpec;
  yTransform?: TransformSpec;
  plotType?: 'density' | 'contour' | 'histogram';
  theme?: 'light' | 'dark';
  colormap?: ColormapName;
  size?: number;
  title?: string;
  gates?: readonly GateNode[];
  mask?: Uint8Array | null;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcVal = crc32(new Uint8Array(crcInput));
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal >>> 0, 0);
  return new Uint8Array(Buffer.concat([lenBuf, typeBytes, data, crcBuf]));
}

/** Encode an RGBA pixel buffer (width * height * 4) into a valid PNG Uint8Array using node:zlib. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const required = width * height * 4;
  if (rgba.length < required) {
    throw new Error(`RGBA buffer too small: expected at least ${required} bytes, got ${rgba.length}`);
  }

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const compressed = new Uint8Array(deflateSync(raw));

  const chunks = [
    sig,
    makePngChunk('IHDR', new Uint8Array(ihdr)),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/** Compact 5x7 uppercase/ASCII pixel bitmap font (each entry is 7 rows of 5-bit masks). */
const FONT_5X7: Record<string, readonly number[]> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '%': [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  '/': [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  '3': [0x1e, 0x01, 0x01, 0x0e, 0x01, 0x01, 0x1e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ':': [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
  '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
  '?': [0x0e, 0x11, 0x02, 0x04, 0x04, 0x00, 0x04],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '^': [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
  '_': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  '·': [0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00],
  '×': [0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x00],
};

function parseHexColor(color: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!color) return fallback;
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return fallback;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function setPixel(
  rgba: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
  const off = (iy * width + ix) * 4;
  if (alpha >= 0.999) {
    rgba[off] = r;
    rgba[off + 1] = g;
    rgba[off + 2] = b;
    rgba[off + 3] = 255;
  } else {
    const inv = 1 - alpha;
    rgba[off] = Math.round(rgba[off] * inv + r * alpha);
    rgba[off + 1] = Math.round(rgba[off + 1] * inv + g * alpha);
    rgba[off + 2] = Math.round(rgba[off + 2] * inv + b * alpha);
    rgba[off + 3] = 255;
  }
}

function drawRectFill(
  rgba: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
): void {
  const startX = Math.max(0, Math.floor(x0));
  const endX = Math.min(width, Math.ceil(x0 + w));
  const startY = Math.max(0, Math.floor(y0));
  const endY = Math.min(height, Math.ceil(y0 + h));
  for (let y = startY; y < endY; y++) {
    for (let x = startX; x < endX; x++) {
      setPixel(rgba, width, height, x, y, r, g, b, alpha);
    }
  }
}

function drawLine(
  rgba: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: [number, number, number],
  thickness = 1,
  clip?: { minX: number; maxX: number; minY: number; maxY: number },
  alpha = 1,
): void {
  let ix0 = Math.round(x0);
  let iy0 = Math.round(y0);
  const ix1 = Math.round(x1);
  const iy1 = Math.round(y1);
  const dx = Math.abs(ix1 - ix0);
  const dy = Math.abs(iy1 - iy0);
  const sx = ix0 < ix1 ? 1 : -1;
  const sy = iy0 < iy1 ? 1 : -1;
  let err = dx - dy;
  const half = Math.floor(thickness / 2);

  let steps = 0;
  const maxSteps = width + height + 16;
  while (steps++ < maxSteps) {
    for (let oy = -half; oy <= thickness - 1 - half; oy++) {
      for (let ox = -half; ox <= thickness - 1 - half; ox++) {
        const px = ix0 + ox;
        const py = iy0 + oy;
        if (clip && (px < clip.minX || px > clip.maxX || py < clip.minY || py > clip.maxY)) {
          continue;
        }
        setPixel(rgba, width, height, px, py, color[0], color[1], color[2], alpha);
      }
    }
    if (ix0 === ix1 && iy0 === iy1) break;
    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      ix0 += sx;
    }
    if (e2 < dx) {
      err += dx;
      iy0 += sy;
    }
  }
}

function normalizeLabelText(text: string): string {
  return text
    .replace(/¹/g, '1')
    .replace(/²/g, '2')
    .replace(/³/g, '3')
    .replace(/⁴/g, '4')
    .replace(/⁵/g, '5')
    .replace(/⁶/g, '6')
    .replace(/⁻/g, '-')
    .replace(/⁰/g, '0')
    .toUpperCase();
}

function drawText(
  rgba: Uint8Array,
  width: number,
  height: number,
  text: string,
  x: number,
  y: number,
  color: [number, number, number],
  scale = 1,
): void {
  const norm = normalizeLabelText(text);
  let curX = Math.round(x);
  const startY = Math.round(y);
  for (let idx = 0; idx < norm.length; idx++) {
    const ch = norm[idx];
    const glyph = FONT_5X7[ch] ?? FONT_5X7[' '];
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) !== 0) {
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              setPixel(rgba, width, height, curX + col * scale + sx, startY + row * scale + sy, color[0], color[1], color[2]);
            }
          }
        }
      }
    }
    curX += 6 * scale;
  }
}

function drawTextVerticalCCW(
  rgba: Uint8Array,
  width: number,
  height: number,
  text: string,
  x: number,
  yCenter: number,
  color: [number, number, number],
): void {
  const norm = normalizeLabelText(text);
  const totalLen = norm.length * 6;
  let curY = Math.round(yCenter + totalLen / 2);
  const startX = Math.round(x);
  for (let idx = 0; idx < norm.length; idx++) {
    const glyph = FONT_5X7[norm[idx]] ?? FONT_5X7[' '];
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) !== 0) {
          setPixel(rgba, width, height, startX + row, curY - col, color[0], color[1], color[2]);
        }
      }
    }
    curY -= 6;
  }
}

function formatAxisLabel(ch: { name: string; stain: string }): string {
  if (ch.stain && ch.stain.toLowerCase() !== ch.name.toLowerCase()) {
    return `${ch.stain} · ${ch.name}`;
  }
  return ch.name;
}

function toDisplayCoord(val: number, tx: TransformSpec, isRaw: boolean): number {
  if (val === -Infinity) return 0;
  if (val === Infinity) return 1;
  if (!Number.isFinite(val)) return Number.NaN;
  return isRaw ? forwardTransformValue(val, tx) : val;
}

function drawGateOverlays(
  rgba: Uint8Array,
  size: number,
  plotRect: { left: number; top: number; width: number; height: number },
  dataset: FcsDataset,
  gates: readonly GateNode[],
  xIdx: number,
  yIdx: number | undefined,
  xTx: TransformSpec,
  yTx: TransformSpec | undefined,
  isDark: boolean,
): void {
  const clip = {
    minX: plotRect.left,
    maxX: plotRect.left + plotRect.width - 1,
    minY: plotRect.top,
    maxY: plotRect.top + plotRect.height - 1,
  };
  const mapX = (dx: number) => plotRect.left + dx * (plotRect.width - 1);
  const mapY = (dy: number) => plotRect.top + (1 - dy) * (plotRect.height - 1);
  const defaultColor: [number, number, number] = isDark ? [251, 146, 60] : [234, 88, 12];
  const labelBg: [number, number, number] = isDark ? [15, 23, 42] : [255, 255, 255];

  const drawLabelTag = (name: string, px: number, py: number, color: [number, number, number]) => {
    const text = name.slice(0, 18);
    const tw = text.length * 6 + 4;
    const th = 11;
    const lx = Math.max(clip.minX + 2, Math.min(clip.maxX - tw - 2, Math.round(px - tw / 2)));
    const ly = Math.max(clip.minY + 2, Math.min(clip.maxY - th - 2, Math.round(py - th / 2)));
    drawRectFill(rgba, size, size, lx, ly, tw, th, labelBg[0], labelBg[1], labelBg[2], 0.8);
    drawText(rgba, size, size, text, lx + 2, ly + 2, color, 1);
  };

  for (const gate of gates) {
    if (gate.type === 'boolean') continue;
    const gxIdx = resolveChannelIndex(dataset, gate.xChannel);
    if (gxIdx !== xIdx) continue;
    const isRaw = gate.coordinateSpace === 'raw';
    const color = parseHexColor(gate.color, defaultColor);

    if (gate.type === 'range') {
      const dMin = toDisplayCoord(gate.min, gate.xTransform ?? xTx, isRaw);
      const dMax = toDisplayCoord(gate.max, gate.xTransform ?? xTx, isRaw);
      if (!Number.isFinite(dMin) || !Number.isFinite(dMax)) continue;
      const x1 = mapX(dMin);
      const x2 = mapX(dMax);
      drawLine(rgba, size, size, x1, clip.minY, x1, clip.maxY, color, 2, clip);
      drawLine(rgba, size, size, x2, clip.minY, x2, clip.maxY, color, 2, clip);
      drawLine(rgba, size, size, x1, clip.minY + 14, x2, clip.minY + 14, color, 2, clip);
      drawLabelTag(gate.name, (x1 + x2) / 2, clip.minY + 24, color);
      continue;
    }

    if (yIdx === undefined || !yTx) continue;
    const gyIdx = resolveChannelIndex(dataset, gate.yChannel);
    if (gyIdx !== yIdx) continue;
    const gxTx = gate.xTransform ?? xTx;
    const gyTx = gate.yTransform ?? yTx;

    if (gate.type === 'rectangle') {
      const x1 = mapX(toDisplayCoord(gate.xMin, gxTx, isRaw));
      const x2 = mapX(toDisplayCoord(gate.xMax, gxTx, isRaw));
      const y1 = mapY(toDisplayCoord(gate.yMin, gyTx, isRaw));
      const y2 = mapY(toDisplayCoord(gate.yMax, gyTx, isRaw));
      if (![x1, x2, y1, y2].every(Number.isFinite)) continue;
      drawLine(rgba, size, size, x1, y1, x2, y1, color, 2, clip);
      drawLine(rgba, size, size, x2, y1, x2, y2, color, 2, clip);
      drawLine(rgba, size, size, x2, y2, x1, y2, color, 2, clip);
      drawLine(rgba, size, size, x1, y2, x1, y1, color, 2, clip);
      drawLabelTag(gate.name, (x1 + x2) / 2, Math.min(y1, y2) + 12, color);
    } else if (gate.type === 'polygon' && gate.vertices.length >= 3) {
      const pts: Array<[number, number]> = [];
      for (const [vx, vy] of gate.vertices) {
        const dx = toDisplayCoord(vx, gxTx, isRaw);
        const dy = toDisplayCoord(vy, gyTx, isRaw);
        if (Number.isFinite(dx) && Number.isFinite(dy)) {
          pts.push([mapX(dx), mapY(dy)]);
        }
      }
      if (pts.length < 3) continue;
      let cx = 0;
      let cy = 0;
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[(i + 1) % pts.length];
        drawLine(rgba, size, size, ax, ay, bx, by, color, 2, clip);
        cx += ax;
        cy += ay;
      }
      drawLabelTag(gate.name, cx / pts.length, cy / pts.length, color);
    } else if (gate.type === 'ellipse') {
      const segments = 48;
      const cosA = Math.cos(gate.angleRad);
      const sinA = Math.sin(gate.angleRad);
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < segments; i++) {
        const t = (i / segments) * Math.PI * 2;
        const ex = gate.rx * Math.cos(t);
        const ey = gate.ry * Math.sin(t);
        const rx = gate.cx + ex * cosA - ey * sinA;
        const ry = gate.cy + ex * sinA + ey * cosA;
        const dx = isRaw ? forwardTransformValue(rx, gxTx) : rx;
        const dy = isRaw ? forwardTransformValue(ry, gyTx) : ry;
        if (Number.isFinite(dx) && Number.isFinite(dy)) {
          pts.push([mapX(dx), mapY(dy)]);
        }
      }
      if (pts.length < 3) continue;
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[(i + 1) % pts.length];
        drawLine(rgba, size, size, ax, ay, bx, by, color, 2, clip);
      }
      const centerX = mapX(toDisplayCoord(gate.cx, gxTx, isRaw));
      const centerY = mapY(toDisplayCoord(gate.cy, gyTx, isRaw));
      if (Number.isFinite(centerX) && Number.isFinite(centerY)) {
        drawLabelTag(gate.name, centerX, centerY, color);
      }
    } else if (gate.type === 'quadrant') {
      const cx = mapX(toDisplayCoord(gate.cx, gxTx, isRaw));
      const cy = mapY(toDisplayCoord(gate.cy, gyTx, isRaw));
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
      drawLine(rgba, size, size, cx, clip.minY, cx, clip.maxY, color, 1, clip, 0.85);
      drawLine(rgba, size, size, clip.minX, cy, clip.maxX, cy, color, 1, clip, 0.85);
      const lx = gate.region === 'Q1' || gate.region === 'Q4' ? (clip.minX + cx) / 2 : (cx + clip.maxX) / 2;
      const ly = gate.region === 'Q1' || gate.region === 'Q2' ? (clip.minY + cy) / 2 : (cy + clip.maxY) / 2;
      drawLabelTag(gate.name, lx, ly, color);
    }
  }
}

/** Render a cytometry 2D density/contour plot or 1D histogram directly to PNG bytes (zero DOM/Canvas deps). */
export function exportPlotPng(
  dataset: FcsDataset,
  options: ExportPlotPngOptions,
): Uint8Array {
  const size = options.size ?? 512;
  if (!Number.isInteger(size) || size < 64 || size > 2048) {
    throw new Error(`Invalid PNG plot size: ${size} (expected integer 64..2048)`);
  }
  const theme = options.theme ?? 'light';
  const isDark = theme === 'dark';
  const colormap = options.colormap ?? 'viridis';
  const lut = buildColormapLut(colormap);

  const xIdx = resolveChannelIndex(dataset, options.xChannel);
  if (xIdx < 0) throw new Error(`Channel "${options.xChannel}" not found`);
  const xCh = dataset.channels[xIdx];
  const xTx = options.xTransform ?? defaultTransformForChannel(xCh, dataset.modality);

  const isHistogram = !options.yChannel || options.plotType === 'histogram';
  let yIdx: number | undefined;
  let yTx: TransformSpec | undefined;
  if (!isHistogram && options.yChannel) {
    const resolvedY = resolveChannelIndex(dataset, options.yChannel);
    if (resolvedY < 0) throw new Error(`Channel "${options.yChannel}" not found`);
    yIdx = resolvedY;
    yTx = options.yTransform ?? defaultTransformForChannel(dataset.channels[yIdx], dataset.modality);
  }

  const rgba = new Uint8Array(size * size * 4);
  const bg: [number, number, number] = isDark ? [15, 23, 42] : [255, 255, 255];
  const plotBg: [number, number, number] = isDark ? [17, 24, 39] : [250, 250, 252];
  const axisColor: [number, number, number] = isDark ? [148, 163, 184] : [51, 65, 85];
  const gridColor: [number, number, number] = isDark ? [30, 41, 59] : [226, 232, 240];
  const textColor: [number, number, number] = isDark ? [226, 232, 240] : [15, 23, 42];

  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = bg[0];
    rgba[i * 4 + 1] = bg[1];
    rgba[i * 4 + 2] = bg[2];
    rgba[i * 4 + 3] = 255;
  }

  const compact = size < 180;
  const padLeft = compact ? 18 : 58;
  const padRight = compact ? 8 : 18;
  const padTop = compact ? 12 : 28;
  const padBottom = compact ? 18 : 44;
  const plotW = Math.max(16, size - padLeft - padRight);
  const plotH = Math.max(16, size - padTop - padBottom);
  const plotRect = { left: padLeft, top: padTop, width: plotW, height: plotH };

  // Fill plot area background
  drawRectFill(rgba, size, size, padLeft, padTop, plotW, plotH, plotBg[0], plotBg[1], plotBg[2]);

  // Subtle gridlines at major axis ticks
  const xTicks = generateAxisTicks(xTx).filter((t) => t.major && t.position >= 0 && t.position <= 1);
  for (const t of xTicks) {
    const tx = Math.round(padLeft + t.position * (plotW - 1));
    drawLine(rgba, size, size, tx, padTop, tx, padTop + plotH - 1, gridColor, 1);
  }
  const yTicks = yTx
    ? generateAxisTicks(yTx).filter((t) => t.major && t.position >= 0 && t.position <= 1)
    : [];
  for (const t of yTicks) {
    const ty = Math.round(padTop + (1 - t.position) * (plotH - 1));
    drawLine(rgba, size, size, padLeft, ty, padLeft + plotW - 1, ty, gridColor, 1);
  }

  // Render data (1D histogram or 2D density/contour)
  if (isHistogram) {
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, { bins: plotW, transform: xTx });
    if (h.maxKde > 0 && h.maxCount > 0) {
      const maxV = h.maxKde;
      for (let bx = 0; bx < plotW; bx++) {
        const barH = Math.round((h.kde[bx] / maxV) * (plotH - 4));
        if (barH <= 0) continue;
        const px = padLeft + bx;
        for (let dy = 0; dy < barH; dy++) {
          const py = padTop + plotH - 1 - dy;
          const off = (py * size + px) * 4;
          rgba[off] = 14;
          rgba[off + 1] = 165;
          rgba[off + 2] = 233;
          rgba[off + 3] = 255;
        }
      }
    }
  } else if (yIdx !== undefined && yTx) {
    const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
      width: plotW,
      height: plotH,
      xTransform: xTx,
      yTransform: yTx,
    });
    const logMax = Math.log1p(Math.max(1, binned.maxCount));
    const isContour = options.plotType === 'contour';
    for (let by = 0; by < plotH; by++) {
      const py = padTop + (plotH - 1 - by);
      for (let bx = 0; bx < plotW; bx++) {
        const c = binned.counts[by * plotW + bx];
        if (c === 0) continue;
        const lutIdx = Math.min(255, Math.max(1, Math.round((Math.log1p(c) / logMax) * 255)));
        const px = padLeft + bx;
        if (isContour) {
          setPixel(rgba, size, size, px, py, lut[lutIdx * 3], lut[lutIdx * 3 + 1], lut[lutIdx * 3 + 2], 0.35);
        } else {
          const off = (py * size + px) * 4;
          rgba[off] = lut[lutIdx * 3];
          rgba[off + 1] = lut[lutIdx * 3 + 1];
          rgba[off + 2] = lut[lutIdx * 3 + 2];
          rgba[off + 3] = 255;
        }
      }
    }
    if (isContour && binned.maxCount > 0) {
      const smooth = smoothGrid2D(binned.counts, plotW, plotH, 1.5);
      const levels = extractContourLevels(smooth, plotW, plotH);
      const contourColor: [number, number, number] = isDark ? [56, 189, 248] : [30, 64, 175];
      const clip = {
        minX: padLeft,
        maxX: padLeft + plotW - 1,
        minY: padTop,
        maxY: padTop + plotH - 1,
      };
      for (const lvl of levels) {
        for (const [x1, y1, x2, y2] of lvl.segments) {
          drawLine(
            rgba,
            size,
            size,
            padLeft + x1 * (plotW - 1),
            padTop + (1 - y1) * (plotH - 1),
            padLeft + x2 * (plotW - 1),
            padTop + (1 - y2) * (plotH - 1),
            contourColor,
            1,
            clip,
          );
        }
      }
    }
  }

  // Draw crisp plot border & tick marks
  drawLine(rgba, size, size, padLeft, padTop, padLeft + plotW - 1, padTop, axisColor, 1);
  drawLine(rgba, size, size, padLeft, padTop + plotH - 1, padLeft + plotW - 1, padTop + plotH - 1, axisColor, 1);
  drawLine(rgba, size, size, padLeft, padTop, padLeft, padTop + plotH - 1, axisColor, 1);
  drawLine(rgba, size, size, padLeft + plotW - 1, padTop, padLeft + plotW - 1, padTop + plotH - 1, axisColor, 1);

  if (!compact) {
    let lastXLabelEnd = -Infinity;
    for (const t of xTicks) {
      const tx = Math.round(padLeft + t.position * (plotW - 1));
      drawLine(rgba, size, size, tx, padTop + plotH - 1, tx, padTop + plotH + 3, axisColor, 1);
      const lbl = t.label.slice(0, 6);
      const lw = lbl.length * 6;
      const lx = Math.max(padLeft - 4, Math.min(size - padRight - lw, Math.round(tx - lw / 2)));
      if (lx > lastXLabelEnd + 4) {
        drawText(rgba, size, size, lbl, lx, padTop + plotH + 7, axisColor, 1);
        lastXLabelEnd = lx + lw;
      }
    }

    let lastYLabelY = Infinity;
    for (const t of yTicks) {
      const ty = Math.round(padTop + (1 - t.position) * (plotH - 1));
      drawLine(rgba, size, size, padLeft - 4, ty, padLeft, ty, axisColor, 1);
      if (Math.abs(lastYLabelY - ty) >= 12) {
        const lbl = t.label.slice(0, 6);
        const lw = lbl.length * 6;
        drawText(rgba, size, size, lbl, Math.max(14, padLeft - 6 - lw), ty - 3, axisColor, 1);
        lastYLabelY = ty;
      }
    }

    // Channel titles and plot header
    const xLabel = formatAxisLabel(xCh).slice(0, Math.floor(plotW / 6));
    drawText(
      rgba,
      size,
      size,
      xLabel,
      padLeft + Math.max(0, Math.floor((plotW - xLabel.length * 6) / 2)),
      size - 14,
      textColor,
      1,
    );

    const yLabel =
      yIdx !== undefined ? formatAxisLabel(dataset.channels[yIdx]).slice(0, Math.floor(plotH / 6)) : 'COUNT';
    drawTextVerticalCCW(rgba, size, size, yLabel, 4, padTop + plotH / 2, textColor);

    const titleText = (options.title ?? dataset.sampleName).slice(0, Math.floor((size - 24) / 6));
    drawText(
      rgba,
      size,
      size,
      titleText,
      Math.max(padLeft, Math.floor((size - titleText.length * 6) / 2)),
      10,
      textColor,
      1,
    );
  }

  // Rasterize matching workspace gates on top of plot
  if (options.gates && options.gates.length > 0) {
    drawGateOverlays(rgba, size, plotRect, dataset, options.gates, xIdx, yIdx, xTx, yTx, isDark);
  }

  return encodeRgbaPng(size, size, rgba);
}
