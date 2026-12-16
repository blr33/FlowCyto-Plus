import { deflateRawSync } from 'node:zlib';
import {
  encodeSimpleFcs31,
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  buildAcsTocXml,
  crc32,
  detectModality,
  formatFcsHeader,
  parseAcs,
  parseFcs,
  parseLmd,
  writeAcs,
  writeFcs,
  writeLmd,
  type FcsDataset,
} from '../src/index.js';

describe('FCS 2.0/3.0/3.1/3.2, LMD, and ACS codecs', () => {
  it('losslessly roundtrips FCS 3.1 float32 LE & BE preserving all keywords, $SPILLOVER, and $TIMESTEP', () => {
    const bundle = generatePbmcStarterBundle(600);
    const rawBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const parsed = parseFcs(rawBytes);

    expect(parsed.version).toBe('FCS3.1');
    expect(parsed.eventCount).toBe(600);
    expect(parsed.channels.length).toBe(14);
    expect(parsed.modality).toBe('conventional');
    expect(parsed.timestep).toBeCloseTo(0.01, 6);
    expect(parsed.spillover).toBeDefined();
    expect(parsed.spillover!.channels.length).toBe(8);
    expect(parsed.columns[0]).toBeInstanceOf(Float32Array);

    // Inject custom vendor keywords containing the delimiter '/' to test doubled-delimiter escaping
    const augmented: FcsDataset = {
      ...parsed,
      keywords: {
        ...parsed.keywords,
        CUSTOM_PATH: 'lab/donor1/tube/A',
        $INST: 'NYGC/Core/Fortessa',
      },
    };

    // Roundtrip LE and BE
    for (const byteOrder of ['LE', 'BE'] as const) {
      const encoded = writeFcs(augmented, { version: 'FCS3.1', dataType: 'F', byteOrder });
      const re = parseFcs(encoded);
      expect(re.byteOrder).toBe(byteOrder);
      expect(re.eventCount).toBe(600);
      expect(re.keywords.CUSTOM_PATH).toBe('lab/donor1/tube/A');
      expect(re.keywords.$INST).toBe('NYGC/Core/Fortessa');
      expect(re.keywords.$FIL).toBe('PBMC_Healthy_Donor1.fcs');
      expect(re.timestep).toBeCloseTo(0.01, 6);
      expect(re.spillover!.matrix).toEqual(parsed.spillover!.matrix);
      for (let c = 0; c < parsed.channels.length; c++) {
        for (let e = 0; e < 25; e++) {
          expect(re.columns[c][e]).toBeCloseTo(parsed.columns[c][e], 3);
        }
      }
    }
  });

  it('supports FCS 2.0, 3.0, 3.2, D/I/A data types, and arbitrary TEXT delimiters', () => {
    const bundle = generatePbmcStarterBundle(200);
    const base = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);

    // FCS 3.2 float64 ('D') with '|' delimiter
    const fcs32D = writeFcs(base, {
      version: 'FCS3.2',
      dataType: 'D',
      byteOrder: 'BE',
      delimiter: '|',
    });
    const parsed32D = parseFcs(fcs32D);
    expect(parsed32D.version).toBe('FCS3.2');
    expect(parsed32D.dataType).toBe('D');
    expect(parsed32D.byteOrder).toBe('BE');
    expect(parsed32D.delimiter).toBe('|');
    expect(parsed32D.columns[0][10]).toBeCloseTo(base.columns[0][10], 2);

    // FCS 2.0 integer ('I') with form-feed delimiter '\x0c'
    const intDataset: FcsDataset = {
      ...base,
      eventCount: 50,
      columns: base.columns.map((col) => {
        const out = new Float32Array(50);
        for (let i = 0; i < 50; i++) out[i] = Math.max(0, Math.min(60000, Math.round(col[i] / 5)));
        return out;
      }),
      channels: base.channels.map((ch) => ({ ...ch, bits: 16, range: 65536 })),
    };
    const fcs20I = writeFcs(intDataset, {
      version: 'FCS2.0',
      dataType: 'I',
      byteOrder: 'LE',
      delimiter: '\x0c',
    });
    const parsed20I = parseFcs(fcs20I);
    expect(parsed20I.version).toBe('FCS2.0');
    expect(parsed20I.dataType).toBe('I');
    expect(parsed20I.delimiter).toBe('\x0c');
    for (let e = 0; e < 50; e++) {
      expect(parsed20I.columns[0][e]).toBe(intDataset.columns[0][e]);
    }

    // FCS 3.0 ASCII ('A')
    const fcs30A = writeFcs(intDataset, { version: 'FCS3.0', dataType: 'A' });
    const parsed30A = parseFcs(fcs30A);
    expect(parsed30A.version).toBe('FCS3.0');
    expect(parsed30A.dataType).toBe('A');
    expect(parsed30A.eventCount).toBe(50);
    expect(parsed30A.columns[0][15]).toBeCloseTo(intDataset.columns[0][15], 1);
  });

  it('auto-detects all 5 cytometry modalities accurately', () => {
    expect(parseFcs(generatePbmcStarterBundle(300).files['PBMC_Healthy_Donor1.fcs']).modality).toBe(
      'conventional',
    );
    expect(
      parseFcs(generateSpectralAuroraBundle(300).files['Spectral_Aurora_PBMC.fcs']).modality,
    ).toBe('spectral');
    expect(parseFcs(generateCytofFixture(300).files['CyTOF_Helios_PBMC.fcs']).modality).toBe(
      'cytof',
    );
    expect(
      parseFcs(generateCellCycleAndProliferationFixture(300).files['CellCycle_PI_CFSE.fcs'])
        .modality,
    ).toBe('cell_cycle');
    expect(
      parseFcs(generateMultiplexBeadFixture(300).files['LEGENDplex_Cytokine_Beads.fcs']).modality,
    ).toBe('bead');
  });

  it('roundtrips Beckman Coulter .lmd multi-dataset $NEXTDATA archives', () => {
    const bundle = generatePbmcStarterBundle(200);
    const ds1 = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const lmdBytes = writeLmd([ds1], { includeFcs20Header: true });
    const lmd = parseLmd(lmdBytes);

    expect(lmd.datasets).toHaveLength(2);
    expect(lmd.datasets[0].version).toBe('FCS2.0');
    expect(lmd.datasets[1].version).toBe('FCS3.0');
    expect(lmd.primaryIndex).toBe(1);
    expect(lmd.primary.eventCount).toBe(200);
    expect(lmd.primary.columns[0][25]).toBeCloseTo(ds1.columns[0][25], 2);
  });

  it('roundtrips ISAC Archival Cytometry Standard (.acs) ZIP + TOC.xml and validates CRC32', () => {
    const bundle = generatePbmcStarterBundle(150);
    const fcsBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const wsBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: '1.0.0' }));

    const acsBytes = writeAcs(
      {
        'PBMC_Healthy_Donor1.fcs': fcsBytes,
        'workspace.flowcyto.json': wsBytes,
      },
      { 'PBMC_Healthy_Donor1.fcs': 'Primary donor sample' },
    );

    const parsed = parseAcs(acsBytes);
    expect(parsed.tocEntries).toHaveLength(2);
    expect(parsed.tocEntries[0].description).toBe('Primary donor sample');
    expect(Buffer.compare(parsed.files['PBMC_Healthy_Donor1.fcs'], fcsBytes)).toBe(0);
    expect(Buffer.compare(parsed.files['workspace.flowcyto.json'], wsBytes)).toBe(0);

    // Flip a byte inside stored FCS payload to verify CRC32 integrity enforcement
    const corrupted = new Uint8Array(acsBytes);
    corrupted[Math.floor(corrupted.length / 2)] ^= 0xff;
    expect(() => parseAcs(corrupted)).toThrow(/CRC32 mismatch/);
  });

  it('correctly classifies Attune NxT and compensation beads as conventional (never CyTOF or multiplex bead)', () => {
    const baseChannels = parseFcs(generatePbmcStarterBundle(60).files['PBMC_Healthy_Donor1.fcs']).channels;

    expect(detectModality({ $CYT: 'Thermo Fisher Attune NxT', $FIL: 'Donor1.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'Attune NxT Acoustic Focusing', $FIL: 'Sample.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'BD LSRFortessa', $FIL: 'Comp_Beads_FITC.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'BD FACSymphony', $FIL: 'UltraComp_eBeads_PE.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'CyTOF XT', $FIL: 'MassCyto.fcs' }, baseChannels)).toBe('cytof');
    expect(detectModality({ $CYT: 'Fluidigm Helios', $FIL: 'MassCyto.fcs' }, baseChannels)).toBe('cytof');
    expect(detectModality({ $CYT: 'BD LSRFortessa', $FIL: 'BD_CBA_Cytokines.fcs' }, baseChannels)).toBe('bead');
  });

  it('preserves UTF-8 markers (IFN-γ, TNF-α, µL), $PnG gain scaling, integer $PnE log roundtrip, and >100MB offsets', () => {
    // 1. UTF-8 TEXT segment roundtrip
    const utf8Fcs = encodeSimpleFcs31({
      channels: [
        { name: 'FSC-A', stain: 'FSC-A', range: 262144, gain: 4 },
        { name: 'BV421-A', stain: 'IFN-γ', range: 262144, gain: 1 },
        { name: 'PE-A', stain: 'TNF-α', range: 262144, gain: 1 },
      ],
      columns: [
        new Float32Array([40000, 80000, 120000]),
        new Float32Array([100, 5000, 25000]),
        new Float32Array([200, 3000, 18000]),
      ],
      keywords: {
        $FIL: 'Cytokine_IFN-γ_TNF-α.fcs',
        $VOL: '50 µL',
      },
    });
    const parsedUtf8 = parseFcs(utf8Fcs);
    expect(parsedUtf8.channels[1].stain).toBe('IFN-γ');
    expect(parsedUtf8.channels[2].stain).toBe('TNF-α');
    expect(parsedUtf8.keywords.$VOL).toBe('50 µL');
    // $P1G=4 divides raw ADC counts [40000, 80000, 120000] by 4 -> [10000, 20000, 30000]
    expect(parsedUtf8.columns[0][0]).toBeCloseTo(10000, 2);
    expect(parsedUtf8.columns[0][1]).toBeCloseTo(20000, 2);
    expect(parsedUtf8.columns[0][2]).toBeCloseTo(30000, 2);

    // Roundtrip via writeFcs in F, D, and I data types
    for (const dt of ['F', 'D', 'I'] as const) {
      const rewritten = writeFcs(parsedUtf8, { dataType: dt, version: 'FCS3.1' });
      const re = parseFcs(rewritten);
      expect(re.channels[1].stain).toBe('IFN-γ');
      expect(re.channels[2].stain).toBe('TNF-α');
      expect(re.keywords.$VOL).toBe('50 µL');
      expect(re.columns[0][0]).toBeCloseTo(10000, 1);
      expect(re.columns[0][2]).toBeCloseTo(30000, 1);
    }

    // 2. Integer $PnE log-decade write/read roundtrip
    const logIntDs: FcsDataset = {
      version: 'FCS3.0',
      keywords: {
        $PAR: '2',
        $TOT: '3',
        $P1E: '0,0',
        $P2E: '4,0.1',
      },
      channels: [
        {
          index: 1,
          name: 'FSC',
          stain: 'FSC',
          label: 'FSC',
          range: 1024,
          bits: 16,
          amplification: [0, 0],
          gain: 2,
          isScatterOrTime: true,
        },
        {
          index: 2,
          name: 'FL1',
          stain: 'CD3',
          label: 'CD3 (FL1)',
          range: 1024,
          bits: 16,
          amplification: [4, 0.1],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [
        new Float32Array([250, 375, 500]), // * gain 2 -> raw ADC [500, 750, 1000]
        new Float32Array([0.1, 10.0, 0.1 * Math.pow(10, (4 * 768) / 1024)]),
      ],
      eventCount: 3,
      modality: 'conventional',
      byteOrder: 'BE',
      dataType: 'I',
      delimiter: '/',
      sampleName: 'LogInt.fcs',
    };
    const logIntBytes = writeFcs(logIntDs, { version: 'FCS3.0', dataType: 'I', byteOrder: 'BE' });
    const reLogInt = parseFcs(logIntBytes);
    expect(reLogInt.columns[0][0]).toBeCloseTo(250, 3);
    expect(reLogInt.columns[0][2]).toBeCloseTo(500, 3);
    expect(reLogInt.columns[1][0]).toBeCloseTo(0.1, 4);
    expect(reLogInt.columns[1][1]).toBeCloseTo(10.0, 3);
    expect(reLogInt.columns[1][2]).toBeCloseTo(100.0, 2);

    // 3. >100MB FCS 3.1 header offset rule (both header beginData and endData MUST be 0)
    const bigHeader = formatFcsHeader('FCS3.1', 256, 1200, 1201, 150_000_000);
    expect(bigHeader.slice(26, 34).trim()).toBe('0');
    expect(bigHeader.slice(34, 42).trim()).toBe('0');

    // Parsing an FCS file whose header uses 0 / 99999999 sentinels while $BEGINDATA/$ENDDATA hold exact offsets
    const zeroHdrBytes = new Uint8Array(utf8Fcs);
    const enc = new TextEncoder();
    zeroHdrBytes.set(enc.encode('       0       0'), 26);
    const parsedZeroHdr = parseFcs(zeroHdrBytes);
    expect(parsedZeroHdr.eventCount).toBe(3);
    expect(parsedZeroHdr.columns[1][2]).toBeCloseTo(25000, 1);

    const sentinelHdrBytes = new Uint8Array(utf8Fcs);
    sentinelHdrBytes.set(enc.encode('       099999999'), 26);
    const parsedSentinel = parseFcs(sentinelHdrBytes);
    expect(parsedSentinel.eventCount).toBe(3);
    expect(parsedSentinel.columns[2][2]).toBeCloseTo(18000, 1);
  });

  it('extracts Deflate-compressed (ZIP method 8) .acs archives with exact CRC32 verification', () => {
    const bundle = generatePbmcStarterBundle(120);
    const fcsBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({ schemaVersion: '1.0.0', notes: 'FlowCyto '.repeat(250) }),
    );
    const tocXml = buildAcsTocXml([
      { uri: 'PBMC_Healthy_Donor1.fcs', mimeType: 'application/vnd.isac.fcs' },
      { uri: 'workspace.flowcyto.json', mimeType: 'application/json' },
    ]);
    const tocBytes = new TextEncoder().encode(tocXml);

    // Build a genuine Deflate method-8 ZIP archive using node:zlib deflateRawSync
    const rawEntries = [
      { name: 'TOC.xml', data: tocBytes },
      { name: 'PBMC_Healthy_Donor1.fcs', data: fcsBytes },
      { name: 'workspace.flowcyto.json', data: jsonBytes },
    ];
    const enc = new TextEncoder();
    const localParts: Uint8Array[] = [];
    const centralParts: Uint8Array[] = [];
    let offset = 0;

    for (const entry of rawEntries) {
      const nameBytes = enc.encode(entry.name);
      const compressed = new Uint8Array(deflateRawSync(entry.data));
      const crc = crc32(entry.data);

      const local = new Uint8Array(30 + nameBytes.length + compressed.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 8, true); // Method 8 = Deflate!
      lv.setUint32(14, crc, true);
      lv.setUint32(18, compressed.length, true);
      lv.setUint32(22, entry.data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      local.set(nameBytes, 30);
      local.set(compressed, 30 + nameBytes.length);
      localParts.push(local);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 8, true); // Method 8 = Deflate!
      cv.setUint32(16, crc, true);
      cv.setUint32(20, compressed.length, true);
      cv.setUint32(24, entry.data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centralParts.push(central);
      offset += local.length;
    }

    const centralOffset = offset;
    const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, rawEntries.length, true);
    ev.setUint16(10, rawEntries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, centralOffset, true);

    const zipBuf = new Uint8Array(centralOffset + centralSize + 22);
    let pos = 0;
    for (const p of [...localParts, ...centralParts, eocd]) {
      zipBuf.set(p, pos);
      pos += p.length;
    }

    const parsed = parseAcs(zipBuf);
    expect(parsed.tocEntries).toHaveLength(2);
    expect(Buffer.compare(parsed.files['PBMC_Healthy_Donor1.fcs'], fcsBytes)).toBe(0);
    expect(Buffer.compare(parsed.files['workspace.flowcyto.json'], jsonBytes)).toBe(0);
  });
});
