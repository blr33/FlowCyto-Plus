import type { FluorophoreSpec, InstrumentDetector, InstrumentPreset } from './types.js';

export const EMISSION_WAVELENGTHS_NM: readonly number[] = Array.from(
  { length: 25 },
  (_, i) => 360 + i * 20,
);

export const EXCITATION_WAVELENGTHS_NM: readonly number[] = Array.from(
  { length: 19 },
  (_, i) => 340 + i * 20,
);

/** Smooth asymmetric log-normal-like Gaussian spectral curve generator */
function synthSpectrum(
  wavelengths: readonly number[],
  peakNm: number,
  leftSigma: number,
  rightSigma: number,
  secondaryPeakNm?: number,
  secondaryAmp = 0.22,
): number[] {
  const raw = wavelengths.map((wl) => {
    const sigma = wl < peakNm ? leftSigma : rightSigma;
    let val = Math.exp(-0.5 * ((wl - peakNm) / sigma) ** 2);
    if (secondaryPeakNm !== undefined) {
      val += secondaryAmp * Math.exp(-0.5 * ((wl - secondaryPeakNm) / (rightSigma * 1.15)) ** 2);
    }
    return val;
  });
  const maxVal = Math.max(...raw, 1e-6);
  return raw.map((v) => Number((v / maxVal).toFixed(4)));
}

function makeFluorophore(
  id: string,
  name: string,
  aliases: string[],
  exMaxNm: number,
  emMaxNm: number,
  recommendedLaserNm: number,
  colorHex: string,
  stainIndex: FluorophoreSpec['stainIndex'],
  secondaryEmNm?: number,
  notes?: string,
): FluorophoreSpec {
  return {
    id,
    name,
    aliases,
    exMaxNm,
    emMaxNm,
    recommendedLaserNm,
    colorHex,
    stainIndex,
    excitationSpectrum: synthSpectrum(EXCITATION_WAVELENGTHS_NM, exMaxNm, 26, 20),
    emissionSpectrum: synthSpectrum(
      EMISSION_WAVELENGTHS_NM,
      emMaxNm,
      20,
      36,
      secondaryEmNm,
      0.24,
    ),
    notes,
  };
}

export const BUILTIN_FLUOROPHORES: readonly FluorophoreSpec[] = [
  makeFluorophore('BUV395', 'BUV395', ['Brilliant UV 395'], 348, 395, 355, '#8b5cf6', 'moderate'),
  makeFluorophore('BUV496', 'BUV496', ['Brilliant UV 496'], 348, 496, 355, '#38bdf8', 'moderate', 395),
  makeFluorophore('BUV737', 'BUV737', ['Brilliant UV 737'], 348, 737, 355, '#a855f7', 'bright', 395),
  makeFluorophore('BUV805', 'BUV805', ['Brilliant UV 805'], 348, 805, 355, '#7c3aed', 'moderate', 395),
  makeFluorophore('DAPI', 'DAPI', ['4,6-diamidino-2-phenylindole'], 358, 461, 355, '#60a5fa', 'very-bright', undefined, 'DNA content & viability dye'),
  makeFluorophore('PacificBlue', 'Pacific Blue', ['PB', 'PacBlue'], 405, 455, 405, '#3b82f6', 'moderate'),
  makeFluorophore('BV421', 'BV421', ['Brilliant Violet 421', 'V450'], 407, 421, 405, '#2563eb', 'very-bright'),
  makeFluorophore('CTV', 'CellTrace Violet', ['CTV'], 405, 450, 405, '#4f46e5', 'very-bright', undefined, 'Proliferation tracking dye'),
  makeFluorophore('BV510', 'BV510', ['Brilliant Violet 510', 'V500', 'AmCyan'], 405, 510, 405, '#06b6d4', 'moderate'),
  makeFluorophore('ZombieAqua', 'Zombie Aqua', ['L/D Aqua', 'Fixable Viability 510'], 405, 516, 405, '#0891b2', 'moderate', undefined, 'Amine-reactive viability dye'),
  makeFluorophore('BV605', 'BV605', ['Brilliant Violet 605'], 407, 603, 405, '#f59e0b', 'very-bright', 421),
  makeFluorophore('BV650', 'BV650', ['Brilliant Violet 650'], 407, 650, 405, '#ea580c', 'bright', 421),
  makeFluorophore('BV711', 'BV711', ['Brilliant Violet 711'], 407, 711, 405, '#dc2626', 'bright', 421),
  makeFluorophore('BV785', 'BV785', ['Brilliant Violet 785', 'BV786'], 407, 785, 405, '#991b1b', 'bright', 421),
  makeFluorophore('FITC', 'FITC', ['Fluorescein', 'FL1'], 494, 519, 488, '#22c55e', 'moderate'),
  makeFluorophore('AF488', 'Alexa Fluor 488', ['AF488', 'A488'], 495, 519, 488, '#16a34a', 'bright'),
  makeFluorophore('CFSE', 'CFSE', ['Carboxyfluorescein succinimidyl ester'], 492, 517, 488, '#4ade80', 'very-bright', undefined, 'Cell division tracking dye'),
  makeFluorophore('SparkBlue550', 'Spark Blue 550', ['SB550'], 516, 540, 488, '#84cc16', 'bright'),
  makeFluorophore('PerCPCy55', 'PerCP-Cy5.5', ['PerCP-Cyanine5.5', 'PerCP/Cy5.5'], 482, 695, 488, '#b91c1c', 'moderate'),
  makeFluorophore('7AAD', '7-AAD', ['7-Aminoactinomycin D'], 546, 647, 488, '#ef4444', 'moderate', undefined, 'DNA viability dye'),
  makeFluorophore('PI', 'Propidium Iodide', ['PI'], 535, 617, 488, '#f43f5e', 'very-bright', undefined, 'DNA cell cycle & viability'),
  makeFluorophore('PE', 'PE', ['R-Phycoerythrin', 'R-PE', 'FL2'], 565, 578, 561, '#f97316', 'very-bright'),
  makeFluorophore('PECF594', 'PE-CF594', ['PE-Dazzle 594', 'PE-Texas Red', 'ECD'], 565, 612, 561, '#fb7185', 'very-bright', 578),
  makeFluorophore('NovaFluorY610', 'NovaFluor Yellow 610', ['NFY610'], 552, 607, 561, '#eab308', 'bright'),
  makeFluorophore('PECy5', 'PE-Cy5', ['PE-Cyanine5', 'PC5'], 565, 667, 561, '#e11d48', 'very-bright', 578),
  makeFluorophore('PECy7', 'PE-Cy7', ['PE-Cyanine7', 'PC7'], 565, 785, 561, '#be123c', 'bright', 578),
  makeFluorophore('APC', 'APC', ['Allophycocyanin', 'FL4'], 650, 660, 640, '#ec4899', 'very-bright'),
  makeFluorophore('AF647', 'Alexa Fluor 647', ['AF647', 'A647'], 650, 668, 640, '#db2777', 'very-bright'),
  makeFluorophore('APCR700', 'APC-R700', ['AF700', 'Alexa Fluor 700'], 652, 704, 640, '#c026d3', 'bright'),
  makeFluorophore('APCCy7', 'APC-Cy7', ['APC-H7', 'APC-Fire 750', 'Zombie NIR', 'FVS780'], 650, 780, 640, '#9333ea', 'moderate', 660),
  makeFluorophore('ZombieNIR', 'Zombie NIR', ['Fixable Viability 780', 'L/D NIR'], 633, 746, 640, '#7e22ce', 'moderate', undefined, 'Far-red amine-reactive viability dye'),
  makeFluorophore('Autofluorescence', 'Autofluorescence', ['AF', 'Unstained AF'], 405, 505, 405, '#94a3b8', 'low', 560, 'Endogenous cellular flavin/NAD(P)H autofluorescence signature'),
];

function makeAuroraDetectors(): InstrumentPreset['detectors'] {
  const detectors: InstrumentPreset['detectors'] = [];
  const bands: Array<{ prefix: string; laser: number; centers: number[]; width: number }> = [
    { prefix: 'UV', laser: 355, centers: [372, 387, 427, 443, 458, 473, 514, 542, 581, 612, 664, 692, 720, 750, 780, 812], width: 15 },
    { prefix: 'V', laser: 405, centers: [428, 443, 458, 473, 508, 525, 542, 581, 598, 615, 664, 692, 720, 750, 780, 812], width: 15 },
    { prefix: 'B', laser: 488, centers: [508, 525, 542, 581, 598, 615, 661, 679, 697, 717, 738, 760, 783, 812], width: 17 },
    { prefix: 'YG', laser: 561, centers: [577, 598, 615, 661, 679, 697, 720, 750, 780, 812], width: 18 },
    { prefix: 'R', laser: 640, centers: [661, 679, 697, 717, 738, 760, 783, 812], width: 18 },
  ];
  for (const b of bands) {
    b.centers.forEach((center, idx) => {
      detectors.push({
        name: `${b.prefix}${idx + 1}-A`,
        laserNm: b.laser,
        bandpassCenterNm: center,
        bandpassWidthNm: b.width,
      });
    });
  }
  return detectors;
}

export const BUILTIN_INSTRUMENTS: readonly InstrumentPreset[] = [
  {
    id: 'bd-lsrfortessa-5l',
    name: 'BD LSRFortessa (5-Laser)',
    vendor: 'BD Biosciences',
    modality: 'conventional',
    lasersNm: [355, 405, 488, 561, 640],
    defaultTransform: 'logicle',
    detectors: [
      { name: 'BUV395-A', laserNm: 355, bandpassCenterNm: 379, bandpassWidthNm: 28, defaultFluorophores: ['BUV395'] },
      { name: 'BUV737-A', laserNm: 355, bandpassCenterNm: 740, bandpassWidthNm: 35, defaultFluorophores: ['BUV737'] },
      { name: 'BV421-A', laserNm: 405, bandpassCenterNm: 450, bandpassWidthNm: 50, defaultFluorophores: ['BV421', 'PacificBlue', 'CTV'] },
      { name: 'BV510-A', laserNm: 405, bandpassCenterNm: 525, bandpassWidthNm: 50, defaultFluorophores: ['BV510', 'ZombieAqua'] },
      { name: 'BV605-A', laserNm: 405, bandpassCenterNm: 610, bandpassWidthNm: 20, defaultFluorophores: ['BV605'] },
      { name: 'BV650-A', laserNm: 405, bandpassCenterNm: 670, bandpassWidthNm: 30, defaultFluorophores: ['BV650'] },
      { name: 'BV711-A', laserNm: 405, bandpassCenterNm: 710, bandpassWidthNm: 50, defaultFluorophores: ['BV711'] },
      { name: 'BV785-A', laserNm: 405, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['BV785'] },
      { name: 'FITC-A', laserNm: 488, bandpassCenterNm: 530, bandpassWidthNm: 30, defaultFluorophores: ['FITC', 'AF488', 'CFSE'] },
      { name: 'PerCP-Cy5-5-A', laserNm: 488, bandpassCenterNm: 695, bandpassWidthNm: 40, defaultFluorophores: ['PerCPCy55'] },
      { name: 'PE-A', laserNm: 561, bandpassCenterNm: 586, bandpassWidthNm: 15, defaultFluorophores: ['PE'] },
      { name: 'PE-CF594-A', laserNm: 561, bandpassCenterNm: 610, bandpassWidthNm: 20, defaultFluorophores: ['PECF594', 'PI'] },
      { name: 'PE-Cy5-A', laserNm: 561, bandpassCenterNm: 670, bandpassWidthNm: 30, defaultFluorophores: ['PECy5', '7AAD'] },
      { name: 'PE-Cy7-A', laserNm: 561, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['PECy7'] },
      { name: 'APC-A', laserNm: 640, bandpassCenterNm: 670, bandpassWidthNm: 14, defaultFluorophores: ['APC', 'AF647'] },
      { name: 'APC-R700-A', laserNm: 640, bandpassCenterNm: 730, bandpassWidthNm: 45, defaultFluorophores: ['APCR700'] },
      { name: 'APC-Cy7-A', laserNm: 640, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['APCCy7', 'ZombieNIR'] },
    ],
  },
  {
    id: 'bd-facsymphony-a5',
    name: 'BD FACSymphony A5 (5-Laser)',
    vendor: 'BD Biosciences',
    modality: 'conventional',
    lasersNm: [355, 405, 488, 561, 640],
    defaultTransform: 'logicle',
    detectors: [
      { name: 'BUV395-A', laserNm: 355, bandpassCenterNm: 379, bandpassWidthNm: 28, defaultFluorophores: ['BUV395'] },
      { name: 'BUV496-A', laserNm: 355, bandpassCenterNm: 515, bandpassWidthNm: 30, defaultFluorophores: ['BUV496'] },
      { name: 'BUV737-A', laserNm: 355, bandpassCenterNm: 740, bandpassWidthNm: 35, defaultFluorophores: ['BUV737'] },
      { name: 'BUV805-A', laserNm: 355, bandpassCenterNm: 820, bandpassWidthNm: 60, defaultFluorophores: ['BUV805'] },
      { name: 'BV421-A', laserNm: 405, bandpassCenterNm: 450, bandpassWidthNm: 50, defaultFluorophores: ['BV421', 'PacificBlue', 'CTV'] },
      { name: 'BV510-A', laserNm: 405, bandpassCenterNm: 525, bandpassWidthNm: 50, defaultFluorophores: ['BV510', 'ZombieAqua'] },
      { name: 'BV605-A', laserNm: 405, bandpassCenterNm: 610, bandpassWidthNm: 20, defaultFluorophores: ['BV605'] },
      { name: 'BV650-A', laserNm: 405, bandpassCenterNm: 670, bandpassWidthNm: 30, defaultFluorophores: ['BV650'] },
      { name: 'BV711-A', laserNm: 405, bandpassCenterNm: 710, bandpassWidthNm: 50, defaultFluorophores: ['BV711'] },
      { name: 'BV785-A', laserNm: 405, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['BV785'] },
      { name: 'FITC-A', laserNm: 488, bandpassCenterNm: 530, bandpassWidthNm: 30, defaultFluorophores: ['FITC', 'AF488', 'CFSE'] },
      { name: 'PerCP-Cy5-5-A', laserNm: 488, bandpassCenterNm: 710, bandpassWidthNm: 50, defaultFluorophores: ['PerCPCy55'] },
      { name: 'PE-A', laserNm: 561, bandpassCenterNm: 586, bandpassWidthNm: 15, defaultFluorophores: ['PE'] },
      { name: 'PE-CF594-A', laserNm: 561, bandpassCenterNm: 610, bandpassWidthNm: 20, defaultFluorophores: ['PECF594', 'PI'] },
      { name: 'PE-Cy5-A', laserNm: 561, bandpassCenterNm: 670, bandpassWidthNm: 30, defaultFluorophores: ['PECy5', '7AAD'] },
      { name: 'PE-Cy7-A', laserNm: 561, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['PECy7'] },
      { name: 'APC-A', laserNm: 640, bandpassCenterNm: 670, bandpassWidthNm: 30, defaultFluorophores: ['APC', 'AF647'] },
      { name: 'APC-R700-A', laserNm: 640, bandpassCenterNm: 730, bandpassWidthNm: 45, defaultFluorophores: ['APCR700'] },
      { name: 'APC-Cy7-A', laserNm: 640, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['APCCy7', 'ZombieNIR'] },
    ],
  },
  {
    id: 'bd-facsymphony-a5-se',
    name: 'BD FACSymphony A5 SE (Spectral-Enabled)',
    vendor: 'BD Biosciences',
    modality: 'spectral',
    lasersNm: [355, 405, 488, 561, 640],
    defaultTransform: 'logicle',
    detectors: makeAuroraDetectors().slice(0, 48),
  },
  {
    id: 'miltenyi-macsquant-16',
    name: 'Miltenyi MACSQuant Analyzer 16',
    vendor: 'Miltenyi Biotec',
    modality: 'conventional',
    lasersNm: [405, 488, 640],
    defaultTransform: 'logicle',
    detectors: [
      { name: 'V1-A', laserNm: 405, bandpassCenterNm: 450, bandpassWidthNm: 50, defaultFluorophores: ['BV421', 'PacificBlue'] },
      { name: 'V2-A', laserNm: 405, bandpassCenterNm: 525, bandpassWidthNm: 50, defaultFluorophores: ['BV510', 'ZombieAqua'] },
      { name: 'V3-A', laserNm: 405, bandpassCenterNm: 615, bandpassWidthNm: 20, defaultFluorophores: ['BV605'] },
      { name: 'V4-A', laserNm: 405, bandpassCenterNm: 667, bandpassWidthNm: 30, defaultFluorophores: ['BV650'] },
      { name: 'V5-A', laserNm: 405, bandpassCenterNm: 750, bandpassWidthNm: 50, defaultFluorophores: ['BV711', 'BV785'] },
      { name: 'B1-A', laserNm: 488, bandpassCenterNm: 525, bandpassWidthNm: 50, defaultFluorophores: ['FITC', 'AF488', 'CFSE'] },
      { name: 'B2-A', laserNm: 488, bandpassCenterNm: 585, bandpassWidthNm: 40, defaultFluorophores: ['PE'] },
      { name: 'B3-A', laserNm: 488, bandpassCenterNm: 655, bandpassWidthNm: 60, defaultFluorophores: ['PerCPCy55', '7AAD'] },
      { name: 'B4-A', laserNm: 488, bandpassCenterNm: 750, bandpassWidthNm: 50, defaultFluorophores: ['PECy7'] },
      { name: 'R1-A', laserNm: 640, bandpassCenterNm: 667, bandpassWidthNm: 30, defaultFluorophores: ['APC', 'AF647'] },
      { name: 'R2-A', laserNm: 640, bandpassCenterNm: 750, bandpassWidthNm: 50, defaultFluorophores: ['APCCy7', 'APCR700'] },
    ],
  },
  {
    id: 'thermo-attune-nxt',
    name: 'Thermo Fisher Attune NxT (4-Laser)',
    vendor: 'Thermo Fisher Scientific',
    modality: 'conventional',
    lasersNm: [405, 488, 561, 637],
    defaultTransform: 'logicle',
    detectors: [
      { name: 'VL1-A', laserNm: 405, bandpassCenterNm: 440, bandpassWidthNm: 50, defaultFluorophores: ['BV421', 'PacificBlue', 'CTV'] },
      { name: 'VL2-A', laserNm: 405, bandpassCenterNm: 512, bandpassWidthNm: 25, defaultFluorophores: ['BV510', 'ZombieAqua'] },
      { name: 'VL3-A', laserNm: 405, bandpassCenterNm: 603, bandpassWidthNm: 48, defaultFluorophores: ['BV605'] },
      { name: 'VL4-A', laserNm: 405, bandpassCenterNm: 710, bandpassWidthNm: 50, defaultFluorophores: ['BV711'] },
      { name: 'BL1-A', laserNm: 488, bandpassCenterNm: 530, bandpassWidthNm: 30, defaultFluorophores: ['FITC', 'AF488', 'CFSE'] },
      { name: 'BL2-A', laserNm: 488, bandpassCenterNm: 590, bandpassWidthNm: 40, defaultFluorophores: ['SparkBlue550'] },
      { name: 'BL3-A', laserNm: 488, bandpassCenterNm: 695, bandpassWidthNm: 40, defaultFluorophores: ['PerCPCy55'] },
      { name: 'YL1-A', laserNm: 561, bandpassCenterNm: 585, bandpassWidthNm: 16, defaultFluorophores: ['PE'] },
      { name: 'YL2-A', laserNm: 561, bandpassCenterNm: 620, bandpassWidthNm: 15, defaultFluorophores: ['PECF594', 'PI'] },
      { name: 'YL3-A', laserNm: 561, bandpassCenterNm: 695, bandpassWidthNm: 40, defaultFluorophores: ['PECy5', '7AAD'] },
      { name: 'YL4-A', laserNm: 561, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['PECy7'] },
      { name: 'RL1-A', laserNm: 637, bandpassCenterNm: 670, bandpassWidthNm: 14, defaultFluorophores: ['APC', 'AF647'] },
      { name: 'RL2-A', laserNm: 637, bandpassCenterNm: 720, bandpassWidthNm: 30, defaultFluorophores: ['APCR700'] },
      { name: 'RL3-A', laserNm: 637, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['APCCy7', 'ZombieNIR'] },
    ],
  },
  {
    id: 'beckman-cytoflex-lx',
    name: 'Beckman Coulter CytoFLEX LX',
    vendor: 'Beckman Coulter',
    modality: 'conventional',
    lasersNm: [355, 405, 488, 561, 638],
    defaultTransform: 'logicle',
    detectors: [
      { name: 'PB450-A', laserNm: 405, bandpassCenterNm: 450, bandpassWidthNm: 45, defaultFluorophores: ['BV421', 'PacificBlue'] },
      { name: 'KO525-A', laserNm: 405, bandpassCenterNm: 525, bandpassWidthNm: 40, defaultFluorophores: ['BV510'] },
      { name: 'FITC-A', laserNm: 488, bandpassCenterNm: 525, bandpassWidthNm: 40, defaultFluorophores: ['FITC', 'AF488'] },
      { name: 'PE-A', laserNm: 561, bandpassCenterNm: 585, bandpassWidthNm: 42, defaultFluorophores: ['PE'] },
      { name: 'ECD-A', laserNm: 561, bandpassCenterNm: 610, bandpassWidthNm: 20, defaultFluorophores: ['PECF594'] },
      { name: 'PC5.5-A', laserNm: 561, bandpassCenterNm: 690, bandpassWidthNm: 50, defaultFluorophores: ['PerCPCy55'] },
      { name: 'PC7-A', laserNm: 561, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['PECy7'] },
      { name: 'APC-A', laserNm: 638, bandpassCenterNm: 660, bandpassWidthNm: 20, defaultFluorophores: ['APC', 'AF647'] },
      { name: 'APC-A750-A', laserNm: 638, bandpassCenterNm: 780, bandpassWidthNm: 60, defaultFluorophores: ['APCCy7'] },
    ],
  },
  {
    id: 'cytek-aurora-5l',
    name: 'Cytek Aurora (5-Laser, 64 Detectors)',
    vendor: 'Cytek Biosciences',
    modality: 'spectral',
    lasersNm: [355, 405, 488, 561, 640],
    defaultTransform: 'logicle',
    detectors: makeAuroraDetectors(),
  },
  {
    id: 'sony-id7000',
    name: 'Sony ID7000 Spectral Cell Analyzer',
    vendor: 'Sony Biotechnology',
    modality: 'spectral',
    lasersNm: [355, 405, 488, 561, 637],
    defaultTransform: 'logicle',
    detectors: makeAuroraDetectors().slice(0, 48),
  },
  {
    id: 'standard-biotools-helios-cytof',
    name: 'Standard BioTools Helios (CyTOF)',
    vendor: 'Standard BioTools',
    modality: 'cytof',
    lasersNm: [],
    defaultTransform: 'arcsinh',
    defaultCofactor: 5,
    detectors: [
      { name: 'Y89Di', laserNm: 0, bandpassCenterNm: 89, bandpassWidthNm: 1 },
      { name: 'Nd142Di', laserNm: 0, bandpassCenterNm: 142, bandpassWidthNm: 1 },
      { name: 'Nd145Di', laserNm: 0, bandpassCenterNm: 145, bandpassWidthNm: 1 },
      { name: 'Nd146Di', laserNm: 0, bandpassCenterNm: 146, bandpassWidthNm: 1 },
      { name: 'Sm149Di', laserNm: 0, bandpassCenterNm: 149, bandpassWidthNm: 1 },
      { name: 'Eu151Di', laserNm: 0, bandpassCenterNm: 151, bandpassWidthNm: 1 },
      { name: 'Gd156Di', laserNm: 0, bandpassCenterNm: 156, bandpassWidthNm: 1 },
      { name: 'Yb176Di', laserNm: 0, bandpassCenterNm: 176, bandpassWidthNm: 1 },
      { name: 'Ir191Di', laserNm: 0, bandpassCenterNm: 191, bandpassWidthNm: 1 },
      { name: 'Ir193Di', laserNm: 0, bandpassCenterNm: 193, bandpassWidthNm: 1 },
      { name: 'Pt195Di', laserNm: 0, bandpassCenterNm: 195, bandpassWidthNm: 1 },
    ],
  },
];

export function findFluorophore(
  query: string,
  extra: readonly FluorophoreSpec[] = [],
): FluorophoreSpec | undefined {
  const norm = query.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const all = [...extra, ...BUILTIN_FLUOROPHORES];
  return all.find((f) => {
    const candidates = [f.id, f.name, ...f.aliases];
    return candidates.some((c) => c.toLowerCase().replace(/[^a-z0-9]/g, '') === norm);
  });
}

export function mergeFluorophorePacks(
  customPack: readonly FluorophoreSpec[],
): FluorophoreSpec[] {
  const map = new Map<string, FluorophoreSpec>();
  for (const f of BUILTIN_FLUOROPHORES) map.set(f.id, f);
  for (const f of customPack) map.set(f.id, f);
  return Array.from(map.values());
}

export interface TheoreticalSpilloverResult {
  fluorophores: string[];
  detectors: string[];
  /** Unnormalized predicted detector responses (rows = fluorophores, cols = detectors) */
  rawResponse: number[][];
  /**
   * Normalized spillover matrix (rows = fluorophores, cols = detectors).
   * When fluorophores.length === detectors.length and diagonal response > 0,
   * each row is normalized to its diagonal detector (1.0 on diagonal);
   * otherwise each row is normalized to its peak detector (max = 1.0).
   */
  matrix: number[][];
}

function interpolateSpectrum(
  wavelengths: readonly number[],
  values: readonly number[],
  wl: number,
): number {
  if (wavelengths.length === 0 || values.length === 0) return 0;
  const n = Math.min(wavelengths.length, values.length);
  if (wl < wavelengths[0] || wl > wavelengths[n - 1]) return 0;
  if (wl === wavelengths[0]) return values[0];
  if (wl === wavelengths[n - 1]) return values[n - 1];
  for (let i = 0; i < n - 1; i++) {
    const w0 = wavelengths[i];
    const w1 = wavelengths[i + 1];
    if (wl >= w0 && wl <= w1) {
      const t = (wl - w0) / (w1 - w0);
      return values[i] * (1 - t) + values[i + 1] * t;
    }
  }
  return 0;
}

/**
 * Predict theoretical spillover / detector response matrix from fluorophore
 * excitation & emission spectra and instrument detector laser/bandpass definitions.
 */
export function computeTheoreticalSpillover(
  fluorophores: readonly FluorophoreSpec[],
  detectors: readonly InstrumentDetector[],
): TheoreticalSpilloverResult {
  const nF = fluorophores.length;
  const nD = detectors.length;
  const rawResponse: number[][] = [];
  const matrix: number[][] = [];
  const isSquare = nF === nD && nF > 0;

  for (let i = 0; i < nF; i++) {
    const f = fluorophores[i];
    const rowRaw = new Array<number>(nD).fill(0);

    for (let j = 0; j < nD; j++) {
      const d = detectors[j];
      if (d.laserNm <= 0 || d.bandpassWidthNm <= 0) {
        rowRaw[j] = 0;
        continue;
      }
      const exEff = interpolateSpectrum(
        EXCITATION_WAVELENGTHS_NM,
        f.excitationSpectrum,
        d.laserNm,
      );
      if (exEff <= 1e-6) {
        rowRaw[j] = 0;
        continue;
      }
      // Integrate emission across bandpass [center - width/2, center + width/2] via trapezoidal rule
      const half = d.bandpassWidthNm / 2;
      const start = d.bandpassCenterNm - half;
      const steps = 8;
      const stepNm = d.bandpassWidthNm / steps;
      let integral = 0;
      for (let s = 0; s <= steps; s++) {
        const wl = start + s * stepNm;
        const em = interpolateSpectrum(EMISSION_WAVELENGTHS_NM, f.emissionSpectrum, wl);
        const weight = s === 0 || s === steps ? 0.5 : 1.0;
        integral += weight * em;
      }
      const avgEm = integral / steps;
      rowRaw[j] = Number((exEff * avgEm).toFixed(6));
    }

    rawResponse.push(rowRaw);
    const maxRow = Math.max(...rowRaw, 0);
    const denom = isSquare && rowRaw[i] > 1e-6 ? rowRaw[i] : maxRow;
    const rowNorm =
      denom > 1e-9
        ? rowRaw.map((v) => Number((v / denom).toFixed(4)))
        : new Array<number>(nD).fill(0);
    matrix.push(rowNorm);
  }

  return {
    fluorophores: fluorophores.map((f) => f.id),
    detectors: detectors.map((d) => d.name),
    rawResponse,
    matrix,
  };
}
