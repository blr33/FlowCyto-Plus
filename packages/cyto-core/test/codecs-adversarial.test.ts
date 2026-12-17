import { deflateRawSync } from 'node:zlib';
import { generatePbmcStarterBundle, generateSpectralAuroraBundle } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  crc32,
  createZipArchive,
  exportEventsCsv,
  exportPlotPdf,
  exportPlotSvg,
  exportStatsTable,
  extractZipArchive,
  inflateRaw,
  migrateWorkspace,
  parseAcsTocXml,
  parseCompensationMatrixText,
  parseFcs,
  parseFcsTextSegment,
  parseGatingMl,
  parseLmd,
  parseWorkspaceJson,
  parseWsp,
  parseXml,
  serializeWorkspaceJson,
  unmixSpectral,
  writeFcs,
  writeMultiDatasetFcs,
  writeWsp,
  getAttr,
  type FcsDataset,
  type GateNode,
  type PopulationStats,
} from '../src/index.js';

const enc = new TextEncoder();

function buildRawFcs(
  textBody: string,
  dataBytes: Uint8Array,
  opts: {
    version?: string;
    headerBeginData?: number;
    headerEndData?: number;
  } = {},
): Uint8Array {
  const version = opts.version ?? 'FCS3.1';
  const textBytes = enc.encode(textBody);
  const textStart = 58;
  const textEnd = textStart + textBytes.length - 1;
  const dataStart = opts.headerBeginData ?? textEnd + 1;
  const dataEnd = opts.headerEndData ?? (dataBytes.length > 0 ? dataStart + dataBytes.length - 1 : 0);
  const pad8 = (v: number) => String(v).padStart(8, ' ');
  const header = enc.encode(
    version + '    ' + pad8(textStart) + pad8(textEnd) + pad8(dataStart) + pad8(dataEnd) + pad8(0) + pad8(0),
  );
  const totalLen = Math.max(textEnd + 1, dataStart + dataBytes.length);
  const buf = new Uint8Array(totalLen);
  buf.set(header, 0);
  buf.set(textBytes, textStart);
  if (dataBytes.length > 0 && dataStart > 0 && dataStart + dataBytes.length <= buf.length) {
    buf.set(dataBytes, dataStart);
  }
  return buf;
}

function buildCustomZip(
  entries: Array<{
    name: string;
    rawData: Uint8Array;
    method?: number;
    uncompSizeOverride?: number;
    compSizeOverride?: number;
    crcOverride?: number;
    localUncompOverride?: number;
    localCompOverride?: number;
  }>,
  opts: {
    eocdEntryCountOverride?: number;
    eocdComment?: Uint8Array;
    eocdCommentLenOverride?: number;
    trailingJunk?: Uint8Array;
  } = {},
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const method = e.method ?? 0;
    const nameBytes = enc.encode(e.name);
    const payload = method === 8 ? new Uint8Array(deflateRawSync(e.rawData)) : e.rawData;
    const crc = e.crcOverride ?? crc32(e.rawData);
    const compSize = e.compSizeOverride ?? payload.length;
    const uncompSize = e.uncompSizeOverride ?? e.rawData.length;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, e.localCompOverride ?? compSize, true);
    lv.setUint32(22, e.localUncompOverride ?? uncompSize, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
  const comment = opts.eocdComment ?? new Uint8Array(0);
  const eocd = new Uint8Array(22 + comment.length);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, opts.eocdEntryCountOverride ?? entries.length, true);
  ev.setUint16(10, opts.eocdEntryCountOverride ?? entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);
  ev.setUint16(20, opts.eocdCommentLenOverride ?? comment.length, true);
  eocd.set(comment, 22);

  const junk = opts.trailingJunk ?? new Uint8Array(0);
  const out = new Uint8Array(centralOffset + centralSize + eocd.length + junk.length);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd, junk]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe('Codecs & Export Adversarial Regression Suite', () => {
  describe('FCS codec hardening (C-1, H-1, H-2, H-3, M-1..M-4, M-7, L-1)', () => {
    it('C-1 & L-1: writeFcs strips stale $P{k}* keywords, resets $PnG/$PnE/$PnV/$PnD, and zeros $BEGINANALYSIS/$ENDANALYSIS', () => {
      const ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: {
          $PAR: '6',
          $TOT: '3',
          $BEGINANALYSIS: '1234',
          $ENDANALYSIS: '5678',
          $P1N: 'OldDet1',
          $P1G: '10',
          $P1E: '4,0.1',
          $P1V: '550',
          $P1D: 'Logarithmic,4,1',
          $P2N: 'OldDet2',
          $P2G: '10',
          $P3N: 'StaleDet3',
          $P3G: '10',
          $P3V: '600',
          $P6N: 'StaleDet6',
          $P6S: 'StaleStain6',
        },
        channels: [
          {
            index: 1,
            name: 'Unmixed_CD3',
            stain: 'CD3',
            label: 'CD3 (Unmixed_CD3)',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
          {
            index: 2,
            name: 'Unmixed_CD4',
            stain: '',
            label: 'Unmixed_CD4',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [
          new Float32Array([1000, 5000, 25000]),
          new Float32Array([200, 8000, 15000]),
        ],
        eventCount: 3,
        modality: 'spectral',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'Unmixed.fcs',
      };

      const encoded = writeFcs(ds);
      const reparsed = parseFcs(encoded);

      // No 10x corruption from stale $P1G=10!
      expect(reparsed.columns[0][0]).toBeCloseTo(1000, 3);
      expect(reparsed.columns[0][2]).toBeCloseTo(25000, 3);
      expect(reparsed.columns[1][1]).toBeCloseTo(8000, 3);
      expect(reparsed.keywords.$P1G).toBe('1');
      expect(reparsed.keywords.$P1E).toBe('0,0');
      expect(reparsed.keywords.$P1V).toBeUndefined();
      expect(reparsed.keywords.$P1D).toBeUndefined();
      expect(reparsed.keywords.$P3N).toBeUndefined();
      expect(reparsed.keywords.$P3G).toBeUndefined();
      expect(reparsed.keywords.$P6N).toBeUndefined();
      expect(reparsed.keywords.$P6S).toBeUndefined();
      expect(reparsed.keywords.$BEGINANALYSIS).toBe('0');
      expect(reparsed.keywords.$ENDANALYSIS).toBe('0');

      // Also verify full spectral unmix -> writeFcs -> parseFcs roundtrip parity
      const specBundle = generateSpectralAuroraBundle(80);
      const specDs = parseFcs(specBundle.files['Spectral_Aurora_PBMC.fcs']);
      const detectors = specDs.channels.filter((c) => !c.isScatterOrTime).slice(0, 6).map((c) => c.name);
      const cleanModel = {
        id: 'test_unmix',
        name: 'Test Spectral Model',
        detectors,
        endmembers: ['MarkerA', 'MarkerB'],
        signatures: detectors.map((_, r) => [r < 3 ? 1 : 0.1, r >= 3 ? 1 : 0.1]),
        includeAutofluorescence: false,
        conditionNumber: 1.5,
        method: 'ols' as const,
      };
      const unmixed = unmixSpectral(specDs, cleanModel);
      const rt = parseFcs(writeFcs(unmixed.dataset));
      for (let c = 0; c < unmixed.dataset.channels.length; c++) {
        expect(rt.columns[c][0]).toBeCloseTo(unmixed.dataset.columns[c][0], 2);
        expect(rt.columns[c][10]).toBeCloseTo(unmixed.dataset.columns[c][10], 2);
      }
      // No stale $P{k}* beyond unmixed channel count
      for (const k of Object.keys(rt.keywords)) {
        const m = /^\$P(\d+)/i.exec(k);
        if (m) expect(Number.parseInt(m[1], 10)).toBeLessThanOrEqual(unmixed.dataset.channels.length);
      }
    });

    it('H-1: rejects oversized $PAR / $PAR*$TOT and truncated DATA before allocating Float32Arrays', () => {
      // Huge $TOT on tiny buffer should fail immediately without OOM
      const hugeTot = buildRawFcs(
        '/$PAR/10/$TOT/40000000/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/',
        new Uint8Array(16),
      );
      expect(() => parseFcs(hugeTot)).toThrow(/Truncated FCS DATA segment/i);

      // Exceeding MAX_FCS_CHANNELS (4096)
      const hugePar = buildRawFcs(
        '/$PAR/5000/$TOT/0/$DATATYPE/F/$BYTEORD/1,2,3,4/',
        new Uint8Array(0),
      );
      expect(() => parseFcs(hugePar)).toThrow(/maximum allowed channel count/i);

      // Exceeding MAX_FCS_VALUES (500_000_000)
      const hugeGrid = buildRawFcs(
        '/$PAR/1000/$TOT/1000000/$DATATYPE/F/$BYTEORD/1,2,3,4/',
        new Uint8Array(16),
      );
      expect(() => parseFcs(hugeGrid)).toThrow(/exceed maximum allowed value count/i);
    });

    it('M-1: rejects $BEGINDATA === 0 when $TOT > 0 instead of reading header as data', () => {
      const badStart = buildRawFcs(
        '/$PAR/1/$TOT/2/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/$BEGINDATA/0/$ENDDATA/0/',
        new Uint8Array(8),
        { headerBeginData: 0, headerEndData: 0 },
      );
      expect(() => parseFcs(badStart)).toThrow(/BEGINDATA must be > 0/i);
    });

    it('M-2: rejects $PnB <= 0 and unsupported bit-widths, and roundtrips 24-bit integers cleanly', () => {
      const zeroBits = buildRawFcs(
        '/$PAR/1/$TOT/1/$DATATYPE/I/$BYTEORD/1,2,3,4/$P1N/A/$P1B/0/$P1R/256/',
        new Uint8Array(4),
      );
      expect(() => parseFcs(zeroBits)).toThrow(/Invalid \$P1B/i);

      const oddBits = buildRawFcs(
        '/$PAR/1/$TOT/1/$DATATYPE/I/$BYTEORD/1,2,3,4/$P1N/A/$P1B/13/$P1R/4096/',
        new Uint8Array(4),
      );
      expect(() => parseFcs(oddBits)).toThrow(/Unsupported \$P1B/i);

      // 24-bit integer write -> parse roundtrip (both LE and BE)
      const int24Ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: {},
        channels: [
          {
            index: 1,
            name: 'FSC-A',
            stain: '',
            label: 'FSC-A',
            range: 16777216,
            bits: 24,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
        ],
        columns: [new Float32Array([0, 65536, 1234567, 16777215])],
        eventCount: 4,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'I',
        delimiter: '/',
        sampleName: 'Int24.fcs',
      };
      for (const byteOrder of ['LE', 'BE'] as const) {
        const bytes = writeFcs(int24Ds, { dataType: 'I', byteOrder });
        const parsed = parseFcs(bytes);
        expect(parsed.channels[0].bits).toBe(24);
        expect(parsed.keywords.$P1B).toBe('24');
        expect(Array.from(parsed.columns[0])).toEqual([0, 65536, 1234567, 16777215]);
      }
    });

    it('H-2: preserves $DATATYPE=I $PnB=64 values when $PnR = 2^32 + 1 using BigInt masking', () => {
      const data = new Uint8Array(16);
      const dv = new DataView(data.buffer);
      dv.setBigUint64(0, 123456789n, true);
      dv.setBigUint64(8, 5000000000n, true);

      const fcs = buildRawFcs(
        '/$PAR/1/$TOT/2/$DATATYPE/I/$BYTEORD/1,2,3,4/$P1N/A/$P1B/64/$P1R/4294967297/$P1E/0,0/',
        data,
      );
      const parsed = parseFcs(fcs);
      expect(parsed.columns[0][0]).toBeCloseTo(123456789, -2);
      expect(parsed.columns[0][1]).toBeGreaterThan(4_000_000_000);
    });

    it('H-3: handles $NEXTDATA iteratively without stack overflow and enforces dataset cap', () => {
      // Self-looping $NEXTDATA should terminate cleanly
      const selfLoop = buildRawFcs(
        '/$PAR/1/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/$NEXTDATA/0/',
        new Uint8Array(4),
      );
      expect(parseFcs(selfLoop).extraDatasets).toBeUndefined();

      // Build 1025 chained minimal datasets (exceeds MAX_FCS_DATASETS = 1024)
      const count = 1025;
      const single = writeFcs({
        version: 'FCS3.1',
        keywords: {},
        channels: [
          {
            index: 1,
            name: 'X',
            stain: '',
            label: 'X',
            range: 1000,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
        ],
        columns: [new Float32Array([1])],
        eventCount: 1,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'Chain.fcs',
      });
      // Create a 1025-element chain via writeMultiDatasetFcs? Even faster: construct identical-size chunks
      const sampleChunk = writeFcs(parseFcs(single), { nextDataOffset: 500 });
      const exactOffset = sampleChunk.length;
      const chunkWithNext = writeFcs(parseFcs(single), { nextDataOffset: exactOffset });
      expect(chunkWithNext.length).toBe(exactOffset);
      const lastChunk = writeFcs(parseFcs(single), { nextDataOffset: 0 });
      const chained = new Uint8Array(exactOffset * (count - 1) + lastChunk.length);
      for (let i = 0; i < count - 1; i++) {
        chained.set(chunkWithNext, i * exactOffset);
      }
      chained.set(lastChunk, (count - 1) * exactOffset);

      expect(() => parseFcs(chained)).toThrow(/maximum chained dataset limit/i);
    });

    it('M-3: $DATATYPE=A throws on truncated data and preserves NaN', () => {
      const truncAscii = buildRawFcs(
        '/$PAR/2/$TOT/3/$DATATYPE/A/$BYTEORD/1,2,3,4/$P1N/A/$P1B/*/$P2N/B/$P2B/*/',
        enc.encode('1 2 3'),
      );
      expect(() => parseFcs(truncAscii)).toThrow(/Truncated FCS DATA segment/i);

      const nanAscii = buildRawFcs(
        '/$PAR/2/$TOT/2/$DATATYPE/A/$BYTEORD/1,2,3,4/$P1N/A/$P1B/*/$P2N/B/$P2B/*/',
        enc.encode('10 NaN 20 30'),
      );
      const parsed = parseFcs(nanAscii);
      expect(parsed.columns[0][0]).toBe(10);
      expect(Number.isNaN(parsed.columns[1][0])).toBe(true);
      expect(parsed.columns[0][1]).toBe(20);
      expect(parsed.columns[1][1]).toBe(30);
    });

    it('M-4 & M-7: rejects unpaired TEXT keys and NUL delimiter consistently; ignores Object.prototype keys', () => {
      expect(() => parseFcsTextSegment(enc.encode('/$PAR/2/ORPHAN_KEY/'))).toThrow(/unpaired keyword/i);
      expect(() => parseFcsTextSegment(new Uint8Array([0, 65, 0, 66, 0]))).toThrow(/delimiter byte 0/i);

      const { keywords } = parseFcsTextSegment(enc.encode('/$PAR/1/$TOT/0/'));
      expect(Object.prototype.hasOwnProperty.call(keywords, 'toString')).toBe(false);
    });
  });

  describe('ACS / ZIP codec hardening (C-2, H-4, H-5, M-5, M-6)', () => {
    it('C-2: blocks DEFLATE ZIP bombs and untrusted uncompSize pre-allocation', () => {
      // 1 MiB of zeros compresses to ~1 KiB
      const zeros = new Uint8Array(1024 * 1024);
      const compressed = new Uint8Array(deflateRawSync(zeros));

      // Direct inflateRaw cap enforcement even with huge untrusted expectedSize
      expect(() => inflateRaw(compressed, 0xfffffffe, 65_536)).toThrow(/exceeds maximum allowed size/i);

      // ZIP with huge declared uncompSize (300 MiB > 256 MiB entry cap)
      const hugeDeclared = buildCustomZip([
        { name: 'bomb.bin', rawData: new Uint8Array([1, 2, 3]), method: 8, uncompSizeOverride: 300 * 1024 * 1024 },
      ]);
      expect(() => extractZipArchive(hugeDeclared)).toThrow(/exceeds maximum entry limit/i);

      // ZIP lying about uncompSize (claims 10 bytes, actually inflates to 1 MiB)
      const lyingBomb = buildCustomZip([
        { name: 'bomb.bin', rawData: zeros, method: 8, uncompSizeOverride: 10 },
      ]);
      expect(() => extractZipArchive(lyingBomb, { maxEntryBytes: 65_536 })).toThrow(/exceeds maximum allowed size/i);

      // Cumulative total uncompressed cap across multiple entries
      const multiZip = createZipArchive([
        { name: 'a.bin', data: new Uint8Array(5000) },
        { name: 'b.bin', data: new Uint8Array(5000) },
      ]);
      expect(() => extractZipArchive(multiZip, { maxTotalBytes: 8000 })).toThrow(/total uncompressed size exceeds/i);
    });

    it('H-4: rejects path traversal, drive prefixes, NUL bytes, duplicate entries, and uses null-prototype map', () => {
      for (const badName of ['../../evil.fcs', '/etc/passwd', '\\win\\file', 'C:\\evil.fcs', 'a\0b.fcs']) {
        const z = createZipArchive([{ name: badName, data: enc.encode('x') }]);
        expect(() => extractZipArchive(z)).toThrow(/Invalid ZIP entry name/i);
      }

      const dupZip = createZipArchive([
        { name: 'a.fcs', data: enc.encode('first') },
        { name: 'a.fcs', data: enc.encode('second') },
      ]);
      expect(() => extractZipArchive(dupZip)).toThrow(/Duplicate ZIP entry/i);

      const goodZip = createZipArchive([{ name: 'sample.fcs', data: enc.encode('ok') }]);
      const extracted = extractZipArchive(goodZip);
      expect(Object.getPrototypeOf(extracted)).toBeNull();
    });

    it('H-5 & M-5: rejects truncated compressed slices, ZIP64 sentinels, and invalid EOCD comment lengths', () => {
      // compSize extends past end of archive
      const truncated = buildCustomZip([
        { name: 'a.txt', rawData: enc.encode('hello'), compSizeOverride: 9999 },
      ]);
      expect(() => extractZipArchive(truncated)).toThrow(/Truncated ZIP entry/i);

      // ZIP64 sentinel in entry count
      const zip64Eocd = buildCustomZip(
        [{ name: 'a.txt', rawData: enc.encode('hi') }],
        { eocdEntryCountOverride: 0xffff },
      );
      expect(() => extractZipArchive(zip64Eocd)).toThrow(/ZIP64/i);

      // ZIP64 sentinel in central directory uncompSize
      const zip64Entry = buildCustomZip([
        { name: 'a.txt', rawData: enc.encode('hi'), uncompSizeOverride: 0xffffffff },
      ]);
      expect(() => extractZipArchive(zip64Entry)).toThrow(/ZIP64/i);

      // M-5: EOCD comment length does not match trailing bytes
      const badComment = buildCustomZip(
        [{ name: 'a.txt', rawData: enc.encode('hi') }],
        { trailingJunk: enc.encode('EXTRA') },
      );
      expect(() => extractZipArchive(badComment)).toThrow(/End of Central Directory not found/i);
    });

    it('M-6: parseAcsTocXml ignores XML comments and supports single-quoted attributes', () => {
      const toc = `<?xml version="1.0" encoding="UTF-8"?>
<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/">
  <!-- <toc:file toc:URI="file:///commented_out.fcs" toc:mimeType="application/vnd.isac.fcs"/> -->
  <toc:file toc:URI='file:///real_sample.fcs' toc:mimeType='application/vnd.isac.fcs' toc:description='Donor &#35;1'>
    <toc:associated toc:with='workspace.wsp' toc:relationship='gating'/>
  </toc:file>
</toc:TOC>`;
      const entries = parseAcsTocXml(toc);
      expect(entries).toHaveLength(1);
      expect(entries[0].uri).toBe('real_sample.fcs');
      expect(entries[0].description).toBe('Donor #1');
      expect(entries[0].associations).toEqual([{ with: 'workspace.wsp', relationship: 'gating' }]);
    });
  });

  describe('Export hardening (C-3, H-7, H-8)', () => {
    const bundle = generatePbmcStarterBundle(200);
    const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);

    it('C-3: sanitizes malicious gate.color and comparator.color to prevent SVG injection', () => {
      const evilGate: GateNode = {
        id: 'g_evil',
        name: 'Cells <script>alert(1)</script>',
        parentId: null,
        type: 'rectangle',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xMin: 0.2,
        xMax: 0.8,
        yMin: 0.2,
        yMax: 0.8,
        coordinateSpace: 'display',
        color: '" onload="alert(1)" fill="',
      };

      const svg = exportPlotSvg(ds, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        gates: [evilGate],
        comparator: {
          dataset: ds,
          color: 'red"><script>evil()</script><g stroke="',
        },
      });
      expect(svg).not.toContain('onload=');
      expect(svg).not.toContain('<script>');
      expect(svg).toContain('stroke="#2563eb"');
      expect(svg).toContain('stroke="#f97316"');
    });

    it('H-7: transforms raw-space gates to display space and resolves Comp-/stain channel names in SVG and PDF', () => {
      const rawGate: GateNode = {
        id: 'g_raw_cd3',
        name: 'CD3+ Raw',
        parentId: null,
        type: 'rectangle',
        xChannel: 'Comp-FITC-A',
        yChannel: 'FJComp-PE-A',
        xMin: 3000,
        xMax: 200000,
        yMin: 0,
        yMax: 150000,
        coordinateSpace: 'raw',
      };

      // Query yChannel by stain ('CD4') rather than raw detector name ('PE-A')
      const peStain = ds.channels.find((c) => c.name === 'PE-A')!.stain;
      const svg = exportPlotSvg(ds, {
        xChannel: 'FITC-A',
        yChannel: peStain || 'PE-A',
        gates: [rawGate],
      });
      // Must render the gate rect with non-zero width and height (not clamped to 0.0 x 0.0!)
      const gateRectMatch = /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"[^>]*fill-opacity="0\.10"/.exec(svg);
      expect(gateRectMatch).not.toBeNull();
      expect(Number.parseFloat(gateRectMatch![3])).toBeGreaterThan(20);
      expect(Number.parseFloat(gateRectMatch![4])).toBeGreaterThan(20);

      const pdfStr = new TextDecoder().decode(
        exportPlotPdf(ds, {
          xChannel: 'FITC-A',
          yChannel: peStain || 'PE-A',
          gates: [rawGate],
        }),
      );
      // PDF gate rectangle operator `x y w h re S` must have non-zero w and h
      const pdfRects = [...pdfStr.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re S/g)];
      // Last re S is the plot frame; there should be at least 2 (gate + frame) with positive dims
      expect(pdfRects.length).toBeGreaterThanOrEqual(2);
      const gateRect = pdfRects[0];
      expect(Number.parseFloat(gateRect[3])).toBeGreaterThan(20);
      expect(Number.parseFloat(gateRect[4])).toBeGreaterThan(20);
    });

    it('H-8: quotes CSV headers with commas and neutralizes formula injection without corrupting negative numbers', () => {
      const customDs: FcsDataset = {
        ...ds,
        eventCount: 2,
        channels: [
          { ...ds.channels[0], name: 'A,B' },
          { ...ds.channels[1], name: '=CMD|\'/C calc\'!A0' },
          { ...ds.channels[2], name: 'FITC-A' },
        ],
        columns: [
          new Float32Array([-125.5, 42.25]),
          new Float32Array([10, -0.5]),
          new Float32Array([-999, 500]),
        ],
      };

      const eventsCsv = exportEventsCsv(customDs);
      const lines = eventsCsv.trim().split('\n');
      expect(lines[0]).toBe('"A,B",\'=CMD|\'/C calc\'!A0,FITC-A');
      // Valid negative event values MUST NOT be prefixed with apostrophe
      expect(lines[1]).toBe('-125.5,10,-999');
      expect(lines[2]).toBe('42.25,-0.5,500');

      const stats: PopulationStats[] = [
        {
          gateId: '+gate1',
          gateName: '=SUM(A1:A5)',
          parentId: null,
          count: 10,
          pctParent: 50,
          pctTotal: 50,
          channels: {
            'FITC-A': {
              mean: -45.5,
              gMFI: 120.3,
              median: -12.1,
              sd: 10,
              rSD: 8.5,
              cv: 20,
              rCV: 15,
              p5: -80,
              p25: -30,
              p75: 20,
              p95: 90,
            },
          },
        },
      ];
      const statsCsv = exportStatsTable(stats, 'csv', '@evil_sample');
      const statLines = statsCsv.trim().split('\n');
      expect(statLines[1]).toContain("'@evil_sample,'+gate1,'=SUM(A1:A5)");
      expect(statLines[1]).toContain(',-45.5,120.3,-12.1,8.5');
    });
  });

  describe('XML, WSP, Gating-ML, Matrices, and LMD hardening (H-6, M-7..M-11, L-2)', () => {
    it('H-6 & M-7: xml.ts rejects mismatched/unclosed tags, bounds depth at 512, decodes numeric entities, handles DOCTYPE [...], and avoids prototype leaks', () => {
      expect(() => parseXml('<a></b>')).toThrow(/Mismatched closing tag/i);
      expect(() => parseXml('<a><b></a>')).toThrow(/Mismatched closing tag/i);
      expect(() => parseXml('<a><b></b>')).toThrow(/Unclosed XML tag/i);

      const deep = '<a>'.repeat(600) + '</a>'.repeat(600);
      expect(() => parseXml(deep)).toThrow(/nesting depth exceeds maximum/i);

      const docWithEntities = `<?xml version="1.0"?>
<!DOCTYPE root [
  <!ELEMENT root (#PCDATA)>
  <!ENTITY sample "hello">
]>
<root attr="&#65;&#x42;&amp;lt;">&#x3B3;-IFN &#38; &#181;L</root>`;
      const node = parseXml(docWithEntities);
      expect(getAttr(node, 'attr')).toBe('AB&lt;');
      expect(node.text).toBe('γ-IFN & µL');
      expect(getAttr(node, 'toString')).toBeUndefined();
      expect(getAttr(node, 'constructor')).toBeUndefined();
    });

    it('M-8: wsp.ts parses <CurlyQuad>, emits unique IDs on multi-quadrant <QuadrantGate>, rejects cyclic/missing <AndNode>, and preserves orphan gates in writeWsp', () => {
      const wspWithCurlyAndMultiQuad = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///S1.fcs" sampleID="1"/>
      <SampleNode name="S1.fcs" sampleID="1">
        <Subpopulations>
          <Population name="QuadGroup">
            <Gate gating:id="qg_wrap">
              <gating:QuadrantGate gating:id="qg_inner">
                <gating:divider gating:id="dx"><data-type:fcs-dimension data-type:name="FITC-A"/><gating:value>1000</gating:value></gating:divider>
                <gating:divider gating:id="dy"><data-type:fcs-dimension data-type:name="PE-A"/><gating:value>1000</gating:value></gating:divider>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="500"/><gating:position gating:divider_ref="dy" gating:location="2000"/></gating:Quadrant>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="2000"/><gating:position gating:divider_ref="dy" gating:location="2000"/></gating:Quadrant>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="2000"/><gating:position gating:divider_ref="dy" gating:location="500"/></gating:Quadrant>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="500"/><gating:position gating:divider_ref="dy" gating:location="500"/></gating:Quadrant>
              </gating:QuadrantGate>
            </Gate>
          </Population>
          <Population name="CurlyQ">
            <Gate gating:id="cq_1">
              <gating:CurlyQuad gating:id="cq_inner">
                <gating:divider gating:id="cdx"><data-type:fcs-dimension data-type:name="APC-A"/><gating:value>500</gating:value></gating:divider>
                <gating:divider gating:id="cdy"><data-type:fcs-dimension data-type:name="BV421-A"/><gating:value>500</gating:value></gating:divider>
                <gating:Quadrant data-type:region="Q2"/>
              </gating:CurlyQuad>
            </Gate>
          </Population>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;
      const parsed = parseWsp(wspWithCurlyAndMultiQuad);
      expect(parsed.gates).toHaveLength(5);
      const ids = parsed.gates.map((g) => g.id);
      expect(new Set(ids).size).toBe(5);
      expect(parsed.gates[4].name).toBe('CurlyQ');

      // Missing reference in <AndNode> must throw
      const missingRefWsp = `<?xml version="1.0"?><Workspace version="20.0"><SampleList><Sample><SampleNode name="S1" sampleID="1"><Subpopulations>
        <AndNode name="BadAnd"><Dependents><Dependent name="NonExistent"/></Dependents></AndNode>
      </Subpopulations></SampleNode></Sample></SampleList></Workspace>`;
      expect(() => parseWsp(missingRefWsp)).toThrow(/unknown gate/i);

      // Cyclic <AndNode> must throw
      const cyclicWsp = `<?xml version="1.0"?><Workspace version="20.0"><SampleList><Sample><SampleNode name="S1" sampleID="1"><Subpopulations>
        <AndNode id="b1" name="B1"><Dependents><Dependent ref="b2"/></Dependents></AndNode>
        <AndNode id="b2" name="B2"><Dependents><Dependent ref="b1"/></Dependents></AndNode>
      </Subpopulations></SampleNode></Sample></SampleList></Workspace>`;
      expect(() => parseWsp(cyclicWsp)).toThrow(/Cycle detected/i);

      // writeWsp preserves valid orphan gates (missing parentId) and rejects parent cycles
      const orphanGate: GateNode = {
        id: 'g_orphan',
        name: 'Orphan',
        parentId: 'missing_parent',
        type: 'range',
        xChannel: 'FSC-A',
        min: 0.2,
        max: 0.8,
        coordinateSpace: 'display',
      };
      const wspOut = writeWsp({ samples: [{ name: 'S1.fcs', gates: [orphanGate] }] });
      expect(parseWsp(wspOut).gates.map((g) => g.id)).toContain('g_orphan');

      const cyclicParents: GateNode[] = [
        { id: 'p1', name: 'P1', parentId: 'p2', type: 'range', xChannel: 'FSC-A', min: 0, max: 1 },
        { id: 'p2', name: 'P2', parentId: 'p1', type: 'range', xChannel: 'FSC-A', min: 0, max: 1 },
      ];
      expect(() => writeWsp({ samples: [{ name: 'S1.fcs', gates: cyclicParents }] })).toThrow(/cyclic/i);
    });

    it('M-9: gatingml.ts rejects <3-vertex polygons, NaN coords, invalid quadrant regions, and empty <EllipsoidGate/>', () => {
      const wrap = (inner: string) =>
        `<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">${inner}</gating:Gating-ML>`;

      expect(() =>
        parseGatingMl(wrap('<gating:PolygonGate gating:id="p0"/>')),
      ).toThrow(/at least 3 vertices/i);

      expect(() =>
        parseGatingMl(
          wrap(
            `<gating:PolygonGate gating:id="pnan">
              <gating:vertex><gating:coordinate data-type:value="NaN"/><gating:coordinate data-type:value="0"/></gating:vertex>
              <gating:vertex><gating:coordinate data-type:value="1"/><gating:coordinate data-type:value="0"/></gating:vertex>
              <gating:vertex><gating:coordinate data-type:value="0"/><gating:coordinate data-type:value="1"/></gating:vertex>
            </gating:PolygonGate>`,
          ),
        ),
      ).toThrow(/non-finite/i);

      expect(() =>
        parseGatingMl(wrap('<gating:EllipsoidGate gating:id="e0"/>')),
      ).toThrow(/Invalid EllipsoidGate/i);

      expect(() =>
        parseGatingMl(
          wrap(
            `<gating:QuadrantGate gating:id="qbad">
              <gating:divider gating:id="d1"><data-type:fcs-dimension data-type:name="X"/><gating:value>100</gating:value></gating:divider>
              <gating:divider gating:id="d2"><data-type:fcs-dimension data-type:name="Y"/><gating:value>100</gating:value></gating:divider>
              <gating:Quadrant gating:id="q1" data-type:region="Q9"/>
            </gating:QuadrantGate>`,
          ),
        ),
      ).toThrow(/invalid quadrant region/i);
    });

    it('M-10 & M-11: matrices.ts throws clean Error on empty/short .mtx and clamps singular conditionNumber to pass workspace Zod re-parse', () => {
      expect(() => parseCompensationMatrixText('', 'mtx')).toThrow(/Empty compensation matrix/i);
      expect(() => parseCompensationMatrixText('Name\n<\t>\n', 'mtx')).toThrow(/Invalid \.mtx/i);

      const singularCsv = 'Channel,A,B\nA,1,1\nB,1,1\n';
      const migrated = migrateWorkspace({ fileName: 'singular.csv', content: singularCsv });
      expect(migrated.warnings.length).toBeGreaterThan(0);
      expect(Number.isFinite(migrated.workspace.compensationMatrices[0].conditionNumber)).toBe(true);

      const json = serializeWorkspaceJson(migrated.workspace);
      const reparsed = parseWorkspaceJson(json);
      expect(reparsed.compensationMatrices[0].conditionNumber).toBeGreaterThan(0);
    });

    it('L-2: parseLmd prefers FCS 3.x float dataset over larger FCS 2.0 integer dataset', () => {
      const makeDs = (version: 'FCS2.0' | 'FCS3.0', dataType: 'I' | 'F', n: number): FcsDataset => ({
        version,
        keywords: {},
        channels: [
          {
            index: 1,
            name: 'FSC-A',
            stain: '',
            label: 'FSC-A',
            range: 65536,
            bits: dataType === 'I' ? 16 : 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
        ],
        columns: [Float32Array.from({ length: n }, (_, i) => i + 1)],
        eventCount: n,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType,
        delimiter: '/',
        sampleName: 'Test.lmd',
      });

      // FCS 3.0 float (5 events) followed by LARGER FCS 2.0 int (50 events)
      const fcs3Float = makeDs('FCS3.0', 'F', 5);
      const fcs2BigInt = makeDs('FCS2.0', 'I', 50);
      const lmdBytes = writeMultiDatasetFcs([fcs3Float, fcs2BigInt]);
      const parsed = parseLmd(lmdBytes);
      expect(parsed.primaryIndex).toBe(0);
      expect(parsed.primary.version).toBe('FCS3.0');
      expect(parsed.primary.dataType).toBe('F');
    });
  });
});
