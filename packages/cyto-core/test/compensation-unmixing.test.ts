import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
  PBMC_COMP_CHANNELS,
  PBMC_GROUND_TRUTH_SPILLOVER,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  computeSpilloverFromControls,
  computeSpilloverSpreadingMatrix,
  createNnlsScratch,
  extractSpectralSignatures,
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
});
