import type { CytometryModality } from '@flowcyto/cyto-data';
import type {
  ChannelMeta,
  FcsByteOrder,
  FcsDataset,
  FcsDataType,
  FcsVersion,
  SpilloverMatrixData,
} from '../types.js';

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

function decodeAscii(bytes: Uint8Array, start: number, end: number): string {
  return textDecoder.decode(bytes.subarray(start, end));
}

function getKeywordCI(keywords: Record<string, string>, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(keywords, name)) return keywords[name];
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(keywords)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

/**
 * Parse an FCS TEXT segment respecting arbitrary single-byte delimiter and
 * ISAC doubled-delimiter escaping inside keys and values.
 */
export function parseFcsTextSegment(segment: Uint8Array): {
  delimiter: string;
  keywords: Record<string, string>;
} {
  if (segment.length < 2) {
    throw new Error('Invalid FCS TEXT segment: too short');
  }
  const delimByte = segment[0];
  if (delimByte < 1 || delimByte > 127) {
    throw new Error(
      `Invalid FCS TEXT delimiter byte ${delimByte}: must be a single ASCII character (1..127)`,
    );
  }
  const delimiter = String.fromCharCode(delimByte);

  const tokens: string[] = [];
  let buf: number[] = [];
  let i = 1;
  while (i < segment.length) {
    const b = segment[i];
    if (b === delimByte) {
      // Doubled delimiter inside token -> escaped literal delimiter
      if (i + 1 < segment.length && segment[i + 1] === delimByte) {
        buf.push(delimByte);
        i += 2;
        continue;
      }
      tokens.push(textDecoder.decode(new Uint8Array(buf)));
      buf = [];
      i++;
    } else {
      buf.push(b);
      i++;
    }
  }
  // Handle trailing non-delimited value gracefully (some older FCS 2.0 files) and ignore trailing NUL padding
  if (buf.length > 0) {
    const tail = textDecoder.decode(new Uint8Array(buf)).replace(/\0+$/g, '').trim();
    if (tail.length > 0) tokens.push(tail);
  }

  if (
    tokens.length % 2 !== 0 &&
    tokens[tokens.length - 1].replace(/\0/g, '').trim().length > 0
  ) {
    throw new Error(
      `Invalid FCS TEXT segment: unpaired keyword "${tokens[tokens.length - 1].replace(/\0/g, '').trim()}"`,
    );
  }

  const keywords: Record<string, string> = {};
  for (let t = 0; t + 1 < tokens.length; t += 2) {
    const rawKey = tokens[t].trim();
    const rawVal = tokens[t + 1];
    if (rawKey.length > 0) {
      Object.defineProperty(keywords, rawKey, {
        value: rawVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return { delimiter, keywords };
}

/**
 * Parse $SPILLOVER / $SPILL / SPILL keyword value into a SpilloverMatrixData object.
 * Standard format: "<N>,<ch1>,...,<chN>,<m00>,<m01>,..."
 */
export function parseSpilloverKeyword(
  raw: string,
  sourceKeyword: SpilloverMatrixData['sourceKeyword'] = '$SPILLOVER',
): SpilloverMatrixData | undefined {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length < 3) return undefined;
  const n = Number.parseInt(parts[0], 10);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  if (parts.length < 1 + n + n * n) return undefined;

  const channels = parts.slice(1, 1 + n);
  const matrix: number[][] = [];
  let idx = 1 + n;
  for (let r = 0; r < n; r++) {
    const row: number[] = [];
    for (let c = 0; c < n; c++) {
      const val = Number.parseFloat(parts[idx++]);
      row.push(Number.isFinite(val) ? val : r === c ? 1 : 0);
    }
    matrix.push(row);
  }
  return { channels, matrix, sourceKeyword };
}

export function formatSpilloverKeyword(spill: SpilloverMatrixData): string {
  const n = spill.channels.length;
  const flat: string[] = [String(n), ...spill.channels];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const v = spill.matrix[r]?.[c] ?? (r === c ? 1 : 0);
      flat.push(String(Number(v.toFixed(6))));
    }
  }
  return flat.join(',');
}

/**
 * Auto-detect cytometry modality from FCS keywords and channel naming conventions.
 */
export function detectModality(
  keywords: Record<string, string>,
  channels: readonly ChannelMeta[],
): CytometryModality {
  const explicit = getKeywordCI(keywords, 'FLOWCYTO_MODALITY')?.toLowerCase();
  if (
    explicit === 'conventional' ||
    explicit === 'spectral' ||
    explicit === 'cytof' ||
    explicit === 'bead' ||
    explicit === 'cell_cycle'
  ) {
    return explicit;
  }

  const cyt = (getKeywordCI(keywords, '$CYT') ?? '').toLowerCase();
  const names = channels.map((c) => `${c.name} ${c.stain}`.toLowerCase());

  // CyTOF detection: Helios / CyTOF / Fluidigm / CyTOF XT / metal isotope channels (e.g., Ir191Di, Y89Di, Nd142Di)
  const isotopeMatches = channels.filter((c) => /^[A-Z][a-z]?\d{2,3}D?i$/i.test(c.name)).length;
  if (
    cyt.includes('cytof') ||
    cyt.includes('helios') ||
    cyt.includes('fluidigm') ||
    /\bcytof\s*xt\b/i.test(cyt) ||
    isotopeMatches >= 3 ||
    channels.some((c) => /event_length/i.test(c.name))
  ) {
    return 'cytof';
  }

  // Spectral detection: Aurora / ID7000 / Northern Lights / Symphony SE / >=12 V/B/YG/R spectral detectors
  const spectralDetectors = channels.filter((c) => /^(UV|V|B|YG|R)\d+(-A|-H)?$/i.test(c.name)).length;
  if (
    cyt.includes('aurora') ||
    cyt.includes('id7000') ||
    cyt.includes('northern lights') ||
    cyt.includes('a5 se') ||
    spectralDetectors >= 12
  ) {
    return 'spectral';
  }

  // Multiplex bead detection (require explicit multiplex assay terms so compensation beads stay conventional)
  const multiplexPattern = /legendplex|cytometric bead|bead-apc|reporter-pe|(?:^|[^a-z0-9])cba(?:$|[^a-z0-9])/i;
  const fil = getKeywordCI(keywords, '$FIL') ?? '';
  if (
    names.some((n) => multiplexPattern.test(n)) ||
    multiplexPattern.test(fil)
  ) {
    return 'bead';
  }

  // Cell cycle / proliferation detection:
  // Require explicit DNA stain, a DNA-A/DNA-H pair (not tagged as viability), or a proliferation dye (CFSE/CTV)
  const hasDnaStain = channels.some((c) => /dna/i.test(c.stain) && !/viab|live|dead/i.test(c.stain));
  const hasDnaPair =
    (channels.some((c) => /^PI-A$/i.test(c.name) && !/viab|live|dead/i.test(c.stain)) &&
      channels.some((c) => /^PI-H$/i.test(c.name))) ||
    (channels.some((c) => /^DAPI-A$/i.test(c.name) && !/viab|live|dead/i.test(c.stain)) &&
      channels.some((c) => /^DAPI-H$/i.test(c.name)));
  const hasCfse = channels.some((c) => /cfse|ctv|celltrace/i.test(`${c.name} ${c.stain}`));
  if ((hasDnaStain || hasDnaPair || hasCfse) && channels.length <= 8) {
    return 'cell_cycle';
  }

  return 'conventional';
}

function isScatterOrTimeName(name: string): boolean {
  return /^(FSC|SSC|FS|SS|Time|Event_length|Center|Offset|Width|Residual)/i.test(name);
}

const MAX_FCS_CHANNELS = 4096;
const MAX_FCS_VALUES = 500_000_000;
const MAX_FCS_DATASETS = 1024;
const SUPPORTED_INT_BIT_WIDTHS = new Set([8, 16, 24, 32, 64]);

function parseSingleFcsDataset(
  bytes: Uint8Array,
  baseOffset: number,
): { dataset: FcsDataset; nextDataRel: number } {
  if (baseOffset < 0 || baseOffset + 58 > bytes.length) {
    throw new Error(`Invalid FCS header offset ${baseOffset} (file length ${bytes.length})`);
  }

  const versionStr = decodeAscii(bytes, baseOffset, baseOffset + 6).trim() as FcsVersion;
  if (!/^FCS[23]\.[012]$/.test(versionStr)) {
    throw new Error(`Unsupported or invalid FCS version header: "${versionStr}"`);
  }

  const readHeaderInt = (relStart: number, relEnd: number): number => {
    const s = decodeAscii(bytes, baseOffset + relStart, baseOffset + relEnd).trim();
    if (!s) return 0;
    const v = Number.parseInt(s, 10);
    return Number.isFinite(v) ? v : 0;
  };

  const beginText = readHeaderInt(10, 18);
  const endText = readHeaderInt(18, 26);
  const headerBeginData = readHeaderInt(26, 34);
  const headerEndData = readHeaderInt(34, 42);

  if (beginText < 58 || endText < beginText || baseOffset + endText >= bytes.length) {
    throw new Error(
      `Invalid FCS TEXT offsets [${beginText}, ${endText}] at base ${baseOffset} (length ${bytes.length})`,
    );
  }

  const { delimiter, keywords } = parseFcsTextSegment(
    bytes.subarray(baseOffset + beginText, baseOffset + endText + 1),
  );

  // Merge Supplemental TEXT segment if present ($BEGINSTEXT / $ENDSTEXT)
  const beginSText = Number.parseInt(getKeywordCI(keywords, '$BEGINSTEXT') ?? '0', 10);
  const endSText = Number.parseInt(getKeywordCI(keywords, '$ENDSTEXT') ?? '0', 10);
  if (
    beginSText > 0 &&
    endSText > beginSText &&
    baseOffset + endSText < bytes.length
  ) {
    const supp = parseFcsTextSegment(
      bytes.subarray(baseOffset + beginSText, baseOffset + endSText + 1),
    );
    Object.assign(keywords, supp.keywords);
  }

  const par = Number.parseInt(getKeywordCI(keywords, '$PAR') ?? '0', 10);
  const tot = Number.parseInt(getKeywordCI(keywords, '$TOT') ?? '0', 10);
  if (!Number.isSafeInteger(par) || par <= 0) {
    throw new Error(`Invalid or missing $PAR keyword: "${getKeywordCI(keywords, '$PAR')}"`);
  }
  if (par > MAX_FCS_CHANNELS) {
    throw new Error(`$PAR (${par}) exceeds maximum allowed channel count (${MAX_FCS_CHANNELS})`);
  }
  if (!Number.isSafeInteger(tot) || tot < 0) {
    throw new Error(`Invalid or missing $TOT keyword: "${getKeywordCI(keywords, '$TOT')}"`);
  }
  if (par * tot > MAX_FCS_VALUES) {
    throw new Error(
      `FCS dataset dimensions ($PAR=${par} x $TOT=${tot}) exceed maximum allowed value count (${MAX_FCS_VALUES})`,
    );
  }

  const kwBeginData = Number.parseInt(getKeywordCI(keywords, '$BEGINDATA') ?? '0', 10);
  const kwEndData = Number.parseInt(getKeywordCI(keywords, '$ENDDATA') ?? '0', 10);
  // FCS 3.1 §3.2.15: for files > 99,999,999 bytes (or header sentinel 0 / 99999999), prefer $BEGINDATA/$ENDDATA keywords
  const preferKwDataOffsets =
    headerBeginData === 0 ||
    headerEndData === 0 ||
    headerBeginData === 99_999_999 ||
    headerEndData === 99_999_999 ||
    (kwEndData > 0 && kwEndData > headerEndData);
  const beginData =
    preferKwDataOffsets && kwBeginData > 0
      ? kwBeginData
      : headerBeginData > 0
        ? headerBeginData
        : kwBeginData;
  const endData =
    preferKwDataOffsets && kwEndData > 0
      ? kwEndData
      : headerEndData > 0
        ? headerEndData
        : kwEndData;

  const rawDataType = (getKeywordCI(keywords, '$DATATYPE') ?? 'F').trim().toUpperCase();
  if (rawDataType !== 'F' && rawDataType !== 'D' && rawDataType !== 'I' && rawDataType !== 'A') {
    throw new Error(`Unsupported $DATATYPE "${rawDataType}"`);
  }
  const dataType: FcsDataType = rawDataType;

  const byteOrdRaw = (getKeywordCI(keywords, '$BYTEORD') ?? '1,2,3,4').trim();
  const isLittleEndian = byteOrdRaw.startsWith('1,2') || byteOrdRaw === '1,2';
  const byteOrder: FcsByteOrder = isLittleEndian ? 'LE' : 'BE';

  // Build channel metadata and validate $PnB bit-widths BEFORE allocating columnar arrays
  const channels: ChannelMeta[] = [];
  const paramBitWidths: number[] = [];
  for (let i = 1; i <= par; i++) {
    const name = (getKeywordCI(keywords, `$P${i}N`) ?? `P${i}`).trim();
    const stain = (getKeywordCI(keywords, `$P${i}S`) ?? '').trim();
    const range = Number.parseFloat(getKeywordCI(keywords, `$P${i}R`) ?? '262144');
    const bitsKw = getKeywordCI(keywords, `$P${i}B`);
    const bitsRaw = (bitsKw ?? (dataType === 'D' ? '64' : dataType === 'A' ? '*' : '32')).trim();
    let bits: number;
    if (dataType === 'A') {
      if (bitsRaw === '*') {
        bits = 0;
      } else {
        const parsedBits = Number(bitsRaw);
        if (!Number.isInteger(parsedBits) || parsedBits <= 0 || parsedBits > 1024) {
          throw new Error(`Invalid $P${i}B="${bitsRaw}" for $DATATYPE=A`);
        }
        bits = parsedBits;
      }
    } else {
      const parsedBits = Number(bitsRaw);
      if (!Number.isInteger(parsedBits) || parsedBits <= 0) {
        throw new Error(`Invalid $P${i}B="${bitsRaw}": bit width must be a positive integer`);
      }
      if (dataType === 'F' && parsedBits !== 32) {
        throw new Error(`Unsupported $P${i}B="${bitsRaw}" for $DATATYPE=F (expected 32)`);
      }
      if (dataType === 'D' && parsedBits !== 64) {
        throw new Error(`Unsupported $P${i}B="${bitsRaw}" for $DATATYPE=D (expected 64)`);
      }
      if (dataType === 'I' && !SUPPORTED_INT_BIT_WIDTHS.has(parsedBits)) {
        throw new Error(
          `Unsupported $P${i}B="${bitsRaw}" for $DATATYPE=I (supported: 8, 16, 24, 32, 64)`,
        );
      }
      bits = parsedBits;
    }
    paramBitWidths.push(bits);

    const ampRaw = (getKeywordCI(keywords, `$P${i}E`) ?? '0,0').split(',');
    const f1 = Number.parseFloat(ampRaw[0] ?? '0') || 0;
    const f2 = Number.parseFloat(ampRaw[1] ?? '0') || 0;

    const gain = Number.parseFloat(getKeywordCI(keywords, `$P${i}G`) ?? '1') || 1;
    const voltageRaw = getKeywordCI(keywords, `$P${i}V`);
    const voltage = voltageRaw !== undefined ? Number.parseFloat(voltageRaw) : undefined;
    const display = getKeywordCI(keywords, `$P${i}D`);
    const filter = getKeywordCI(keywords, `$P${i}F`);
    const exRaw = getKeywordCI(keywords, `$P${i}L`);
    const excitationNm = exRaw !== undefined ? Number.parseFloat(exRaw.split(',')[0]) : undefined;

    const label = stain && stain.toLowerCase() !== name.toLowerCase() ? `${stain} (${name})` : name;

    channels.push({
      index: i,
      name,
      stain,
      label,
      range: Number.isFinite(range) && range > 0 ? range : 262144,
      bits,
      amplification: [f1, f2],
      gain,
      voltage: voltage !== undefined && Number.isFinite(voltage) ? voltage : undefined,
      display,
      filter,
      excitationNm: excitationNm !== undefined && Number.isFinite(excitationNm) ? excitationNm : undefined,
      isScatterOrTime: isScatterOrTimeName(name),
    });
  }

  // Validate DATA segment bounds and required byte count BEFORE allocating columnar Float32Array buffers
  let absBeginData = 0;
  let absEndData = 0;
  let availBytes = 0;
  let bytesPerEventI = 0;

  if (tot > 0) {
    if (!Number.isSafeInteger(beginData) || beginData <= 0) {
      throw new Error(`Invalid FCS DATA start offset ${beginData}: $BEGINDATA must be > 0 when $TOT > 0`);
    }
    if (beginData < 58) {
      throw new Error(`Invalid FCS DATA start offset ${beginData}: overlaps FCS header`);
    }
    absBeginData = baseOffset + beginData;
    if (absBeginData >= bytes.length) {
      throw new Error(`Invalid FCS DATA start offset ${absBeginData} (file length ${bytes.length})`);
    }
    if (endData > 0) {
      if (endData < beginData) {
        throw new Error(`Invalid FCS DATA offsets [${beginData}, ${endData}]`);
      }
      absEndData = baseOffset + endData + 1;
      if (absEndData > bytes.length) {
        throw new Error(
          `Truncated FCS DATA segment: end offset ${absEndData} exceeds file length ${bytes.length}`,
        );
      }
    } else {
      absEndData = bytes.length;
    }

    availBytes = absEndData - absBeginData;

    if (dataType === 'F') {
      const requiredBytes = tot * par * 4;
      if (availBytes < requiredBytes) {
        throw new Error(
          `Truncated FCS DATA segment (type F): expected ${requiredBytes} bytes for ${tot} events x ${par} channels, got ${availBytes}`,
        );
      }
    } else if (dataType === 'D') {
      const requiredBytes = tot * par * 8;
      if (availBytes < requiredBytes) {
        throw new Error(
          `Truncated FCS DATA segment (type D): expected ${requiredBytes} bytes for ${tot} events x ${par} channels, got ${availBytes}`,
        );
      }
    } else if (dataType === 'I') {
      bytesPerEventI = paramBitWidths.reduce((acc, b) => acc + b / 8, 0);
      const requiredBytes = tot * bytesPerEventI;
      if (availBytes < requiredBytes) {
        throw new Error(
          `Truncated FCS DATA segment (type I): expected ${requiredBytes} bytes for ${tot} events, got ${availBytes}`,
        );
      }
    } else if (dataType === 'A') {
      if (availBytes <= 0) {
        throw new Error(
          `Truncated FCS DATA segment (type A): empty DATA segment for ${tot} events`,
        );
      }
    }
  }

  // Allocate strictly columnar Float32Array buffers after all bounds checks pass
  const columns: Float32Array[] = Array.from({ length: par }, () => new Float32Array(tot));

  if (tot > 0) {
    if (dataType === 'F') {
      const invGains = channels.map((ch) =>
        ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? 1 / ch.gain : 1,
      );
      const view = new DataView(bytes.buffer, bytes.byteOffset + absBeginData, availBytes);
      let off = 0;
      for (let e = 0; e < tot; e++) {
        for (let c = 0; c < par; c++) {
          const rawVal = view.getFloat32(off, isLittleEndian);
          columns[c][e] = invGains[c] === 1 ? rawVal : rawVal * invGains[c];
          off += 4;
        }
      }
    } else if (dataType === 'D') {
      const invGains = channels.map((ch) =>
        ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? 1 / ch.gain : 1,
      );
      const view = new DataView(bytes.buffer, bytes.byteOffset + absBeginData, availBytes);
      let off = 0;
      for (let e = 0; e < tot; e++) {
        for (let c = 0; c < par; c++) {
          const rawVal = view.getFloat64(off, isLittleEndian);
          columns[c][e] = invGains[c] === 1 ? rawVal : rawVal * invGains[c];
          off += 8;
        }
      }
    } else if (dataType === 'I') {
      const view = new DataView(bytes.buffer, bytes.byteOffset + absBeginData, availBytes);
      // Use BigInt for exact power-of-2 bitmasks (prevents 32-bit bitwise truncation for $PnB > 32 / large $PnR)
      const masks: Array<bigint | null> = channels.map((ch) => {
        const rounded = Math.round(ch.range);
        if (!Number.isSafeInteger(rounded) || rounded <= 0) return null;
        const rBig = BigInt(rounded);
        const maxForBits = 1n << BigInt(ch.bits);
        if (rBig > 0n && (rBig & (rBig - 1n)) === 0n && rBig < maxForBits) {
          return rBig - 1n;
        }
        return null;
      });
      const invGains = channels.map((ch) =>
        ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? 1 / ch.gain : 1,
      );
      let off = 0;
      for (let e = 0; e < tot; e++) {
        for (let c = 0; c < par; c++) {
          const bits = paramBitWidths[c];
          const mask = masks[c];
          let rawVal = 0;
          if (bits === 8) {
            rawVal = view.getUint8(off);
            off += 1;
            if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
          } else if (bits === 16) {
            rawVal = view.getUint16(off, isLittleEndian);
            off += 2;
            if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
          } else if (bits === 24) {
            rawVal = isLittleEndian
              ? view.getUint8(off) | (view.getUint8(off + 1) << 8) | (view.getUint8(off + 2) << 16)
              : (view.getUint8(off) << 16) | (view.getUint8(off + 1) << 8) | view.getUint8(off + 2);
            off += 3;
            if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
          } else if (bits === 32) {
            rawVal = view.getUint32(off, isLittleEndian);
            off += 4;
            if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
          } else if (bits === 64) {
            let bigVal = view.getBigUint64(off, isLittleEndian);
            off += 8;
            if (mask !== null) bigVal &= mask;
            rawVal = Number(bigVal);
          }
          const [f1, f2] = channels[c].amplification;
          if (f1 > 0) {
            // ISAC FCS $PnE log-decade decoding: f2 * 10^(f1 * raw / R) (f2 defaults to 1 if 0)
            const f2Eff = f2 > 0 ? f2 : 1;
            columns[c][e] = f2Eff * Math.pow(10, (f1 * rawVal) / channels[c].range);
          } else {
            columns[c][e] = invGains[c] === 1 ? rawVal : rawVal * invGains[c];
          }
        }
      }
    } else if (dataType === 'A') {
      const asciiData = decodeAscii(bytes, absBeginData, absEndData);
      const allFixed = paramBitWidths.every((b) => b > 0);
      const trimmedAscii = asciiData.trim();
      const tokens = trimmedAscii.length > 0 ? trimmedAscii.split(/[\s,]+/) : [];
      const expectedValues = tot * par;
      if (tokens.length >= expectedValues) {
        let idx = 0;
        for (let e = 0; e < tot; e++) {
          for (let c = 0; c < par; c++) {
            columns[c][e] = Number.parseFloat(tokens[idx++]);
          }
        }
      } else if (allFixed) {
        const rowChars = paramBitWidths.reduce((a, b) => a + b, 0);
        const requiredChars = tot * rowChars;
        if (asciiData.length < requiredChars) {
          throw new Error(
            `Truncated FCS DATA segment (type A fixed-width): expected ${requiredChars} chars for ${tot} events, got ${asciiData.length}`,
          );
        }
        let pos = 0;
        for (let e = 0; e < tot; e++) {
          for (let c = 0; c < par; c++) {
            const w = paramBitWidths[c];
            columns[c][e] = Number.parseFloat(asciiData.slice(pos, pos + w).trim());
            pos += w;
          }
        }
      } else {
        throw new Error(
          `Truncated FCS DATA segment (type A): expected ${expectedValues} values for ${tot} events x ${par} channels, got ${tokens.length}`,
        );
      }
    }
  }

  // Parse spillover matrix if present ($SPILLOVER, $SPILL, or SPILL)
  let spillover: SpilloverMatrixData | undefined;
  const kwSpillover = getKeywordCI(keywords, '$SPILLOVER');
  const kwSpillDollar = getKeywordCI(keywords, '$SPILL');
  const kwSpillPlain = getKeywordCI(keywords, 'SPILL');
  if (kwSpillover) {
    spillover = parseSpilloverKeyword(kwSpillover, '$SPILLOVER');
  } else if (kwSpillDollar) {
    spillover = parseSpilloverKeyword(kwSpillDollar, '$SPILL');
  } else if (kwSpillPlain) {
    spillover = parseSpilloverKeyword(kwSpillPlain, 'SPILL');
  }

  const timestepRaw = getKeywordCI(keywords, '$TIMESTEP');
  const timestep =
    timestepRaw !== undefined && Number.isFinite(Number.parseFloat(timestepRaw))
      ? Number.parseFloat(timestepRaw)
      : undefined;

  const sampleName =
    getKeywordCI(keywords, '$FIL') ??
    getKeywordCI(keywords, '$SMNO') ??
    'Untitled.fcs';

  const modality = detectModality(keywords, channels);

  const dataset: FcsDataset = {
    version: versionStr,
    keywords,
    channels,
    columns,
    eventCount: tot,
    modality,
    spillover,
    byteOrder,
    dataType,
    delimiter,
    timestep,
    sampleName,
  };

  const nextDataRel = Number.parseInt(getKeywordCI(keywords, '$NEXTDATA') ?? '0', 10);
  return { dataset, nextDataRel: Number.isSafeInteger(nextDataRel) ? nextDataRel : 0 };
}

/**
 * Parse any FCS 2.0, 3.0, 3.1, or 3.2 binary buffer (including multi-dataset $NEXTDATA files).
 */
export function parseFcs(input: Uint8Array | ArrayBuffer): FcsDataset {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const visitedOffsets = new Set<number>();
  const datasets: FcsDataset[] = [];
  let currentOffset = 0;

  for (;;) {
    visitedOffsets.add(currentOffset);
    const { dataset, nextDataRel } = parseSingleFcsDataset(bytes, currentOffset);
    datasets.push(dataset);

    if (!(nextDataRel > 0)) break;
    const nextAbs = currentOffset + nextDataRel;
    if (nextAbs < 0 || nextAbs + 58 > bytes.length || visitedOffsets.has(nextAbs)) break;
    if (datasets.length >= MAX_FCS_DATASETS) {
      throw new Error(`FCS file exceeds maximum chained dataset limit (${MAX_FCS_DATASETS})`);
    }
    currentOffset = nextAbs;
  }

  const primary = datasets[0];
  if (datasets.length > 1) {
    primary.extraDatasets = datasets.slice(1);
  }
  return primary;
}

export interface WriteFcsOptions {
  version?: FcsVersion;
  dataType?: FcsDataType;
  byteOrder?: FcsByteOrder;
  delimiter?: string;
  /** Byte offset for $NEXTDATA relative to start of this dataset */
  nextDataOffset?: number;
}

export function formatFcsHeader(
  version: FcsVersion,
  textStart: number,
  textEnd: number,
  beginData: number,
  endData: number,
  beginAnalysis = 0,
  endAnalysis = 0,
): string {
  const pad8 = (n: number): string => String(n > 99_999_999 ? 0 : n).padStart(8, ' ');
  // Per FCS 3.1 §3.2.15, when DATA offsets exceed 99,999,999 bytes, BOTH header beginData and endData MUST be 0
  const dataExceedsHeader = beginData > 99_999_999 || endData > 99_999_999;
  const hdrBeginData = dataExceedsHeader ? 0 : beginData;
  const hdrEndData = dataExceedsHeader ? 0 : endData;
  const analysisExceedsHeader = beginAnalysis > 99_999_999 || endAnalysis > 99_999_999;
  const hdrBeginAnalysis = analysisExceedsHeader ? 0 : beginAnalysis;
  const hdrEndAnalysis = analysisExceedsHeader ? 0 : endAnalysis;
  return (
    version +
    '    ' +
    pad8(textStart) +
    pad8(textEnd) +
    pad8(hdrBeginData) +
    pad8(hdrEndData) +
    pad8(hdrBeginAnalysis) +
    pad8(hdrEndAnalysis)
  );
}

function serializeSingleFcs(dataset: FcsDataset, options: WriteFcsOptions = {}): Uint8Array {
  const version: FcsVersion = options.version ?? dataset.version ?? 'FCS3.1';
  const dataType: FcsDataType = options.dataType ?? dataset.dataType ?? 'F';
  const byteOrder: FcsByteOrder = options.byteOrder ?? dataset.byteOrder ?? 'LE';
  let delimiter = options.delimiter ?? dataset.delimiter ?? '/';
  if (delimiter.length !== 1 || delimiter.charCodeAt(0) === 0 || delimiter.charCodeAt(0) > 127) {
    throw new Error(`FCS delimiter must be a single ASCII character (1..127), got "${delimiter}"`);
  }

  const par = dataset.channels.length;
  const tot = dataset.eventCount;
  const isLittleEndian = byteOrder === 'LE';

  // Start from ALL existing keywords to ensure lossless preservation
  const kw: Record<string, string> = { ...dataset.keywords };

  // Helper to update/delete case-insensitively without leaving duplicate-case keys
  const deleteKw = (key: string) => {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(kw)) {
      if (existing.toUpperCase() === upper) {
        delete kw[existing];
      }
    }
  };
  const setKw = (key: string, val: string) => {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(kw)) {
      if (existing.toUpperCase() === upper && existing !== key) {
        delete kw[existing];
      }
    }
    kw[key] = val;
  };

  // Strip all stale $P{k}* parameter keywords for k > channels.length (prevents stale detector metadata after unmixing/subsetting)
  for (const key of Object.keys(kw)) {
    const match = /^\$P(\d+)/i.exec(key);
    if (match && Number.parseInt(match[1], 10) > par) {
      delete kw[key];
    }
  }

  // Always reset analysis offsets to 0 because writeFcs emits no ANALYSIS segment
  setKw('$BEGINANALYSIS', '0');
  setKw('$ENDANALYSIS', '0');
  setKw('$BEGINSTEXT', '0');
  setKw('$ENDSTEXT', '0');
  setKw('$DATATYPE', dataType);
  setKw('$MODE', getKeywordCI(kw, '$MODE') ?? 'L');
  setKw('$PAR', String(par));
  setKw('$TOT', String(tot));
  setKw('$NEXTDATA', String(options.nextDataOffset ?? 0));

  if (dataType === 'F' || dataType === 'D' || dataType === 'I') {
    if (dataType === 'I' && dataset.channels.every((c) => c.bits === 16)) {
      setKw('$BYTEORD', isLittleEndian ? '1,2' : '2,1');
    } else {
      setKw('$BYTEORD', isLittleEndian ? '1,2,3,4' : '4,3,2,1');
    }
  } else {
    setKw('$BYTEORD', '1,2,3,4');
  }

  if (dataset.timestep !== undefined && !getKeywordCI(kw, '$TIMESTEP')) {
    setKw('$TIMESTEP', String(dataset.timestep));
  }

  deleteKw('$SPILLOVER');
  deleteKw('$SPILL');
  deleteKw('SPILL');
  if (dataset.spillover) {
    const spillKey = dataset.spillover.sourceKeyword === '$SPILL' ? '$SPILL' : '$SPILLOVER';
    setKw(spillKey, formatSpilloverKeyword(dataset.spillover));
  }

  // Ensure parameter metadata keywords are strictly synchronized with dataset.channels (never retain stale $PnG/$PnE/$PnV/$PnD)
  const paramBytesPerVal: number[] = [];
  for (let i = 0; i < par; i++) {
    const ch = dataset.channels[i];
    const idx = i + 1;
    setKw(`$P${idx}N`, ch.name);
    if (ch.stain) {
      setKw(`$P${idx}S`, ch.stain);
    } else {
      deleteKw(`$P${idx}S`);
    }
    setKw(`$P${idx}R`, String(ch.range));
    const f1 = Number.isFinite(ch.amplification?.[0]) ? ch.amplification[0] : 0;
    const f2 = Number.isFinite(ch.amplification?.[1]) ? ch.amplification[1] : 0;
    setKw(`$P${idx}E`, `${f1},${f2}`);
    const gainVal = Number.isFinite(ch.gain) && ch.gain > 0 ? ch.gain : 1;
    setKw(`$P${idx}G`, String(gainVal));
    if (ch.voltage !== undefined && Number.isFinite(ch.voltage)) {
      setKw(`$P${idx}V`, String(ch.voltage));
    } else {
      deleteKw(`$P${idx}V`);
    }
    if (ch.display) {
      setKw(`$P${idx}D`, ch.display);
    } else {
      deleteKw(`$P${idx}D`);
    }
    if (ch.filter) {
      setKw(`$P${idx}F`, ch.filter);
    } else {
      deleteKw(`$P${idx}F`);
    }
    if (ch.excitationNm !== undefined && Number.isFinite(ch.excitationNm)) {
      if (!getKeywordCI(kw, `$P${idx}L`)) {
        setKw(`$P${idx}L`, String(ch.excitationNm));
      }
    } else {
      deleteKw(`$P${idx}L`);
    }

    if (dataType === 'F') {
      setKw(`$P${idx}B`, '32');
      paramBytesPerVal.push(4);
    } else if (dataType === 'D') {
      setKw(`$P${idx}B`, '64');
      paramBytesPerVal.push(8);
    } else if (dataType === 'I') {
      const b = SUPPORTED_INT_BIT_WIDTHS.has(ch.bits) ? ch.bits : 16;
      setKw(`$P${idx}B`, String(b));
      paramBytesPerVal.push(b / 8);
    } else {
      setKw(`$P${idx}B`, '*');
      paramBytesPerVal.push(0);
    }
  }

  // Build DATA buffer first so its exact byte length is known
  let dataBytes: Uint8Array;
  if (dataType === 'A') {
    const parts: string[] = [];
    for (let e = 0; e < tot; e++) {
      const row: string[] = [];
      for (let c = 0; c < par; c++) {
        row.push(String(Number(dataset.columns[c][e].toPrecision(7))));
      }
      parts.push(row.join(' '));
    }
    dataBytes = textEncoder.encode(parts.join('\n'));
  } else {
    const stride = paramBytesPerVal.reduce((a, b) => a + b, 0);
    dataBytes = new Uint8Array(tot * stride);
    const view = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.byteLength);
    const writeGains = dataset.channels.map((ch) =>
      ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? ch.gain : 1,
    );
    let off = 0;
    for (let e = 0; e < tot; e++) {
      for (let c = 0; c < par; c++) {
        const val = dataset.columns[c][e];
        const ch = dataset.channels[c];
        if (dataType === 'F') {
          const outVal = writeGains[c] === 1 ? val : val * writeGains[c];
          view.setFloat32(off, outVal, isLittleEndian);
          off += 4;
        } else if (dataType === 'D') {
          const outVal = writeGains[c] === 1 ? val : val * writeGains[c];
          view.setFloat64(off, outVal, isLittleEndian);
          off += 8;
        } else {
          const b = paramBytesPerVal[c];
          const [f1, f2] = ch.amplification;
          let rawCode: number;
          if (f1 > 0) {
            // Invert ISAC FCS $PnE log-decade scaling back to integer ADC code
            const f2Eff = f2 > 0 ? f2 : 1;
            const clamped = Math.max(f2Eff, val);
            rawCode = (Math.log10(clamped / f2Eff) * ch.range) / f1;
          } else {
            rawCode = writeGains[c] === 1 ? val : val * writeGains[c];
          }
          if (b === 8) {
            const maxCodeBig =
              f1 > 0 && ch.range > 0 && Number.isFinite(ch.range)
                ? BigInt(Math.max(1, Math.round(ch.range))) - 1n
                : 0xffffffffffffffffn;
            const cappedMaxBig = maxCodeBig > 0xffffffffffffffffn ? 0xffffffffffffffffn : maxCodeBig;
            let bigCode: bigint;
            if (!Number.isFinite(rawCode) || rawCode <= 0) {
              bigCode = 0n;
            } else if (rawCode >= 18446744073709551616) {
              bigCode = cappedMaxBig;
            } else {
              bigCode = BigInt(Math.round(rawCode));
              if (bigCode < 0n) bigCode = 0n;
              else if (bigCode > cappedMaxBig) bigCode = cappedMaxBig;
            }
            view.setBigUint64(off, bigCode, isLittleEndian);
          } else {
            const bitMax = b === 1 ? 0xff : b === 2 ? 0xffff : b === 3 ? 0xffffff : 0xffffffff;
            const maxCode = f1 > 0 && ch.range > 0 ? Math.min(bitMax, ch.range - 1) : bitMax;
            const uval = Number.isFinite(rawCode)
              ? Math.max(0, Math.min(maxCode, Math.round(rawCode)))
              : 0;
            if (b === 1) {
              view.setUint8(off, uval);
            } else if (b === 2) {
              view.setUint16(off, uval, isLittleEndian);
            } else if (b === 3) {
              if (isLittleEndian) {
                view.setUint8(off, uval & 0xff);
                view.setUint8(off + 1, (uval >>> 8) & 0xff);
                view.setUint8(off + 2, (uval >>> 16) & 0xff);
              } else {
                view.setUint8(off, (uval >>> 16) & 0xff);
                view.setUint8(off + 1, (uval >>> 8) & 0xff);
                view.setUint8(off + 2, uval & 0xff);
              }
            } else {
              view.setUint32(off, uval >>> 0, isLittleEndian);
            }
          }
          off += b;
        }
      }
    }
  }

  // Coerce empty keyword values "" to " " per FCS 3.1 §3.2.4 so // is never parsed as an escaped delimiter
  for (const key of Object.keys(kw)) {
    if (key.length === 0) {
      delete kw[key];
    } else if (kw[key] === '') {
      kw[key] = ' ';
    }
  }
  setKw('$BEGINDATA', '0');
  setKw('$ENDDATA', '0');

  // If delimiter was not explicitly requested and any serialized token starts with delimiter, pick a safe ASCII delimiter
  const allTokens = [...Object.keys(kw), ...Object.values(kw), '$BEGINDATA', '$ENDDATA'];
  if (options.delimiter === undefined && allTokens.some((s) => s.startsWith(delimiter))) {
    const candidates = ['/', '\x0c', '|', '\x1e', '\x1f', '!', '^', '~', '\\'];
    const completelyUnused = candidates.find((d) => allTokens.every((s) => !s.includes(d)));
    const safeStart =
      completelyUnused ?? candidates.find((d) => allTokens.every((s) => !s.startsWith(d)));
    if (safeStart) {
      delimiter = safeStart;
    }
  }

  const escapeStr = (s: string): string => s.replaceAll(delimiter, delimiter + delimiter);

  const textStart = 256;
  let beginData = 0;
  let endData = 0;
  let textEnd = textStart;
  let textBytes: Uint8Array = new Uint8Array(0);

  if (dataBytes.length === 0) {
    setKw('$BEGINDATA', '0');
    setKw('$ENDDATA', '0');
    let text = delimiter;
    for (const [k, v] of Object.entries(kw)) {
      const safeVal = v === '' ? ' ' : v;
      text += `${escapeStr(k)}${delimiter}${escapeStr(safeVal)}${delimiter}`;
    }
    textBytes = textEncoder.encode(text);
    textEnd = textStart + textBytes.length - 1;
  } else {
    // Converge $BEGINDATA / $ENDDATA and only break after textBytes is encoded using converged offsets
    for (let pass = 0; pass < 10; pass++) {
      setKw('$BEGINDATA', String(beginData));
      setKw('$ENDDATA', String(endData));
      let text = delimiter;
      for (const [k, v] of Object.entries(kw)) {
        const safeVal = v === '' ? ' ' : v;
        text += `${escapeStr(k)}${delimiter}${escapeStr(safeVal)}${delimiter}`;
      }
      // Encode TEXT segment as UTF-8 so Unicode marker labels (IFN-γ, TNF-α, µL) roundtrip losslessly
      textBytes = textEncoder.encode(text);
      textEnd = textStart + textBytes.length - 1;
      const nextBegin = textEnd + 1;
      const nextEnd = nextBegin + dataBytes.length - 1;
      if (nextBegin === beginData && nextEnd === endData) {
        break;
      }
      beginData = nextBegin;
      endData = nextEnd;
    }
  }

  const totalLen = dataBytes.length > 0 ? beginData + dataBytes.length : textEnd + 1;
  const out = new Uint8Array(totalLen);

  const headerStr = formatFcsHeader(version, textStart, textEnd, beginData, endData, 0, 0);
  const headerBytes = textEncoder.encode(headerStr);
  out.set(headerBytes, 0);
  out.fill(0x20, headerBytes.length, textStart);
  out.set(textBytes, textStart);
  if (dataBytes.length > 0) {
    out.set(dataBytes, beginData);
  }
  return out;
}

/**
 * Serialize one FcsDataset (or a chained multi-dataset FcsDataset with extraDatasets)
 * into a lossless binary FCS file.
 */
export function writeFcs(dataset: FcsDataset, options: WriteFcsOptions = {}): Uint8Array {
  if (!dataset.extraDatasets || dataset.extraDatasets.length === 0) {
    return serializeSingleFcs(dataset, options);
  }
  return writeMultiDatasetFcs([dataset, ...dataset.extraDatasets], options);
}

/**
 * Serialize multiple FcsDatasets chained via $NEXTDATA offsets (used for multi-dataset FCS & .lmd).
 */
export function writeMultiDatasetFcs(
  datasets: readonly FcsDataset[],
  options: WriteFcsOptions = {},
): Uint8Array {
  if (datasets.length === 0) {
    throw new Error('Cannot write empty multi-dataset FCS');
  }
  if (datasets.length === 1) {
    return serializeSingleFcs(datasets[0], options);
  }

  const chunks: Uint8Array[] = new Array(datasets.length);
  // Serialize from last to first so each chunk knows its exact byte size for $NEXTDATA
  for (let i = datasets.length - 1; i >= 0; i--) {
    const ds = datasets[i];
    const isLast = i === datasets.length - 1;
    if (isLast) {
      chunks[i] = serializeSingleFcs(ds, { ...options, nextDataOffset: 0 });
    } else {
      // Two passes because changing $NEXTDATA digit length can slightly shift chunk length
      let est = serializeSingleFcs(ds, { ...options, nextDataOffset: 1000 }).length;
      let chunk = serializeSingleFcs(ds, { ...options, nextDataOffset: est });
      for (let pass = 0; pass < 3 && chunk.length !== est; pass++) {
        est = chunk.length;
        chunk = serializeSingleFcs(ds, { ...options, nextDataOffset: est });
      }
      chunks[i] = chunk;
    }
  }

  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
