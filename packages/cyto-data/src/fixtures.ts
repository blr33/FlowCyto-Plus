import { encodeSimpleFcs31 } from './fcs-writer.js';
import type { SyntheticChannelSpec, SyntheticFixtureBundle } from './types.js';

/** Deterministic Mulberry32 PRNG */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  normal(mean = 0, std = 1): number {
    const u1 = Math.max(this.next(), 1e-12);
    const u2 = this.next();
    const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
    return mean + z * std;
  }

  logNormal(median: number, logSigma: number): number {
    return median * Math.exp(this.normal(0, logSigma));
  }
}

export const PBMC_10COLOR_CHANNELS: SyntheticChannelSpec[] = [
  { name: 'FSC-A', stain: 'FSC-A', range: 262144, voltage: 320, display: 'LIN' },
  { name: 'FSC-H', stain: 'FSC-H', range: 262144, voltage: 320, display: 'LIN' },
  { name: 'SSC-A', stain: 'SSC-A', range: 262144, voltage: 280, display: 'LIN' },
  { name: 'FITC-A', stain: 'CD3', range: 262144, voltage: 480, display: 'LOG' },
  { name: 'PE-A', stain: 'CD4', range: 262144, voltage: 510, display: 'LOG' },
  { name: 'PerCP-Cy5-5-A', stain: 'CD8', range: 262144, voltage: 540, display: 'LOG' },
  { name: 'APC-Cy7-A', stain: 'Live/Dead', range: 262144, voltage: 560, display: 'LOG' },
  { name: 'BV421-A', stain: 'CD19', range: 262144, voltage: 430, display: 'LOG' },
  { name: 'PE-Cy7-A', stain: 'CD56', range: 262144, voltage: 590, display: 'LOG' },
  { name: 'APC-A', stain: 'CD45RA', range: 262144, voltage: 520, display: 'LOG' },
  { name: 'BV605-A', stain: 'CCR7', range: 262144, voltage: 495, display: 'LOG' },
  { name: 'BV510-A', stain: 'CD14', range: 262144, voltage: 470, display: 'LOG' },
  { name: 'PE-CF594-A', stain: 'CD25', range: 262144, voltage: 505, display: 'LOG' },
  { name: 'Time', stain: 'Time', range: 262144, display: 'LIN' },
];

export const PBMC_COMP_CHANNELS = [
  'FITC-A',
  'PE-A',
  'PerCP-Cy5-5-A',
  'APC-Cy7-A',
  'BV421-A',
  'PE-Cy7-A',
  'APC-A',
  'BV605-A',
];

/** Realistic 8x8 ground-truth fluorescence spillover matrix (row = fluorophore, col = detector) */
export const PBMC_GROUND_TRUTH_SPILLOVER: number[][] = [
  // FITC,  PE,    PerCP, APC7,  BV421, PECy7, APC,   BV605
  [1.0, 0.14, 0.02, 0.0, 0.0, 0.01, 0.0, 0.02], // FITC
  [0.02, 1.0, 0.08, 0.01, 0.0, 0.05, 0.01, 0.18], // PE
  [0.0, 0.01, 1.0, 0.06, 0.0, 0.12, 0.04, 0.03], // PerCP-Cy5.5
  [0.0, 0.0, 0.02, 1.0, 0.0, 0.15, 0.03, 0.0], // APC-Cy7
  [0.01, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.07], // BV421
  [0.0, 0.04, 0.03, 0.18, 0.0, 1.0, 0.02, 0.01], // PE-Cy7
  [0.0, 0.0, 0.05, 0.14, 0.0, 0.03, 1.0, 0.02], // APC
  [0.0, 0.09, 0.02, 0.0, 0.04, 0.02, 0.03, 1.0], // BV605
];

function formatSpilloverKeyword(channels: string[], matrix: number[][]): string {
  const flat: string[] = [String(channels.length), ...channels];
  for (let r = 0; r < channels.length; r++) {
    for (let c = 0; c < channels.length; c++) {
      flat.push(matrix[r][c].toFixed(4));
    }
  }
  return flat.join(',');
}

/** Apply forward spillover S^T * trueFluorescence (row i = fluorophore i spillover into detector j) */
function applyForwardSpillover(
  columns: Float32Array[],
  channelIndexMap: Map<string, number>,
  compChannels: string[],
  spillover: number[][],
  nEvents: number,
): void {
  const k = compChannels.length;
  const idx = compChannels.map((c) => channelIndexMap.get(c)!);
  const tmp = new Float64Array(k);

  for (let e = 0; e < nEvents; e++) {
    for (let j = 0; j < k; j++) {
      let sum = 0;
      for (let i = 0; i < k; i++) {
        sum += columns[idx[i]][e] * spillover[i][j];
      }
      tmp[j] = sum;
    }
    for (let j = 0; j < k; j++) {
      columns[idx[j]][e] = tmp[j];
    }
  }
}

function generatePbmcSample(options: {
  seed: number;
  eventCount: number;
  stimulated?: boolean;
  fmoDropChannel?: string;
  includeTimeAnomaly?: boolean;
  sampleName: string;
}): { bytes: Uint8Array; counts: Record<string, number> } {
  const rng = new SeededRng(options.seed);
  const n = options.eventCount;
  const chs = PBMC_10COLOR_CHANNELS;
  const cols = chs.map(() => new Float32Array(n));
  const map = new Map(chs.map((c, i) => [c.name, i]));

  const counts: Record<string, number> = {
    debris: 0,
    doublets: 0,
    dead: 0,
    monocytes: 0,
    cd4_naive: 0,
    cd4_cm: 0,
    cd4_em: 0,
    cd4_temra: 0,
    cd8_t: 0,
    b_cells: 0,
    nk_cells: 0,
  };

  const stim = options.stimulated ?? false;
  const duration = 120.0; // seconds (time units * 0.01s -> 12000)

  for (let e = 0; e < n; e++) {
    // Time distribution with optional brief clog/burst anomaly between t=7200..8200
    let t = (e / n) * duration * 100;
    if (options.includeTimeAnomaly && e > n * 0.6 && e < n * 0.67) {
      // Compress events into a tight burst (flow rate spike) + fluorescence drift
      t = 7200 + ((e - n * 0.6) / (n * 0.07)) * 220;
    }
    cols[map.get('Time')!][e] = t;
    const anomalyShift =
      options.includeTimeAnomaly && e > n * 0.6 && e < n * 0.67 ? 2.4 : 1.0;

    // Background baseline fluorescence (zero-centered electronic noise)
    for (let c = 3; c < chs.length - 1; c++) {
      cols[c][e] = rng.normal(60, 45);
    }

    const r = rng.next();
    if (r < 0.07) {
      // Debris
      counts.debris++;
      cols[0][e] = Math.max(500, rng.normal(24000, 9000));
      cols[1][e] = cols[0][e] * rng.normal(0.95, 0.08);
      cols[2][e] = Math.max(400, rng.normal(18000, 8000));
      cols[map.get('APC-Cy7-A')!][e] = rng.normal(300, 150);
      continue;
    }

    if (r < 0.13) {
      // Doublets (FSC-A >> FSC-H)
      counts.doublets++;
      const fscA = Math.min(255000, Math.max(60000, rng.normal(165000, 22000)));
      cols[0][e] = fscA;
      cols[1][e] = fscA * rng.normal(0.62, 0.045);
      cols[2][e] = Math.max(5000, rng.normal(52000, 14000));
      cols[map.get('FITC-A')!][e] = rng.logNormal(14000, 0.35);
      continue;
    }

    if (r < 0.2) {
      // Dead cells (Live/Dead bright, slightly lower FSC, higher SSC)
      counts.dead++;
      const fscA = rng.normal(76000, 12000);
      cols[0][e] = fscA;
      cols[1][e] = fscA * rng.normal(0.98, 0.025);
      cols[2][e] = rng.normal(56000, 14000);
      cols[map.get('APC-Cy7-A')!][e] = rng.logNormal(28000, 0.32) * anomalyShift;
      continue;
    }

    if (r < 0.34) {
      // Monocytes (higher FSC & SSC, CD14+)
      counts.monocytes++;
      const fscA = rng.normal(148000, 14000);
      cols[0][e] = fscA;
      cols[1][e] = fscA * rng.normal(0.98, 0.02);
      cols[2][e] = rng.normal(92000, 14000);
      cols[map.get('BV510-A')!][e] = rng.logNormal(24000, 0.28) * anomalyShift;
      cols[map.get('APC-Cy7-A')!][e] = rng.normal(95, 50);
      continue;
    }

    // Live Lymphocytes
    const fscA = rng.normal(94000, 11000);
    cols[0][e] = fscA;
    cols[1][e] = fscA * rng.normal(0.985, 0.018);
    cols[2][e] = rng.normal(31000, 7000);
    cols[map.get('APC-Cy7-A')!][e] = rng.normal(85, 45);

    const lr = rng.next();
    if (lr < 0.16) {
      // B cells: CD19+
      counts.b_cells++;
      cols[map.get('BV421-A')!][e] = rng.logNormal(22000, 0.3) * anomalyShift;
      cols[map.get('APC-A')!][e] = rng.logNormal(16000, 0.35);
    } else if (lr < 0.3) {
      // NK cells: CD56+
      counts.nk_cells++;
      cols[map.get('PE-Cy7-A')!][e] = rng.logNormal(18000, 0.34) * anomalyShift;
    } else {
      // T cells: CD3+
      cols[map.get('FITC-A')!][e] = rng.logNormal(19000, 0.28) * anomalyShift;
      const tr = rng.next();
      if (tr < 0.62) {
        // CD4+ Helper T
        cols[map.get('PE-A')!][e] = rng.logNormal(26000, 0.28) * anomalyShift;
        const mr = rng.next();
        if (mr < 0.42) {
          counts.cd4_naive++;
          cols[map.get('APC-A')!][e] = rng.logNormal(20000, 0.3);
          cols[map.get('BV605-A')!][e] = rng.logNormal(14000, 0.3);
        } else if (mr < 0.72) {
          counts.cd4_cm++;
          cols[map.get('BV605-A')!][e] = rng.logNormal(13000, 0.32);
        } else if (mr < 0.92) {
          counts.cd4_em++;
        } else {
          counts.cd4_temra++;
          cols[map.get('APC-A')!][e] = rng.logNormal(18000, 0.3);
        }
        // CD25 activation boost in stimulated condition
        if (stim ? rng.next() < 0.45 : rng.next() < 0.08) {
          cols[map.get('PE-CF594-A')!][e] = rng.logNormal(stim ? 19000 : 8500, 0.32);
        }
      } else {
        // CD8+ Cytotoxic T
        counts.cd8_t++;
        cols[map.get('PerCP-Cy5-5-A')!][e] = rng.logNormal(25000, 0.3) * anomalyShift;
        if (rng.next() < 0.5) {
          cols[map.get('APC-A')!][e] = rng.logNormal(19000, 0.32);
        }
        if (stim && rng.next() < 0.38) {
          cols[map.get('PE-CF594-A')!][e] = rng.logNormal(15000, 0.34);
        }
      }
    }
  }

  // FMO drop channel BEFORE spillover so spillover from other channels still bleeds in realistically!
  if (options.fmoDropChannel && map.has(options.fmoDropChannel)) {
    const dropIdx = map.get(options.fmoDropChannel)!;
    for (let e = 0; e < n; e++) {
      cols[dropIdx][e] = rng.normal(60, 45);
    }
  }

  applyForwardSpillover(
    cols,
    map,
    PBMC_COMP_CHANNELS,
    PBMC_GROUND_TRUTH_SPILLOVER,
    n,
  );

  const bytes = encodeSimpleFcs31({
    channels: chs,
    columns: cols,
    keywords: {
      $FIL: options.sampleName,
      $SRC: stim ? 'Human PBMC Stimulated (anti-CD3/CD28 24h)' : 'Human PBMC Healthy Donor 1',
      $CYT: 'BD LSRFortessa',
      $DATE: '16-DEC-2026',
      $SPILLOVER: formatSpilloverKeyword(PBMC_COMP_CHANNELS, PBMC_GROUND_TRUTH_SPILLOVER),
    },
  });

  return { bytes, counts };
}

function generateSingleStainControl(options: {
  seed: number;
  eventCount: number;
  stainedChannel: string | null;
  sampleName: string;
}): Uint8Array {
  const rng = new SeededRng(options.seed);
  const n = options.eventCount;
  const chs = PBMC_10COLOR_CHANNELS;
  const cols = chs.map(() => new Float32Array(n));
  const map = new Map(chs.map((c, i) => [c.name, i]));
  const stainedIdx = options.stainedChannel ? map.get(options.stainedChannel) : undefined;

  for (let e = 0; e < n; e++) {
    const fscA = rng.normal(96000, 8000);
    cols[0][e] = fscA;
    cols[1][e] = fscA * rng.normal(0.99, 0.01);
    cols[2][e] = rng.normal(34000, 5000);
    cols[map.get('Time')!][e] = (e / n) * 4000;

    for (let c = 3; c < chs.length - 1; c++) {
      cols[c][e] = rng.normal(55, 35);
    }

    // 50% negative bead / 50% bright positive bead
    if (stainedIdx !== undefined && e >= n / 2) {
      cols[stainedIdx][e] = rng.normal(48000, 2600);
    }
  }

  applyForwardSpillover(
    cols,
    map,
    PBMC_COMP_CHANNELS,
    PBMC_GROUND_TRUTH_SPILLOVER,
    n,
  );

  return encodeSimpleFcs31({
    channels: chs,
    columns: cols,
    keywords: {
      $FIL: options.sampleName,
      $SRC: options.stainedChannel ? `Single Stain Control ${options.stainedChannel}` : 'Unstained Control',
      $CYT: 'BD LSRFortessa',
      $DATE: '16-DEC-2026',
    },
  });
}

/** Generate complete 10-color PBMC + Comp + FMO starter bundle */
export function generatePbmcStarterBundle(eventCount = 12000): SyntheticFixtureBundle {
  const compCount = Math.min(4000, Math.max(1500, Math.floor(eventCount / 3)));
  const healthy = generatePbmcSample({
    seed: 1001,
    eventCount,
    stimulated: false,
    includeTimeAnomaly: true,
    sampleName: 'PBMC_Healthy_Donor1.fcs',
  });
  const stimulated = generatePbmcSample({
    seed: 1002,
    eventCount,
    stimulated: true,
    includeTimeAnomaly: false,
    sampleName: 'PBMC_Stimulated_Donor1.fcs',
  });
  const fmoCcr7 = generatePbmcSample({
    seed: 1003,
    eventCount: compCount,
    stimulated: false,
    fmoDropChannel: 'BV605-A',
    includeTimeAnomaly: false,
    sampleName: 'FMO_CCR7_BV605.fcs',
  });

  const files: Record<string, Uint8Array> = {
    'PBMC_Healthy_Donor1.fcs': healthy.bytes,
    'PBMC_Stimulated_Donor1.fcs': stimulated.bytes,
    'FMO_CCR7_BV605.fcs': fmoCcr7.bytes,
    'Unstained_Control.fcs': generateSingleStainControl({
      seed: 1100,
      eventCount: compCount,
      stainedChannel: null,
      sampleName: 'Unstained_Control.fcs',
    }),
  };

  PBMC_COMP_CHANNELS.forEach((ch, idx) => {
    const safeName = ch.replace(/[^a-zA-Z0-9]/g, '');
    files[`Comp_${safeName}.fcs`] = generateSingleStainControl({
      seed: 1101 + idx,
      eventCount: compCount,
      stainedChannel: ch,
      sampleName: `Comp_${safeName}.fcs`,
    });
  });

  return {
    id: 'pbmc-10color-bundle',
    name: '10-Color Human PBMC + Compensation + FMO Bundle',
    modality: 'conventional',
    description:
      'Deterministic 10-color immunophenotyping panel with flow-rate anomaly, stimulated control, FMO-CCR7 control, unstained, and 8 single-stain compensation controls.',
    files,
    groundTruth: {
      spilloverMatrix: {
        channels: [...PBMC_COMP_CHANNELS],
        matrix: PBMC_GROUND_TRUTH_SPILLOVER.map((r) => [...r]),
      },
      expectedPopulations: healthy.counts,
      anomalyTimeRange: [7200, 7420],
    },
  };
}

/** Generate full-spectrum Aurora-style fixture (16 spectral detectors + 4 fluorophores + Autofluorescence) */
export function generateSpectralAuroraBundle(eventCount = 6000): SyntheticFixtureBundle {
  const detectors = [
    'V1-A', 'V2-A', 'V3-A', 'V4-A',
    'B1-A', 'B2-A', 'B3-A', 'B4-A',
    'YG1-A', 'YG2-A', 'YG3-A', 'YG4-A',
    'R1-A', 'R2-A', 'R3-A', 'R4-A',
  ];
  const fluorophores = ['BV421', 'FITC', 'PE', 'APC', 'Autofluorescence'];
  // Normalized spectral reference signatures (16 detectors x 5 endmembers)
  const signatures: number[][] = [
    // BV421, FITC,  PE,    APC,   AF
    [1.00, 0.02, 0.01, 0.00, 0.42], // V1
    [0.64, 0.04, 0.02, 0.00, 0.65], // V2
    [0.22, 0.14, 0.03, 0.00, 0.88], // V3
    [0.06, 0.08, 0.09, 0.01, 0.72], // V4
    [0.02, 1.00, 0.06, 0.00, 1.00], // B1
    [0.01, 0.62, 0.24, 0.01, 0.80], // B2
    [0.00, 0.18, 0.40, 0.03, 0.55], // B3
    [0.00, 0.04, 0.12, 0.10, 0.30], // B4
    [0.00, 0.08, 1.00, 0.02, 0.48], // YG1
    [0.00, 0.03, 0.54, 0.06, 0.35], // YG2
    [0.00, 0.01, 0.18, 0.18, 0.20], // YG3
    [0.00, 0.00, 0.06, 0.09, 0.10], // YG4
    [0.00, 0.00, 0.03, 1.00, 0.12], // R1
    [0.00, 0.00, 0.02, 0.58, 0.08], // R2
    [0.00, 0.00, 0.01, 0.20, 0.05], // R3
    [0.00, 0.00, 0.00, 0.06, 0.02], // R4
  ];

  const channels: SyntheticChannelSpec[] = [
    { name: 'FSC-A', stain: 'FSC-A', range: 4194304, display: 'LIN' },
    { name: 'SSC-A', stain: 'SSC-A', range: 4194304, display: 'LIN' },
    ...detectors.map((d) => ({ name: d, stain: d, range: 4194304, display: 'LOG' as const })),
    { name: 'Time', stain: 'Time', range: 4194304, display: 'LIN' },
  ];

  const buildSpectralFile = (
    seed: number,
    n: number,
    mode: 'sample' | 'unstained' | number,
    fileName: string,
  ): Uint8Array => {
    const rng = new SeededRng(seed);
    const cols = channels.map(() => new Float32Array(n));
    for (let e = 0; e < n; e++) {
      cols[0][e] = rng.normal(850000, 120000);
      cols[1][e] = rng.normal(320000, 90000);
      cols[channels.length - 1][e] = (e / n) * 9000;

      const abund = [0, 0, 0, 0, 0];
      if (mode === 'unstained') {
        abund[4] = rng.normal(1200, 180);
      } else if (typeof mode === 'number') {
        abund[4] = rng.normal(800, 120);
        if (e >= n / 2) abund[mode] = rng.normal(42000, 2200);
      } else {
        // Multi-population spectral PBMC
        abund[4] = Math.max(0, rng.normal(1400, 320));
        const r = rng.next();
        if (r < 0.25) {
          // B cell (BV421-CD19)
          abund[0] = rng.logNormal(26000, 0.25);
        } else if (r < 0.65) {
          // CD4 T (FITC-CD3 + PE-CD4)
          abund[1] = rng.logNormal(22000, 0.25);
          abund[2] = rng.logNormal(30000, 0.25);
        } else {
          // CD8 Memory T (FITC-CD3 + APC-CD45RA)
          abund[1] = rng.logNormal(22000, 0.25);
          abund[3] = rng.logNormal(24000, 0.28);
        }
      }

      for (let d = 0; d < detectors.length; d++) {
        let signal = rng.normal(0, 35);
        for (let f = 0; f < fluorophores.length; f++) {
          signal += signatures[d][f] * abund[f];
        }
        cols[2 + d][e] = signal;
      }
    }
    return encodeSimpleFcs31({
      channels,
      columns: cols,
      keywords: {
        $FIL: fileName,
        $CYT: 'Cytek Aurora',
        $DATE: '16-DEC-2026',
        FLOWCYTO_MODALITY: 'spectral',
      },
    });
  };

  const refCount = Math.min(2000, Math.floor(eventCount / 2));
  const files: Record<string, Uint8Array> = {
    'Spectral_Aurora_PBMC.fcs': buildSpectralFile(2001, eventCount, 'sample', 'Spectral_Aurora_PBMC.fcs'),
    'Spectral_Unstained.fcs': buildSpectralFile(2002, refCount, 'unstained', 'Spectral_Unstained.fcs'),
    'Spectral_Ref_BV421.fcs': buildSpectralFile(2003, refCount, 0, 'Spectral_Ref_BV421.fcs'),
    'Spectral_Ref_FITC.fcs': buildSpectralFile(2004, refCount, 1, 'Spectral_Ref_FITC.fcs'),
    'Spectral_Ref_PE.fcs': buildSpectralFile(2005, refCount, 2, 'Spectral_Ref_PE.fcs'),
    'Spectral_Ref_APC.fcs': buildSpectralFile(2006, refCount, 3, 'Spectral_Ref_APC.fcs'),
  };

  return {
    id: 'spectral-aurora-bundle',
    name: 'Full-Spectrum Cytek Aurora PBMC Bundle',
    modality: 'spectral',
    description:
      '16-detector full-spectrum fixture with BV421, FITC, PE, APC, and endogenous autofluorescence signatures for OLS/NNLS unmixing.',
    files,
    groundTruth: {
      spectralSignatures: {
        detectors,
        fluorophores,
        matrix: signatures.map((r) => [...r]),
      },
    },
  };
}

/** Generate CyTOF Helios mass cytometry fixture (Arcsinh cofactor = 5) */
export function generateCytofFixture(eventCount = 6000): SyntheticFixtureBundle {
  const rng = new SeededRng(3001);
  const channels: SyntheticChannelSpec[] = [
    { name: 'Time', stain: 'Time', range: 100000, display: 'LIN' },
    { name: 'Event_length', stain: 'Event_length', range: 150, display: 'LIN' },
    { name: 'Ir191Di', stain: 'DNA1', range: 10000, display: 'LOG' },
    { name: 'Ir193Di', stain: 'DNA2', range: 10000, display: 'LOG' },
    { name: 'Pt195Di', stain: 'Cisplatin', range: 10000, display: 'LOG' },
    { name: 'Y89Di', stain: 'CD45', range: 10000, display: 'LOG' },
    { name: 'Gd156Di', stain: 'CD3', range: 10000, display: 'LOG' },
    { name: 'Nd145Di', stain: 'CD4', range: 10000, display: 'LOG' },
    { name: 'Nd146Di', stain: 'CD8a', range: 10000, display: 'LOG' },
    { name: 'Nd142Di', stain: 'CD19', range: 10000, display: 'LOG' },
    { name: 'Eu151Di', stain: 'CD14', range: 10000, display: 'LOG' },
    { name: 'Yb176Di', stain: 'CD56', range: 10000, display: 'LOG' },
  ];

  const cols = channels.map(() => new Float32Array(eventCount));
  const ionBg = () => (rng.next() < 0.72 ? 0 : Math.abs(rng.normal(0.6, 0.8)));

  for (let e = 0; e < eventCount; e++) {
    cols[0][e] = (e / eventCount) * 45000;
    const isDoublet = rng.next() < 0.08;
    const isDead = !isDoublet && rng.next() < 0.1;

    cols[1][e] = isDoublet ? rng.normal(52, 8) : rng.normal(24, 4);
    cols[2][e] = isDoublet ? rng.logNormal(680, 0.25) : rng.logNormal(320, 0.22);
    cols[3][e] = cols[2][e] * rng.normal(1.6, 0.08);
    cols[4][e] = isDead ? rng.logNormal(210, 0.35) : ionBg();
    cols[5][e] = rng.logNormal(140, 0.28); // CD45+

    for (let c = 6; c < channels.length; c++) cols[c][e] = ionBg();

    const r = rng.next();
    if (r < 0.18) {
      cols[10][e] = rng.logNormal(180, 0.3); // CD14+ Monocyte
    } else if (r < 0.32) {
      cols[9][e] = rng.logNormal(150, 0.3); // CD19+ B cell
    } else if (r < 0.44) {
      cols[11][e] = rng.logNormal(125, 0.32); // CD56+ NK
    } else {
      cols[6][e] = rng.logNormal(175, 0.28); // CD3+ T
      if (rng.next() < 0.6) {
        cols[7][e] = rng.logNormal(160, 0.28); // CD4
      } else {
        cols[8][e] = rng.logNormal(190, 0.28); // CD8a
      }
    }
  }

  const bytes = encodeSimpleFcs31({
    channels,
    columns: cols,
    keywords: {
      $FIL: 'CyTOF_Helios_PBMC.fcs',
      $CYT: 'Helios CyTOF',
      $DATE: '16-DEC-2026',
      FLOWCYTO_MODALITY: 'cytof',
      FLOWCYTO_COFACTOR: '5',
    },
  });

  return {
    id: 'cytof-helios-bundle',
    name: 'CyTOF Helios Mass Cytometry PBMC',
    modality: 'cytof',
    description: '12-channel mass cytometry fixture with metal isotope channels suited for Arcsinh(cofactor=5).',
    files: { 'CyTOF_Helios_PBMC.fcs': bytes },
  };
}

/** Generate Cell Cycle (PI DNA) + CFSE Proliferation fixture */
export function generateCellCycleAndProliferationFixture(eventCount = 6000): SyntheticFixtureBundle {
  const rng = new SeededRng(4001);
  const channels: SyntheticChannelSpec[] = [
    { name: 'FSC-A', stain: 'FSC-A', range: 262144, display: 'LIN' },
    { name: 'SSC-A', stain: 'SSC-A', range: 262144, display: 'LIN' },
    { name: 'PI-A', stain: 'DNA-PI-A', range: 262144, display: 'LIN' },
    { name: 'PI-H', stain: 'DNA-PI-H', range: 262144, display: 'LIN' },
    { name: 'CFSE-A', stain: 'CFSE', range: 262144, display: 'LOG' },
    { name: 'Time', stain: 'Time', range: 262144, display: 'LIN' },
  ];
  const cols = channels.map(() => new Float32Array(eventCount));

  const genWeights = [0.12, 0.22, 0.30, 0.22, 0.10, 0.04]; // Generations 0..5
  const genCum: number[] = [];
  genWeights.reduce((acc, w, i) => (genCum[i] = acc + w), 0);

  for (let e = 0; e < eventCount; e++) {
    cols[0][e] = rng.normal(115000, 14000);
    cols[1][e] = rng.normal(45000, 10000);
    cols[5][e] = (e / eventCount) * 6000;

    // DNA Cell Cycle: 58% G0/G1 (~60000), 22% S (60k..120k), 20% G2/M (~120000)
    const phase = rng.next();
    let dna: number;
    if (phase < 0.58) {
      dna = rng.normal(60000, 3200);
    } else if (phase < 0.80) {
      dna = 60000 + rng.next() * 60000 + rng.normal(0, 2800);
    } else {
      dna = rng.normal(120000, 5400);
    }
    cols[2][e] = Math.max(5000, dna);
    cols[3][e] = cols[2][e] * rng.normal(0.98, 0.015);

    // CFSE halving generations: G0=64000, G1=32000, G2=16000, ...
    const gr = rng.next();
    let gen = genCum.findIndex((c) => gr <= c);
    if (gen < 0) gen = genWeights.length - 1;
    const peak = 64000 / Math.pow(2, gen);
    cols[4][e] = Math.max(200, rng.logNormal(peak, 0.14));
  }

  const bytes = encodeSimpleFcs31({
    channels,
    columns: cols,
    keywords: {
      $FIL: 'CellCycle_PI_CFSE.fcs',
      $CYT: 'BD LSRFortessa',
      $DATE: '16-DEC-2026',
      FLOWCYTO_MODALITY: 'cell_cycle',
    },
  });

  return {
    id: 'cell-cycle-cfse-bundle',
    name: 'Cell Cycle (PI) & Proliferation (CFSE)',
    modality: 'cell_cycle',
    description: 'Stoichiometric 2N/S/4N DNA cell cycle + 6-generation CFSE halving proliferation fixture.',
    files: { 'CellCycle_PI_CFSE.fcs': bytes },
    groundTruth: {
      expectedPopulations: { G0G1: 0.58, S: 0.22, G2M: 0.20 },
    },
  };
}

/** Generate Multiplex Cytokine Bead Assay (LEGENDplex-like) fixture */
export function generateMultiplexBeadFixture(eventCount = 4800): SyntheticFixtureBundle {
  const rng = new SeededRng(5001);
  const channels: SyntheticChannelSpec[] = [
    { name: 'FSC-A', stain: 'FSC-A', range: 262144, display: 'LIN' },
    { name: 'SSC-A', stain: 'SSC-A', range: 262144, display: 'LIN' },
    { name: 'APC-A', stain: 'Bead-APC', range: 262144, display: 'LOG' },
    { name: 'PE-A', stain: 'Reporter-PE', range: 262144, display: 'LOG' },
    { name: 'Time', stain: 'Time', range: 262144, display: 'LIN' },
  ];
  const cols = channels.map(() => new Float32Array(eventCount));

  // 6 cytokine beads across APC classification levels (IL-2, IL-4, IL-6, IL-10, TNF-a, IFN-g)
  const apcCenters = [1200, 3800, 11000, 32000, 85000, 195000];
  const peReporterLevels = [950, 420, 18500, 2600, 12400, 34000];

  for (let e = 0; e < eventCount; e++) {
    const beadIdx = e % 6;
    const isClassB = beadIdx >= 3;
    cols[0][e] = rng.normal(isClassB ? 155000 : 88000, 5500);
    cols[1][e] = rng.normal(isClassB ? 132000 : 72000, 5000);
    cols[2][e] = rng.logNormal(apcCenters[beadIdx], 0.11);
    cols[3][e] = rng.logNormal(peReporterLevels[beadIdx], 0.16);
    cols[4][e] = (e / eventCount) * 3500;
  }

  const bytes = encodeSimpleFcs31({
    channels,
    columns: cols,
    keywords: {
      $FIL: 'LEGENDplex_Cytokine_Beads.fcs',
      $CYT: 'Beckman CytoFLEX',
      $DATE: '16-DEC-2026',
      FLOWCYTO_MODALITY: 'bead',
    },
  });

  return {
    id: 'multiplex-bead-bundle',
    name: 'LEGENDplex 6-Plex Cytokine Bead Assay',
    modality: 'bead',
    description: '2-size × 3-APC bead classification with quantitative PE reporter signals for 6 cytokines.',
    files: { 'LEGENDplex_Cytokine_Beads.fcs': bytes },
  };
}
