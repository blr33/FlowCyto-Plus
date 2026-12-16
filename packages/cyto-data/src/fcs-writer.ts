import type { SyntheticChannelSpec } from './types.js';

/**
 * Minimal self-contained FCS 3.1 binary serializer used to produce
 * deterministic starter `.fcs` fixtures inside `@flowcyto/cyto-data`
 * without creating a circular dependency on `@flowcyto/cyto-core`.
 */
export function encodeSimpleFcs31(options: {
  channels: SyntheticChannelSpec[];
  columns: Float32Array[];
  keywords?: Record<string, string>;
}): Uint8Array {
  const { channels, columns, keywords = {} } = options;
  const par = channels.length;
  const tot = par > 0 ? columns[0].length : 0;
  const delimiter = '/';

  const escapeVal = (s: string): string => s.replaceAll(delimiter, delimiter + delimiter);

  const kw: Record<string, string> = {
    $BEGINANALYSIS: '0',
    $ENDANALYSIS: '0',
    $BEGINSTEXT: '0',
    $ENDSTEXT: '0',
    $BYTEORD: '1,2,3,4',
    $DATATYPE: 'F',
    $MODE: 'L',
    $NEXTDATA: '0',
    $PAR: String(par),
    $TOT: String(tot),
    $SYS: 'FlowCyto Synthetic Engine 0.1',
    $TIMESTEP: '0.01',
    ...keywords,
  };

  for (let i = 0; i < par; i++) {
    const ch = channels[i];
    const idx = i + 1;
    kw[`$P${idx}N`] = ch.name;
    if (ch.stain) kw[`$P${idx}S`] = ch.stain;
    kw[`$P${idx}B`] = '32';
    kw[`$P${idx}E`] = '0,0';
    kw[`$P${idx}R`] = String(ch.range);
    kw[`$P${idx}G`] = String(ch.gain ?? 1);
    if (ch.voltage !== undefined) kw[`$P${idx}V`] = String(ch.voltage);
    if (ch.display) kw[`$P${idx}D`] = ch.display === 'LOG' ? 'Logarithmic,4,0.1' : `Linear,0,${ch.range}`;
  }

  const encoder = new TextEncoder();
  const dataByteLen = tot * par * 4;

  // Two-pass text sizing so $BEGINDATA / $ENDDATA are exact inside TEXT
  let beginData = 0;
  let endData = 0;
  let textBytes = new Uint8Array(0);
  const textStart = 256;

  for (let pass = 0; pass < 3; pass++) {
    kw['$BEGINDATA'] = String(beginData);
    kw['$ENDDATA'] = String(endData);
    let text = delimiter;
    for (const [k, v] of Object.entries(kw)) {
      text += `${escapeVal(k)}${delimiter}${escapeVal(v)}${delimiter}`;
    }
    textBytes = encoder.encode(text);
    const textEnd = textStart + textBytes.length - 1;
    beginData = textEnd + 1;
    endData = dataByteLen > 0 ? beginData + dataByteLen - 1 : beginData;
  }

  const textEnd = textStart + textBytes.length - 1;
  const totalBytes = beginData + dataByteLen;
  const out = new Uint8Array(totalBytes);

  // 58-byte FCS 3.1 HEADER
  const pad8 = (n: number): string => {
    const s = String(n > 99_999_999 ? 0 : n);
    return s.padStart(8, ' ');
  };
  const headerStr =
    'FCS3.1' +
    '    ' +
    pad8(textStart) +
    pad8(textEnd) +
    pad8(beginData) +
    pad8(endData) +
    pad8(0) +
    pad8(0);
  const headerBytes = encoder.encode(headerStr);
  out.set(headerBytes, 0);
  // Pad bytes 58..255 with spaces
  out.fill(0x20, headerBytes.length, textStart);
  out.set(textBytes, textStart);

  // Write interleaved float32 little-endian DATA segment
  const view = new DataView(out.buffer, out.byteOffset + beginData, dataByteLen);
  let offset = 0;
  for (let e = 0; e < tot; e++) {
    for (let c = 0; c < par; c++) {
      view.setFloat32(offset, columns[c][e], true);
      offset += 4;
    }
  }

  return out;
}
