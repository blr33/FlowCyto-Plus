export type CytometryModality =
  | 'conventional'
  | 'spectral'
  | 'cytof'
  | 'bead'
  | 'cell_cycle';

export interface FluorophoreSpec {
  id: string;
  name: string;
  aliases: string[];
  exMaxNm: number;
  emMaxNm: number;
  recommendedLaserNm: number;
  colorHex: string;
  stainIndex: 'low' | 'moderate' | 'bright' | 'very-bright';
  /** Normalized emission intensities sampled at wavelengths 360..840 nm (step 20 nm, 25 points) */
  emissionSpectrum: number[];
  /** Normalized excitation intensities sampled at wavelengths 340..700 nm (step 20 nm, 19 points) */
  excitationSpectrum: number[];
  notes?: string;
}

export interface InstrumentDetector {
  name: string;
  laserNm: number;
  bandpassCenterNm: number;
  bandpassWidthNm: number;
  defaultFluorophores?: string[];
}

export interface InstrumentPreset {
  id: string;
  name: string;
  vendor: string;
  modality: CytometryModality;
  lasersNm: number[];
  defaultTransform: 'logicle' | 'arcsinh' | 'linear';
  defaultCofactor?: number;
  detectors: InstrumentDetector[];
}

export interface MarkerOntologyEntry {
  id: string;
  symbol: string;
  name: string;
  aliases: string[];
  category:
    | 'scatter'
    | 'viability'
    | 'lineage'
    | 'memory'
    | 'activation'
    | 'checkpoint'
    | 'cytokine'
    | 'proliferation'
    | 'dna'
    | 'bead'
    | 'cytof_qc';
  modalities: CytometryModality[];
  expectedPositivePopulations: string[];
}

export interface GatingTemplateStep {
  id: string;
  name: string;
  parentId: string | null;
  xMarker: string;
  yMarker?: string;
  gateType: 'polygon' | 'rectangle' | 'quadrant' | 'ellipse' | 'range' | 'boolean';
  description: string;
  /** Optional default normalized coordinates (0..1 in display space) when no adaptive fit is requested */
  defaultBounds?: {
    xMin?: number;
    xMax?: number;
    yMin?: number;
    yMax?: number;
    polygon?: Array<[number, number]>;
    quadrantCenter?: [number, number];
  };
  booleanOp?: 'AND' | 'OR' | 'NOT';
  booleanRefs?: string[];
}

export interface GatingTemplatePack {
  id: string;
  name: string;
  version: string;
  modality: CytometryModality;
  description: string;
  recommendedTransform: 'logicle' | 'arcsinh' | 'linear';
  cofactor?: number;
  steps: GatingTemplateStep[];
}

export interface SyntheticChannelSpec {
  name: string;
  stain: string;
  range: number;
  voltage?: number;
  gain?: number;
  display?: 'LIN' | 'LOG';
}

export interface SyntheticFixtureBundle {
  id: string;
  name: string;
  modality: CytometryModality;
  description: string;
  files: Record<string, Uint8Array>;
  groundTruth?: {
    spilloverMatrix?: { channels: string[]; matrix: number[][] };
    spectralSignatures?: {
      detectors: string[];
      fluorophores: string[];
      /** rows = detectors, cols = fluorophores */
      matrix: number[][];
    };
    expectedPopulations?: Record<string, number>;
    anomalyTimeRange?: [number, number];
  };
}
