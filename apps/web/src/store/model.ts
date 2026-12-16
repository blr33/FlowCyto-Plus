import type * as c from '@flowcyto/cyto-core';
import type {
  FcsDataset as Data,
  GateNode as Gate,
  TransformSpec,
  CompensationMatrix,
  SpectralUnmixingModel,
} from '@flowcyto/cyto-core';
export const fixtures = {
  pbmc: '10-Color PBMC + Comp + FMO',
  spectral: 'Cytek Aurora 16-Detector',
  cytof: 'Helios CyTOF PBMC',
  cycle: 'Cell Cycle (PI) + CFSE',
  beads: 'LEGENDplex 6-Plex Beads',
};
export type Fixture = keyof typeof fixtures;
export type Sample = {
  raw: Data;
  data: Data;
  name: string;
  role: NonNullable<c.WorkspaceSampleRef['role']>;
  qc: c.QcResult;
  gates: Gate[];
};
export type Study = {
  fixture: Fixture | 'local';
  samples: Sample[];
  comp?: CompensationMatrix;
  model?: SpectralUnmixingModel;
  residual?: number;
  workspace: c.FlowCytoWorkspace;
};
export type View = {
  x: string;
  y: string;
  tx: TransformSpec;
  ty: TransformSpec;
  type: c.WorkspacePlotSpec['plotType'];
};
export function snapshot(study: Study, index: number) {
  const { workspace, samples, comp, model } = study;
  return {
    ...workspace,
    updatedAt: new Date().toISOString(),
    gates: samples[index].gates,
    compensationMatrices: comp ? [comp] : [],
    unmixingModels: model ? [model] : [],
    samples: samples.map(({ raw, data, qc, role }, i) => ({
      id: String(i),
      name: raw.sampleName,
      groupId: workspace.groups[0]?.id ?? 'all_samples',
      modality: data.modality,
      role,
      eventCount: data.eventCount,
      qcPassed: qc.passed,
      qcGoodFraction: qc.goodEventFraction,
      compensationId: comp?.id,
      unmixingId: model?.id,
    })),
  };
}
