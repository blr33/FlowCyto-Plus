import { deflateSync } from 'node:zlib';
import {
  bin1D,
  bin2D,
  buildColormapLut,
  crc32,
  defaultTransformForChannel,
  type ColormapName,
  type FcsDataset,
  type TransformSpec,
} from '@flowcyto/cyto-core';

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

/** Render a cytometry 2D density plot or 1D histogram directly to PNG bytes (zero DOM/Canvas deps). */
export function exportPlotPng(
  dataset: FcsDataset,
  options: {
    xChannel: string;
    yChannel?: string;
    xTransform?: TransformSpec;
    yTransform?: TransformSpec;
    theme?: 'light' | 'dark';
    colormap?: ColormapName;
    size?: number;
    mask?: Uint8Array | null;
  },
): Uint8Array {
  const size = options.size ?? 256;
  const theme = options.theme ?? 'light';
  const colormap = options.colormap ?? 'viridis';
  const lut = buildColormapLut(colormap);

  const xIdx = dataset.channels.findIndex(
    (c) =>
      c.name === options.xChannel ||
      c.stain === options.xChannel ||
      c.name.toLowerCase() === options.xChannel.toLowerCase(),
  );
  if (xIdx < 0) throw new Error(`Channel "${options.xChannel}" not found`);
  const xTx = options.xTransform ?? defaultTransformForChannel(dataset.channels[xIdx], dataset.modality);

  const rgba = new Uint8Array(size * size * 4);
  const bgR = theme === 'dark' ? 15 : 255;
  const bgG = theme === 'dark' ? 23 : 255;
  const bgB = theme === 'dark' ? 42 : 255;
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = bgR;
    rgba[i * 4 + 1] = bgG;
    rgba[i * 4 + 2] = bgB;
    rgba[i * 4 + 3] = 255;
  }

  if (!options.yChannel) {
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, { bins: size, transform: xTx });
    const maxV = Math.max(1e-6, h.maxKde);
    for (let x = 0; x < size; x++) {
      const barH = Math.round((h.kde[x] / maxV) * (size - 8));
      for (let y = size - 1; y >= size - 1 - barH && y >= 0; y--) {
        const off = (y * size + x) * 4;
        rgba[off] = 14;
        rgba[off + 1] = 165;
        rgba[off + 2] = 233;
        rgba[off + 3] = 255;
      }
    }
  } else {
    const yIdx = dataset.channels.findIndex(
      (c) =>
        c.name === options.yChannel ||
        c.stain === options.yChannel ||
        c.name.toLowerCase() === options.yChannel!.toLowerCase(),
    );
    if (yIdx < 0) throw new Error(`Channel "${options.yChannel}" not found`);
    const yTx = options.yTransform ?? defaultTransformForChannel(dataset.channels[yIdx], dataset.modality);
    const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
      bins: size,
      xTransform: xTx,
      yTransform: yTx,
    });
    const logMax = Math.log1p(Math.max(1, binned.maxCount));
    for (let by = 0; by < size; by++) {
      const py = size - 1 - by;
      for (let bx = 0; bx < size; bx++) {
        const c = binned.counts[by * size + bx];
        if (c === 0) continue;
        const lutIdx = Math.min(255, Math.max(1, Math.round((Math.log1p(c) / logMax) * 255)));
        const off = (py * size + bx) * 4;
        rgba[off] = lut[lutIdx * 3];
        rgba[off + 1] = lut[lutIdx * 3 + 1];
        rgba[off + 2] = lut[lutIdx * 3 + 2];
        rgba[off + 3] = 255;
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}
