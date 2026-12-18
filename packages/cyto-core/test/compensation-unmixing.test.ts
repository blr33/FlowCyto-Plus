import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
  PBMC_COMP_CHANNELS,
  PBMC_GROUND_TRUTH_SPILLOVER,
  SeededRng,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  buildCompensationMatrix,
  computeSpilloverFromControls,
  computeSpilloverSpreadingMatrix,
  createNnlsScratch,
  extractSpectralSignatures,
  invertMatrix,
  matrixConditionNumber,
  parseFcs,
  solveNnlsFromGram,
  unmixSpectral,
  writeFcs,
  type FcsDataset,
} from '../src/index.js';

describe('Fluorescence compensation and full-spectrum OLS/NNLS unmixing', () => {
  it('recovers the 8x8 ground-truth PBMC spillover matrix with < 0.015 MAE and orthogonalizes controls', () => {
    const bundle = generatePbmcStarterBundle(3000);
    const unstained = parseFcs(bundle.files['Unstained_Control.fcs']);
    const singleStains: Record<string, FcsDataset> = {};
    for (const ch of PBMC_COMP_CHANNELS) {
      const safe = ch.replace(/[^a-zA-Z0-9]/g, '');
      singleStains[ch] = parseFcs(bundle.files[`Comp_${safe}.fcs`]);
    }

    const comp = computeSpilloverFromControls({
      unstained,
      singleStains,
      channels: PBMC_COMP_CHANNELS,
    });

    expect(comp.channels).toEqual(PBMC_COMP_CHANNELS);
    expect(comp.conditionNumber).toBeGreaterThan(1);
    expect(comp.conditionNumber).toBeLessThan(10);

    // Compare estimated matrix against PBMC_GROUND_TRUTH_SPILLOVER
    let absErrSum = 0;
    let totalEntries = 0;
    for (let r = 0; r < 8; r++) {
      expect(comp.spillover[r][r]).toBeCloseTo(1.0, 6);
      for (let c = 0; c < 8; c++) {
        const err = Math.abs(comp.spillover[r][c] - PBMC_GROUND_TRUTH_SPILLOVER[r][c]);
        expect(err).toBeLessThan(0.02);
        absErrSum += err;
        totalEntries++;
      }
    }
    const mae = absErrSum / totalEntries;
    expect(mae).toBeLessThan(0.005);

    // Compensate FITC single-stain control -> spillover into PE-A should collapse to near zero
    const compFitc = applyCompensation(singleStains['FITC-A'], comp);
    const fitcIdx = compFitc.channels.findIndex((c) => c.name === 'FITC-A');
    const peIdx = compFitc.channels.findIndex((c) => c.name === 'PE-A');
    let pePosSum = 0;
    let pePosCount = 0;
    for (let e = 0; e < compFitc.eventCount; e++) {
      if (compFitc.columns[fitcIdx][e] > 20000) {
        pePosSum += compFitc.columns[peIdx][e];
        pePosCount++;
      }
    }
    expect(pePosCount).toBeGreaterThan(200);
    // Uncompensated PE median in FITC+ events was ~0.14 * 48000 = 6720; after comp should be near 0 (< 200)
    expect(Math.abs(pePosSum / pePosCount)).toBeLessThan(200);

    // Spillover Spreading Matrix (SSM)
    const ssm = computeSpilloverSpreadingMatrix(singleStains, comp);
    expect(ssm.length).toBe(8);
    for (let i = 0; i < 8; i++) expect(ssm[i][i]).toBe(0);
  });

  it('extracts 16-detector spectral signatures + autofluorescence and unmixes via OLS and Lawson-Hanson NNLS', () => {
    const bundle = generateSpectralAuroraBundle(2000);
    const gt = bundle.groundTruth!.spectralSignatures!;
    const sample = parseFcs(bundle.files['Spectral_Aurora_PBMC.fcs']);
    const unstained = parseFcs(bundle.files['Spectral_Unstained.fcs']);
    const singleStains: Record<string, FcsDataset> = {
      BV421: parseFcs(bundle.files['Spectral_Ref_BV421.fcs']),
      FITC: parseFcs(bundle.files['Spectral_Ref_FITC.fcs']),
      PE: parseFcs(bundle.files['Spectral_Ref_PE.fcs']),
      APC: parseFcs(bundle.files['Spectral_Ref_APC.fcs']),
    };

    const model = extractSpectralSignatures({
      unstained,
      singleStains,
      detectors: gt.detectors,
      includeAutofluorescence: true,
    });

    expect(model.endmembers).toEqual(['BV421', 'FITC', 'PE', 'APC', 'Autofluorescence']);
    expect(model.conditionNumber).toBeLessThan(25);

    // Check extracted signatures match ground-truth signatures tightly
    let errSum = 0;
    let count = 0;
    for (let d = 0; d < gt.detectors.length; d++) {
      for (let f = 0; f < gt.fluorophores.length; f++) {
        const diff = Math.abs(model.signatures[d][f] - gt.matrix[d][f]);
        errSum += diff;
        count++;
      }
    }
    expect(errSum / count).toBeLessThan(0.025);

    // Run OLS unmixing
    const ols = unmixSpectral(sample, model, 'ols');
    expect(ols.dataset.channels.some((c) => c.name === 'Autofluorescence')).toBe(true);
    expect(ols.dataset.channels.some((c) => c.name === 'FITC')).toBe(true);
    expect(ols.meanRmsResidual).toBeLessThan(80);

    // Run Lawson-Hanson NNLS unmixing
    const nnls = unmixSpectral(sample, model, 'nnls');
    expect(nnls.meanRmsResidual).toBeLessThan(90);

    // Verify strict non-negativity of all NNLS unmixed endmember columns
    for (const endmember of model.endmembers) {
      const idx = nnls.dataset.channels.findIndex((c) => c.name === endmember);
      const col = nnls.dataset.columns[idx];
      for (let e = 0; e < col.length; e++) {
        expect(col[e]).toBeGreaterThanOrEqual(0);
      }
    }

    // Verify Autofluorescence mean abundance matches synthetic mean (~1400)
    const afIdx = ols.dataset.channels.findIndex((c) => c.name === 'Autofluorescence');
    let afMean = 0;
    for (let e = 0; e < ols.dataset.eventCount; e++) afMean += ols.dataset.columns[afIdx][e];
    afMean /= ols.dataset.eventCount;
    expect(afMean).toBeGreaterThan(1000);
    expect(afMean).toBeLessThan(1800);

    // Run Poisson-weighted WLS unmixing
    const wls = unmixSpectral(sample, model, 'wls');
    expect(wls.method).toBe('wls');
    expect(wls.dataset.keywords.FLOWCYTO_UNMIX_METHOD).toBe('wls');
    expect(wls.meanRmsResidual).toBeLessThan(90);
    const wlsAfIdx = wls.dataset.channels.findIndex((c) => c.name === 'Autofluorescence');
    let wlsAfMean = 0;
    for (let e = 0; e < wls.dataset.eventCount; e++) wlsAfMean += wls.dataset.columns[wlsAfIdx][e];
    wlsAfMean /= wls.dataset.eventCount;
    expect(wlsAfMean).toBeGreaterThan(1000);
    expect(wlsAfMean).toBeLessThan(1800);

    // Verify preallocated NNLS scratch matches fresh NNLS exactly
    const G = [new Float64Array([4, 1]), new Float64Array([1, 3])];
    const c = new Float64Array([5, -2]);
    const x1 = new Float64Array(2);
    const x2 = new Float64Array(2);
    solveNnlsFromGram(G, c, x1);
    solveNnlsFromGram(G, c, x2, createNnlsScratch(2));
    expect(x2[0]).toBeCloseTo(x1[0], 10);
    expect(x2[1]).toBe(0);
  });

  it('prevents double-compensation on export/re-import and resists single bright aggregate outliers in controls', () => {
    const bundle = generatePbmcStarterBundle(2000);
    const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    expect(raw.spillover).toBeDefined();

    // Double-compensation prevention
    const compDs = applyCompensation(raw, raw.spillover!);
    expect(compDs.spillover).toBeUndefined();
    expect(compDs.keywords.$SPILLOVER).toBeUndefined();
    expect(compDs.keywords.$SPILL).toBeUndefined();
    expect(compDs.keywords.SPILL).toBeUndefined();
    expect(compDs.keywords.FLOWCYTO_COMPENSATED).toBe('true');
    expect(compDs.keywords.FLOWCYTO_APPLIED_SPILLOVER).toBeDefined();

    const exported = writeFcs(compDs, { version: 'FCS3.1' });
    const reopened = parseFcs(exported);
    expect(reopened.spillover).toBeUndefined();
    expect(reopened.keywords.$SPILLOVER).toBeUndefined();
    expect(reopened.keywords.FLOWCYTO_COMPENSATED).toBe('true');

    // Inject extreme bright aggregate outliers (2,500,000) into single-stain controls
    const unstained = parseFcs(bundle.files['Unstained_Control.fcs']);
    const singleStains: Record<string, FcsDataset> = {};
    for (const ch of PBMC_COMP_CHANNELS) {
      const safe = ch.replace(/[^a-zA-Z0-9]/g, '');
      const ctrl = parseFcs(bundle.files[`Comp_${safe}.fcs`]);
      const cols = ctrl.columns.map((col) => Float32Array.from(col));
      const pIdx = ctrl.channels.findIndex((c) => c.name === ch);
      // Spike 3 extreme bright aggregate events that would destroy linear unclipped Otsu
      cols[pIdx][0] = 2_500_000;
      cols[pIdx][1] = 3_000_000;
      cols[pIdx][2] = 4_000_000;
      singleStains[ch] = { ...ctrl, columns: cols };
    }

    const comp = computeSpilloverFromControls({
      unstained,
      singleStains,
      channels: PBMC_COMP_CHANNELS,
    });
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        expect(Math.abs(comp.spillover[r][c] - PBMC_GROUND_TRUTH_SPILLOVER[r][c])).toBeLessThan(0.025);
      }
    }
  });

  it('P0/P1 regressions: uses universal unstained on unimodal positive controls, guards SSM deltaF<=0, removes WLS Neyman bias, prevents NNLS cycling, and enforces scale-aware matrix validation', () => {
    const rng = new SeededRng(20261218);
    const makeSimpleDs = (
      names: string[],
      cols: Float32Array[],
      sampleName = 'Ctrl.fcs',
    ): FcsDataset => ({
      version: 'FCS3.1',
      keywords: { $PAR: String(names.length), $TOT: String(cols[0].length) },
      channels: names.map((name, i) => ({
        index: i + 1,
        name,
        stain: name,
        label: name,
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      })),
      columns: cols,
      eventCount: cols[0].length,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName,
    });

    // 1. P0-1: Unimodal 100%-positive single-stain controls MUST use universal unstained (not 50/50 Otsu within the positive peak!)
    const n = 1000;
    const unstained = makeSimpleDs(
      ['FITC-A', 'PE-A'],
      [
        Float32Array.from({ length: n }, () => rng.normal(200, 30)),
        Float32Array.from({ length: n }, () => rng.normal(180, 30)),
      ],
      'Unstained.fcs',
    );
    // 100% positive FITC tube: primary ~ 50,000, spillover into PE = 0.25 -> PE ~ 180 + 0.25 * (FITC - 200)
    const fitcMain = Float32Array.from({ length: n }, () => rng.normal(50000, 3000));
    const fitcPe = Float32Array.from(
      { length: n },
      (_, i) => 180 + 0.25 * (fitcMain[i] - 200) + rng.normal(0, 600),
    );
    const fitcOnlyPos = makeSimpleDs(['FITC-A', 'PE-A'], [fitcMain, fitcPe], 'FITC_OnlyPos.fcs');

    const peMain = Float32Array.from({ length: n }, () => rng.normal(40000, 2500));
    const peFitc = Float32Array.from(
      { length: n },
      (_, i) => 200 + 0.08 * (peMain[i] - 180) + rng.normal(0, 500),
    );
    const peOnlyPos = makeSimpleDs(['FITC-A', 'PE-A'], [peFitc, peMain], 'PE_OnlyPos.fcs');

    const compUnimodal = computeSpilloverFromControls({
      unstained,
      singleStains: { 'FITC-A': fitcOnlyPos, 'PE-A': peOnlyPos },
      channels: ['FITC-A', 'PE-A'],
    });
    expect(compUnimodal.spillover[0][1]).toBeCloseTo(0.25, 2);
    expect(compUnimodal.spillover[1][0]).toBeCloseTo(0.08, 2);

    // 2. P0-2: SSM leaves row 0 when deltaF <= 0 (never clamps to 1!) and supports universal unstained on unimodal positive controls
    const dimFailedCtrl = makeSimpleDs(
      ['FITC-A', 'PE-A'],
      [
        Float32Array.from({ length: n }, () => 150), // constant/dimmer than unstained -> deltaF <= 0
        Float32Array.from({ length: n }, () => rng.normal(180, 800)), // huge noise that would blow up if divided by sqrt(1)
      ],
      'Failed.fcs',
    );
    const ssmFailed = computeSpilloverSpreadingMatrix(
      { 'FITC-A': dimFailedCtrl, 'PE-A': peOnlyPos },
      compUnimodal,
      { unstained },
    );
    expect(ssmFailed[0][1]).toBe(0); // Must be 0, NOT ~800 from clamping deltaF to 1!
    // Unimodal positive PE control with universal unstained produces genuine non-zero spreading into FITC
    expect(ssmFailed[1][0]).toBeGreaterThan(1.0);
    expect(ssmFailed[1][0]).toBeLessThan(10.0);

    // 3. P0-3: Two-step Poisson-Gaussian WLS eliminates Neyman chi^2 downward bias on dim/moderate signals & stays accurate at bright 2e6 scale
    const D = 16;
    const F = 2;
    const detectors = Array.from({ length: D }, (_, d) => `D${d + 1}`);
    const signatures: number[][] = Array.from({ length: D }, (_, d) => [
      Math.exp(-0.5 * ((d - 4) / 2.2) ** 2),
      Math.exp(-0.5 * ((d - 10) / 2.2) ** 2),
    ]);
    const wlsModel = {
      id: 'wls_bias_test',
      name: 'WLS Bias Test',
      detectors,
      endmembers: ['F1', 'F2'],
      signatures,
      includeAutofluorescence: false,
      conditionNumber: matrixConditionNumber(signatures),
      method: 'wls' as const,
    };
    const nMc = 4000;
    const trueAbund = [500, 300];
    const detCols = Array.from({ length: D }, () => new Float32Array(nMc));
    for (let e = 0; e < nMc; e++) {
      for (let d = 0; d < D; d++) {
        const mu = signatures[d][0] * trueAbund[0] + signatures[d][1] * trueAbund[1];
        const sd = Math.sqrt(400 + mu); // exact Poisson-Gaussian noise variance
        detCols[d][e] = mu + rng.normal(0, sd);
      }
    }
    const mcDs = makeSimpleDs(detectors, detCols, 'MC_Poisson.fcs');
    const wlsRes = unmixSpectral(mcDs, wlsModel, 'wls');
    let meanF1 = 0;
    let meanF2 = 0;
    for (let e = 0; e < nMc; e++) {
      meanF1 += wlsRes.dataset.columns[0][e];
      meanF2 += wlsRes.dataset.columns[1][e];
    }
    meanF1 /= nMc;
    meanF2 /= nMc;
    // Unbiased within < 3% (old |y_d| weighting had 15-35% systematic downward bias!)
    expect(Math.abs(meanF1 - trueAbund[0]) / trueAbund[0]).toBeLessThan(0.03);
    expect(Math.abs(meanF2 - trueAbund[1]) / trueAbund[1]).toBeLessThan(0.03);

    // Bright 2e6 event WLS must remain exact without over-regularization from tiny raw weights
    const brightCols = Array.from({ length: D }, (_, d) =>
      new Float32Array([signatures[d][0] * 2_000_000 + signatures[d][1] * 1_500_000]),
    );
    const brightWls = unmixSpectral(makeSimpleDs(detectors, brightCols, 'Bright.fcs'), wlsModel, 'wls');
    expect(brightWls.dataset.columns[0][0]).toBeCloseTo(2_000_000, -1);
    expect(brightWls.dataset.columns[1][0]).toBeCloseTo(1_500_000, -1);

    // 4. P0-4: Lawson-Hanson NNLS handles bright 1e6 signals and collinear active-set edge cases without cycling or starving variables
    // Collinear columns 0 & 1 where adding 0 then 1 hits collinearity, while col 2 is strongly positive
    const Gcollinear = [
      new Float64Array([1, 1, 0]),
      new Float64Array([1, 1, 0]),
      new Float64Array([0, 0, 2]),
    ];
    const cBright = new Float64Array([1e6, 1e6 + 1e-3, 4e6]);
    const xNnls = new Float64Array(3);
    solveNnlsFromGram(Gcollinear, cBright, xNnls, createNnlsScratch(3));
    expect(xNnls[0]).toBeGreaterThanOrEqual(0);
    expect(xNnls[1]).toBeGreaterThanOrEqual(0);
    expect(xNnls[0] + xNnls[1]).toBeCloseTo(1e6, -1);
    expect(xNnls[2]).toBeCloseTo(2e6, -1); // Variable 2 MUST NOT be starved by active-set cycling on (0, 1)!

    // 5. P1-3: Scale-aware invertMatrix & matrixConditionNumber + singular/underdetermined validation + applyCompensation inverse verification
    expect(matrixConditionNumber([[1e-8, 0], [0, 1e-8]])).toBeCloseTo(1, 8);
    expect(matrixConditionNumber([[1e8, 1e8], [1e8, 1e8]])).toBe(Infinity);
    expect(matrixConditionNumber([[1, 0, 0], [0, 1, 0]])).toBe(Infinity); // underdetermined (rows < cols)
    const invSmall = invertMatrix([[1e-8, 0], [0, 1e-8]]);
    expect(invSmall[0][0]).toBeCloseTo(1e8, 0);

    // Underdetermined F > D and duplicate endmembers rejected
    expect(() =>
      unmixSpectral(mcDs, {
        ...wlsModel,
        detectors: ['D1'],
        endmembers: ['F1', 'F2'],
        signatures: [[1, 0.5]],
      }),
    ).toThrow(/underdetermined/i);
    expect(() =>
      extractSpectralSignatures({
        unstained: makeSimpleDs(['D1', 'D2'], [new Float32Array(50).fill(50), new Float32Array(50).fill(50)]),
        singleStains: {
          Autofluorescence: makeSimpleDs(['D1', 'D2'], [new Float32Array(50).fill(1000), new Float32Array(50).fill(200)]),
        },
        detectors: ['D1', 'D2'],
        includeAutofluorescence: true,
      }),
    ).toThrow(/duplicate endmember/i);

    // applyCompensation rejects migrated singular matrix carrying a fake identity inverse
    expect(() =>
      applyCompensation(unstained, {
        id: 'bad_migrated',
        name: 'Singular Placeholder',
        channels: ['FITC-A', 'PE-A'],
        spillover: [
          [1, 1],
          [1, 1],
        ],
        inverse: [
          [1, 0],
          [0, 1],
        ],
        conditionNumber: 1e12,
      }),
    ).toThrow(/singular/i);

    // applyCompensation resolves legacy 1-based numeric channel indices ("1", "2") and Comp- prefix
    const validComp = buildCompensationMatrix({
      channels: ['1', 'Comp-PE-A'],
      matrix: [
        [1, 0.25],
        [0, 1],
      ],
    });
    const compLegacy = applyCompensation(fitcOnlyPos, validComp);
    expect(compLegacy.keywords.FLOWCYTO_COMPENSATED).toBe('true');
  });
});
