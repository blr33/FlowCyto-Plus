import {
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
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
});
