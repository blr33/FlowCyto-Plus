import { describe, expect, it } from 'vitest';
import {
  BUILTIN_FLUOROPHORES,
  BUILTIN_GATING_TEMPLATES,
  BUILTIN_INSTRUMENTS,
  BUILTIN_MARKERS,
  computeTheoreticalSpillover,
  findFluorophore,
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
  matchMarkerOntology,
  mergeFluorophorePacks,
  mergeGatingTemplates,
  parseCustomFluorophoresPack,
  parseCustomTemplatesPack,
} from '../src/index.js';

describe('@flowcyto/cyto-data', () => {
  describe('fluorophores and instrument presets', () => {
    it('includes all required conventional, spectral, and CyTOF instrument presets', () => {
      const ids = new Set(BUILTIN_INSTRUMENTS.map((i) => i.id));
      expect(ids.has('bd-lsrfortessa-5l')).toBe(true);
      expect(ids.has('bd-facsymphony-a5')).toBe(true);
      expect(ids.has('bd-facsymphony-a5-se')).toBe(true);
      expect(ids.has('miltenyi-macsquant-16')).toBe(true);
      expect(ids.has('thermo-attune-nxt')).toBe(true);
      expect(ids.has('beckman-cytoflex-lx')).toBe(true);
      expect(ids.has('cytek-aurora-5l')).toBe(true);
      expect(ids.has('sony-id7000')).toBe(true);
      expect(ids.has('standard-biotools-helios-cytof')).toBe(true);

      const a5Se = BUILTIN_INSTRUMENTS.find((i) => i.id === 'bd-facsymphony-a5-se')!;
      expect(a5Se.modality).toBe('spectral');
      expect(a5Se.detectors.length).toBeGreaterThanOrEqual(32);

      const attune = BUILTIN_INSTRUMENTS.find((i) => i.id === 'thermo-attune-nxt')!;
      expect(attune.detectors.length).toBeGreaterThanOrEqual(12);

      const macsquant = BUILTIN_INSTRUMENTS.find((i) => i.id === 'miltenyi-macsquant-16')!;
      expect(macsquant.detectors.length).toBeGreaterThanOrEqual(10);
    });

    it('finds fluorophores by id, name, or alias and merges custom packs', () => {
      expect(findFluorophore('FITC')?.id).toBe('FITC');
      expect(findFluorophore('Fluorescein')?.id).toBe('FITC');
      expect(findFluorophore('Brilliant Violet 421')?.id).toBe('BV421');
      expect(findFluorophore('Unstained AF')?.id).toBe('Autofluorescence');

      const custom = {
        ...BUILTIN_FLUOROPHORES[0],
        id: 'CustomDye550',
        name: 'Custom Dye 550',
        aliases: ['CD550'],
      };
      const merged = mergeFluorophorePacks([custom]);
      expect(merged.length).toBe(BUILTIN_FLUOROPHORES.length + 1);
      expect(findFluorophore('CD550', [custom])?.id).toBe('CustomDye550');
    });

    it('computes physically reasonable theoretical spillover matrix from spectra and detectors', () => {
      const fortessa = BUILTIN_INSTRUMENTS.find((i) => i.id === 'bd-lsrfortessa-5l')!;
      const fitc = findFluorophore('FITC')!;
      const pe = findFluorophore('PE')!;
      const apc = findFluorophore('APC')!;
      const bv421 = findFluorophore('BV421')!;

      const detFitc = fortessa.detectors.find((d) => d.name === 'FITC-A')!;
      const detPe = fortessa.detectors.find((d) => d.name === 'PE-A')!;
      const detApc = fortessa.detectors.find((d) => d.name === 'APC-A')!;
      const detBv421 = fortessa.detectors.find((d) => d.name === 'BV421-A')!;

      const res = computeTheoreticalSpillover(
        [fitc, pe, apc, bv421],
        [detFitc, detPe, detApc, detBv421],
      );

      expect(res.fluorophores).toEqual(['FITC', 'PE', 'APC', 'BV421']);
      expect(res.detectors).toEqual(['FITC-A', 'PE-A', 'APC-A', 'BV421-A']);
      // Diagonal entries equal 1.0
      for (let i = 0; i < 4; i++) {
        expect(res.matrix[i][i]).toBeCloseTo(1.0, 4);
      }
      // FITC should have near-zero spillover into APC (640nm red laser doesn't excite FITC)
      expect(res.matrix[0][2]).toBeLessThan(0.01);
      // BV421 (405nm) should have near-zero spillover into APC (640nm)
      expect(res.matrix[3][2]).toBeLessThan(0.01);

      // Rectangular spectral prediction against Aurora detectors
      const aurora = BUILTIN_INSTRUMENTS.find((i) => i.id === 'cytek-aurora-5l')!;
      const specRes = computeTheoreticalSpillover([fitc, apc], aurora.detectors);
      expect(specRes.matrix.length).toBe(2);
      expect(specRes.matrix[0].length).toBe(aurora.detectors.length);
      expect(Math.max(...specRes.matrix[0])).toBeCloseTo(1.0, 4);
      expect(Math.max(...specRes.matrix[1])).toBeCloseTo(1.0, 4);
    });
  });

  describe('marker ontologies and gating templates', () => {
    it('resolves canonical markers across conventional, spectral, and CyTOF aliases', () => {
      expect(BUILTIN_MARKERS.length).toBeGreaterThanOrEqual(20);
      expect(matchMarkerOntology('CD3-FITC')?.id).toBe('CD3');
      expect(matchMarkerOntology('Gd156Di')?.id).toBe('CD3');
      expect(matchMarkerOntology('Pt195Di')?.id).toBe('LiveDead');
      expect(matchMarkerOntology('Cisplatin')?.id).toBe('LiveDead');
      expect(matchMarkerOntology('CD197')?.id).toBe('CCR7');
      expect(matchMarkerOntology('   ')).toBeUndefined();
    });

    it('includes Spectral 12-Color and CFSE Proliferation template packs', () => {
      const ids = new Set(BUILTIN_GATING_TEMPLATES.map((t) => t.id));
      expect(ids.has('pbmc-10color-standard')).toBe(true);
      expect(ids.has('spectral-12color-immunophenotyping')).toBe(true);
      expect(ids.has('cfse-proliferation-tracking')).toBe(true);
      expect(ids.has('cytof-helios-lineage')).toBe(true);
      expect(ids.has('cell-cycle-dna')).toBe(true);
      expect(ids.has('multiplex-bead-panel')).toBe(true);
    });

    it('parses and validates custom templates.json and fluorophores.json packs', () => {
      const customTemplatesJson = JSON.stringify({
        templates: [
          {
            id: 'lab-treg-panel',
            name: 'Lab Treg Panel',
            version: '1.2.0',
            modality: 'conventional',
            description: 'Custom lab Treg workflow',
            recommendedTransform: 'logicle',
            steps: [
              {
                id: 'root_cells',
                name: 'Cells',
                parentId: null,
                xMarker: 'FSC-A',
                yMarker: 'SSC-A',
                gateType: 'polygon',
                description: 'Non-debris cells',
              },
              {
                id: 'tregs',
                name: 'CD25+ Tregs',
                parentId: 'root_cells',
                xMarker: 'CD4',
                yMarker: 'CD25',
                gateType: 'rectangle',
                description: 'CD4+ CD25hi',
              },
            ],
          },
        ],
      });

      const parsedTemplates = parseCustomTemplatesPack(customTemplatesJson);
      expect(parsedTemplates).toHaveLength(1);
      expect(parsedTemplates[0].id).toBe('lab-treg-panel');
      const mergedTemplates = mergeGatingTemplates(parsedTemplates);
      expect(mergedTemplates.some((t) => t.id === 'lab-treg-panel')).toBe(true);

      // Invalid parent reference rejected
      expect(() =>
        parseCustomTemplatesPack([
          {
            id: 'broken',
            name: 'Broken',
            modality: 'conventional',
            steps: [
              {
                id: 'a',
                name: 'A',
                parentId: 'nonexistent',
                xMarker: 'FSC-A',
                gateType: 'range',
              },
            ],
          },
        ]),
      ).toThrow(/unknown parentId/);

      // Valid custom fluorophore pack
      const customFluorJson = JSON.stringify({
        fluorophores: [
          {
            id: 'StarBright520',
            name: 'StarBright Blue 520',
            aliases: ['SBB520'],
            exMaxNm: 488,
            emMaxNm: 520,
            recommendedLaserNm: 488,
            colorHex: '#10b981',
            stainIndex: 'very-bright',
            emissionSpectrum: BUILTIN_FLUOROPHORES[0].emissionSpectrum,
            excitationSpectrum: BUILTIN_FLUOROPHORES[0].excitationSpectrum,
          },
        ],
      });
      const parsedFluors = parseCustomFluorophoresPack(customFluorJson);
      expect(parsedFluors).toHaveLength(1);
      expect(parsedFluors[0].id).toBe('StarBright520');

      // Wrong emissionSpectrum length rejected
      expect(() =>
        parseCustomFluorophoresPack([
          {
            id: 'BadFluor',
            name: 'Bad',
            exMaxNm: 488,
            emMaxNm: 520,
            recommendedLaserNm: 488,
            colorHex: '#fff',
            emissionSpectrum: [1, 0],
            excitationSpectrum: BUILTIN_FLUOROPHORES[0].excitationSpectrum,
          },
        ]),
      ).toThrow(/expected length 25/);
    });
  });

  describe('deterministic synthetic FCS fixtures', () => {
    it('generates byte-for-byte identical PBMC, Spectral, CyTOF, Cell Cycle, and Bead bundles', () => {
      const pbmc1 = generatePbmcStarterBundle(1500);
      const pbmc2 = generatePbmcStarterBundle(1500);
      expect(Object.keys(pbmc1.files)).toEqual(Object.keys(pbmc2.files));
      expect(Object.keys(pbmc1.files).length).toBe(12); // 2 samples + 1 FMO + 1 unstained + 8 single stains
      for (const k of Object.keys(pbmc1.files)) {
        expect(Buffer.compare(pbmc1.files[k], pbmc2.files[k])).toBe(0);
      }

      const spec1 = generateSpectralAuroraBundle(1000);
      const spec2 = generateSpectralAuroraBundle(1000);
      expect(Object.keys(spec1.files).length).toBe(6);
      for (const k of Object.keys(spec1.files)) {
        expect(Buffer.compare(spec1.files[k], spec2.files[k])).toBe(0);
      }

      const cytof1 = generateCytofFixture(1000);
      const cytof2 = generateCytofFixture(1000);
      expect(
        Buffer.compare(cytof1.files['CyTOF_Helios_PBMC.fcs'], cytof2.files['CyTOF_Helios_PBMC.fcs']),
      ).toBe(0);

      const cc1 = generateCellCycleAndProliferationFixture(1000);
      const cc2 = generateCellCycleAndProliferationFixture(1000);
      expect(
        Buffer.compare(cc1.files['CellCycle_PI_CFSE.fcs'], cc2.files['CellCycle_PI_CFSE.fcs']),
      ).toBe(0);

      const bead1 = generateMultiplexBeadFixture(1200);
      const bead2 = generateMultiplexBeadFixture(1200);
      expect(
        Buffer.compare(
          bead1.files['LEGENDplex_Cytokine_Beads.fcs'],
          bead2.files['LEGENDplex_Cytokine_Beads.fcs'],
        ),
      ).toBe(0);
    });
  });
});
