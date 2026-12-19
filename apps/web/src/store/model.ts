import type * as c from '@flowcyto/cyto-core';
import type { Zoom } from './zoom';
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
  residual?: number;
  derived?: Derived[];
  eventKey?: string;
  /** User-defined sample group, e.g. a condition (fork). */
  group?: string;
};
export type Study = {
  fixture: Fixture | 'local';
  samples: Sample[];
  comp?: CompensationMatrix;
  model?: SpectralUnmixingModel;
  workspace: c.FlowCytoWorkspace;
  views?: Record<string, View>;
  layout?: Layout;
  restored?: { index: number; gateId: string; exclude: boolean; disabledComp?: CompensationMatrix };
};
export type View = {
  x: string;
  y: string;
  tx: TransformSpec;
  ty: TransformSpec;
  type: c.WorkspacePlotSpec['plotType'];
  /** Visible window in normalized display space; absent means the full scale. View-only, never saved into gates. */
  zoom?: Zoom;
};
export type Derived = { name: string; indices: number[]; ids: number[] };
export type Layout = {
  /** `view`, when present, gives the panel its own axes, scales and plot type. */
  panels: {
    title: string;
    sample: number;
    gateId: string;
    histogram: boolean;
    view?: View;
    /** Histogram color for the panel's own population (fork). */
    color?: string;
    /** Extra populations overlaid on a histogram panel (fork). */
    layers?: { sample: number; gateId: string; color?: string }[];
    /** 0-100: vertical stagger between overlaid histograms (fork). */
    offset?: number;
  }[];
  /** Columns in the figure grid (default 2). */
  cols?: number;
  marker: string;
  overlay: boolean;
  dark: boolean;
  view: View;
};
export const viewKey = (index: number, id: string) => JSON.stringify([index, id]);
export const studioKey = 'flowcyto.studio.v1';
export function snapshot(
  study: Study,
  index: number,
  exclude = false,
  gateId = 'root',
  view?: View,
  disabledComp?: CompensationMatrix,
) {
  const { workspace, samples, comp, model } = study;
  const updatedAt = new Date().toISOString();
  // provenance.params is schema-preserving even when a core client reserializes the JSON.
  const params = {
    fixture: study.fixture,
    index,
    gateId,
    exclude,
    disabledComp,
    views: { ...study.views, ...(view && { [viewKey(index, gateId)]: view }) },
    layout: study.layout,
    sampleGates: Object.fromEntries(samples.map((s, i) => [i, s.gates])),
    eventKeys: samples.map((s) => s.eventKey),
    derived: samples.map((s) => s.derived ?? []),
    sampleGroups: samples.map((s) => s.group ?? ''),
  };
  return {
    ...workspace,
    provenance: [
      ...workspace.provenance.filter((p) => p.tool !== studioKey),
      {
        timestamp: updatedAt,
        tool: studioKey,
        actor: 'user' as const,
        summary: 'Studio workspace state',
        params,
      },
    ],
    updatedAt,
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
