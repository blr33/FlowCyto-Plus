import type {
  CytometryModality,
  FluorophoreSpec,
  GatingTemplatePack,
  GatingTemplateStep,
} from './types.js';

export const BUILTIN_GATING_TEMPLATES: readonly GatingTemplatePack[] = [
  {
    id: 'pbmc-10color-standard',
    name: 'Human PBMC 10-Color Immunophenotyping',
    version: '1.0.0',
    modality: 'conventional',
    description:
      'Canonical lymphoid/myeloid hierarchy: Scatter → Singlets → Live → Lymphocytes → T/B/NK → CD4/CD8 → Naive/CM/EM/TEMRA',
    recommendedTransform: 'logicle',
    steps: [
      {
        id: 'cells',
        name: 'Cells (Non-Debris)',
        parentId: null,
        xMarker: 'FSC-A',
        yMarker: 'SSC-A',
        gateType: 'polygon',
        description: 'Exclude low FSC/SSC debris',
      },
      {
        id: 'singlets',
        name: 'Singlets',
        parentId: 'cells',
        xMarker: 'FSC-A',
        yMarker: 'FSC-H',
        gateType: 'polygon',
        description: 'Exclude cell doublets along the FSC-A vs FSC-H diagonal',
      },
      {
        id: 'live',
        name: 'Live Cells',
        parentId: 'singlets',
        xMarker: 'Live/Dead',
        yMarker: 'SSC-A',
        gateType: 'rectangle',
        description: 'Viability dye negative live cells',
      },
      {
        id: 'lymphocytes',
        name: 'Lymphocytes',
        parentId: 'live',
        xMarker: 'FSC-A',
        yMarker: 'SSC-A',
        gateType: 'polygon',
        description: 'Low-SSC lymphoid cluster',
      },
      {
        id: 'monocytes',
        name: 'Monocytes (CD14+)',
        parentId: 'live',
        xMarker: 'CD14',
        yMarker: 'SSC-A',
        gateType: 'rectangle',
        description: 'CD14+ myeloid monocytes',
      },
      {
        id: 't_cells',
        name: 'T Cells (CD3+)',
        parentId: 'lymphocytes',
        xMarker: 'CD3',
        yMarker: 'CD19',
        gateType: 'rectangle',
        description: 'CD3+ CD19- T lymphocytes',
      },
      {
        id: 'b_cells',
        name: 'B Cells (CD19+)',
        parentId: 'lymphocytes',
        xMarker: 'CD3',
        yMarker: 'CD19',
        gateType: 'rectangle',
        description: 'CD3- CD19+ B lymphocytes',
      },
      {
        id: 'nk_cells',
        name: 'NK Cells (CD3- CD56+)',
        parentId: 'lymphocytes',
        xMarker: 'CD3',
        yMarker: 'CD56',
        gateType: 'rectangle',
        description: 'CD3- CD56+ Natural Killer cells',
      },
      {
        id: 'cd4_t',
        name: 'CD4+ Helper T',
        parentId: 't_cells',
        xMarker: 'CD4',
        yMarker: 'CD8',
        gateType: 'rectangle',
        description: 'CD4+ CD8- Helper T cells',
      },
      {
        id: 'cd8_t',
        name: 'CD8+ Cytotoxic T',
        parentId: 't_cells',
        xMarker: 'CD4',
        yMarker: 'CD8',
        gateType: 'rectangle',
        description: 'CD4- CD8+ Cytotoxic T cells',
      },
      {
        id: 'cd4_memory_quad',
        name: 'CD4 Memory (CD45RA / CCR7)',
        parentId: 'cd4_t',
        xMarker: 'CD45RA',
        yMarker: 'CCR7',
        gateType: 'quadrant',
        description: 'Naive (RA+CCR7+), CM (RA-CCR7+), EM (RA-CCR7-), TEMRA (RA+CCR7-)',
      },
    ],
  },
  {
    id: 'cytof-helios-lineage',
    name: 'CyTOF Helios PBMC Lineage Panel',
    version: '1.0.0',
    modality: 'cytof',
    description:
      'Mass cytometry cleanup & lineage gating using Arcsinh(cofactor=5): DNA1/DNA2 → Event_length singlets → Cisplatin- Live → CD45+ → CD3/CD19/CD14/CD56',
    recommendedTransform: 'arcsinh',
    cofactor: 5,
    steps: [
      {
        id: 'dna_intact',
        name: 'Intact Nucleated (Ir191+ Ir193+)',
        parentId: null,
        xMarker: 'Ir191Di',
        yMarker: 'Ir193Di',
        gateType: 'ellipse',
        description: 'Iridium DNA intercalator double-positive intact cells',
      },
      {
        id: 'cytof_singlets',
        name: 'Singlets (Event_length)',
        parentId: 'dna_intact',
        xMarker: 'Event_length',
        yMarker: 'Ir191Di',
        gateType: 'rectangle',
        description: 'Exclude long ion-cloud doublets',
      },
      {
        id: 'cytof_live',
        name: 'Live (Cisplatin- CD45+)',
        parentId: 'cytof_singlets',
        xMarker: 'Cisplatin',
        yMarker: 'CD45',
        gateType: 'rectangle',
        description: 'Cisplatin-negative CD45+ live leukocytes',
      },
      {
        id: 'cytof_t',
        name: 'CD3+ T Cells',
        parentId: 'cytof_live',
        xMarker: 'CD3',
        yMarker: 'CD19',
        gateType: 'rectangle',
        description: 'CD3+ CD19- T cells',
      },
    ],
  },
  {
    id: 'cell-cycle-dna',
    name: 'Cell Cycle DNA Content (PI / DAPI)',
    version: '1.0.0',
    modality: 'cell_cycle',
    description: 'Singlets DNA-A vs DNA-H doublet exclusion followed by G0/G1, S, G2/M modeling',
    recommendedTransform: 'linear',
    steps: [
      {
        id: 'cc_singlets',
        name: 'DNA Singlets',
        parentId: null,
        xMarker: 'PI-A',
        yMarker: 'PI-H',
        gateType: 'polygon',
        description: 'Exclude G1-G1 doublets masquerading as G2/M',
      },
      {
        id: 'g0g1',
        name: 'G0/G1 (2N)',
        parentId: 'cc_singlets',
        xMarker: 'PI-A',
        gateType: 'range',
        description: '2N diploid DNA peak',
      },
      {
        id: 'g2m',
        name: 'G2/M (4N)',
        parentId: 'cc_singlets',
        xMarker: 'PI-A',
        gateType: 'range',
        description: '4N tetraploid DNA peak',
      },
    ],
  },
  {
    id: 'spectral-12color-immunophenotyping',
    name: 'Spectral 12-Color T/B/NK/Myeloid Panel',
    version: '1.0.0',
    modality: 'spectral',
    description:
      'Full-spectrum unmixed PBMC immunophenotyping (Aurora / ID7000 / FACSymphony A5 SE) with autofluorescence extraction: Scatter → Singlets → Live → CD45+ → Lymphocytes / Myeloid → T (CD4/CD8/Memory/Activation) / B / NK',
    recommendedTransform: 'logicle',
    steps: [
      {
        id: 'spec_cells',
        name: 'Cells (Non-Debris)',
        parentId: null,
        xMarker: 'FSC-A',
        yMarker: 'SSC-A',
        gateType: 'polygon',
        description: 'Exclude small debris and optical noise',
      },
      {
        id: 'spec_singlets',
        name: 'Singlets',
        parentId: 'spec_cells',
        xMarker: 'FSC-A',
        yMarker: 'FSC-H',
        gateType: 'polygon',
        description: 'Exclude doublets along the FSC-A vs FSC-H diagonal',
      },
      {
        id: 'spec_live',
        name: 'Live Cells',
        parentId: 'spec_singlets',
        xMarker: 'Live/Dead',
        yMarker: 'SSC-A',
        gateType: 'rectangle',
        description: 'Viability-negative live cells',
      },
      {
        id: 'spec_cd45',
        name: 'Leukocytes (CD45+)',
        parentId: 'spec_live',
        xMarker: 'CD45',
        yMarker: 'SSC-A',
        gateType: 'rectangle',
        description: 'Pan-leukocyte CD45+ gate',
      },
      {
        id: 'spec_myeloid',
        name: 'Myeloid / Monocytes (CD14+)',
        parentId: 'spec_cd45',
        xMarker: 'CD14',
        yMarker: 'HLA-DR',
        gateType: 'rectangle',
        description: 'CD14+ HLA-DR+ myeloid monocytes',
      },
      {
        id: 'spec_lymph',
        name: 'Lymphocytes',
        parentId: 'spec_cd45',
        xMarker: 'FSC-A',
        yMarker: 'SSC-A',
        gateType: 'polygon',
        description: 'Low-SSC lymphoid population',
      },
      {
        id: 'spec_t',
        name: 'T Cells (CD3+)',
        parentId: 'spec_lymph',
        xMarker: 'CD3',
        yMarker: 'CD19',
        gateType: 'rectangle',
        description: 'CD3+ CD19- T lymphocytes',
      },
      {
        id: 'spec_b',
        name: 'B Cells (CD19+)',
        parentId: 'spec_lymph',
        xMarker: 'CD3',
        yMarker: 'CD19',
        gateType: 'rectangle',
        description: 'CD3- CD19+ B lymphocytes',
      },
      {
        id: 'spec_nk',
        name: 'NK Cells (CD3- CD56+)',
        parentId: 'spec_lymph',
        xMarker: 'CD3',
        yMarker: 'CD56',
        gateType: 'rectangle',
        description: 'CD3- CD56+ Natural Killer cells',
      },
      {
        id: 'spec_cd4',
        name: 'CD4+ T Cells',
        parentId: 'spec_t',
        xMarker: 'CD4',
        yMarker: 'CD8',
        gateType: 'rectangle',
        description: 'CD4+ CD8- helper T cells',
      },
      {
        id: 'spec_cd8',
        name: 'CD8+ T Cells',
        parentId: 'spec_t',
        xMarker: 'CD4',
        yMarker: 'CD8',
        gateType: 'rectangle',
        description: 'CD4- CD8+ cytotoxic T cells',
      },
      {
        id: 'spec_cd4_mem',
        name: 'CD4 Memory (CD45RA / CCR7)',
        parentId: 'spec_cd4',
        xMarker: 'CD45RA',
        yMarker: 'CCR7',
        gateType: 'quadrant',
        description: 'Memory differentiation quadrants',
      },
      {
        id: 'spec_cd8_exhaust',
        name: 'Activated / PD-1+ CD8',
        parentId: 'spec_cd8',
        xMarker: 'PD-1',
        yMarker: 'HLA-DR',
        gateType: 'quadrant',
        description: 'Activation and checkpoint co-expression',
      },
    ],
  },
  {
    id: 'cfse-proliferation-tracking',
    name: 'CFSE / CellTrace Proliferation Tracking',
    version: '1.0.0',
    modality: 'cell_cycle',
    description:
      'Lymphocyte scatter → Singlets → Live → CFSE/CTV undivided (G0) and divided (G1..Gn) proliferation gates',
    recommendedTransform: 'logicle',
    steps: [
      {
        id: 'cfse_cells',
        name: 'Lymphocytes / Blasts',
        parentId: null,
        xMarker: 'FSC-A',
        yMarker: 'SSC-A',
        gateType: 'polygon',
        description: 'Include proliferating lymphoblasts with elevated FSC/SSC',
      },
      {
        id: 'cfse_singlets',
        name: 'Singlets',
        parentId: 'cfse_cells',
        xMarker: 'FSC-A',
        yMarker: 'FSC-H',
        gateType: 'polygon',
        description: 'Exclude doublets prior to dye-dilution quantification',
      },
      {
        id: 'cfse_undivided',
        name: 'Undivided (G0)',
        parentId: 'cfse_singlets',
        xMarker: 'CFSE',
        gateType: 'range',
        description: 'Parent undivided CFSE-bright peak',
      },
      {
        id: 'cfse_divided',
        name: 'Divided (G1..Gn)',
        parentId: 'cfse_singlets',
        xMarker: 'CFSE',
        gateType: 'range',
        description: 'Cells with >= 1 halving division below G0',
      },
    ],
  },
  {
    id: 'multiplex-bead-panel',
    name: 'Multiplex Cytokine Bead Assay (LEGENDplex / CBA)',
    version: '1.0.0',
    modality: 'bead',
    description: 'Gate Bead A/B populations on FSC/SSC and resolve analyte clusters on APC vs Reporter PE',
    recommendedTransform: 'logicle',
    steps: [
      {
        id: 'beads_a',
        name: 'Bead Population A',
        parentId: null,
        xMarker: 'FSC-A',
        yMarker: 'SSC-A',
        gateType: 'ellipse',
        description: 'Smaller bead size class A',
      },
      {
        id: 'beads_b',
        name: 'Bead Population B',
        parentId: null,
        xMarker: 'FSC-A',
        yMarker: 'SSC-A',
        gateType: 'ellipse',
        description: 'Larger bead size class B',
      },
    ],
  },
];

export function mergeGatingTemplates(
  customPacks: readonly GatingTemplatePack[],
): GatingTemplatePack[] {
  const map = new Map<string, GatingTemplatePack>();
  for (const t of BUILTIN_GATING_TEMPLATES) map.set(t.id, t);
  for (const t of customPacks) map.set(t.id, t);
  return Array.from(map.values());
}

const VALID_MODALITIES = new Set<CytometryModality>([
  'conventional',
  'spectral',
  'cytof',
  'bead',
  'cell_cycle',
]);

const VALID_GATE_TYPES = new Set<GatingTemplateStep['gateType']>([
  'polygon',
  'rectangle',
  'quadrant',
  'ellipse',
  'range',
  'boolean',
]);

const VALID_TRANSFORMS = new Set(['logicle', 'arcsinh', 'linear']);
const VALID_STAIN_INDICES = new Set(['low', 'moderate', 'bright', 'very-bright']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v: unknown, path: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new Error(`Invalid pack schema at ${path}: expected non-empty string`);
  }
  return v;
}

function assertFiniteNumber(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`Invalid pack schema at ${path}: expected finite number`);
  }
  return v;
}

function assertNumberArray(v: unknown, path: string, expectedLen?: number): number[] {
  if (!Array.isArray(v)) {
    throw new Error(`Invalid pack schema at ${path}: expected number[]`);
  }
  if (expectedLen !== undefined && v.length !== expectedLen) {
    throw new Error(
      `Invalid pack schema at ${path}: expected length ${expectedLen}, got ${v.length}`,
    );
  }
  return v.map((n, idx) => assertFiniteNumber(n, `${path}[${idx}]`));
}

/**
 * Validate and parse a custom `.flowcyto/templates.json` pack (JSON string or parsed object).
 * Accepts either a top-level array of template packs or `{ templates: [...] }`.
 */
export function parseCustomTemplatesPack(input: string | unknown): GatingTemplatePack[] {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new Error(
        `Failed to parse custom templates JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (isRecord(raw) && Array.isArray(raw.templates)) {
    items = raw.templates;
  } else {
    throw new Error(
      'Invalid custom templates pack: expected an array or an object with a "templates" array',
    );
  }

  return items.map((item, tIdx) => {
    const base = `templates[${tIdx}]`;
    if (!isRecord(item)) {
      throw new Error(`Invalid pack schema at ${base}: expected object`);
    }
    const id = assertNonEmptyString(item.id, `${base}.id`);
    const name = assertNonEmptyString(item.name, `${base}.name`);
    const version = assertNonEmptyString(item.version ?? '1.0.0', `${base}.version`);
    const modality = assertNonEmptyString(item.modality, `${base}.modality`) as CytometryModality;
    if (!VALID_MODALITIES.has(modality)) {
      throw new Error(`Invalid pack schema at ${base}.modality: unknown modality "${modality}"`);
    }
    const description =
      typeof item.description === 'string' ? item.description : '';
    const recommendedTransform = assertNonEmptyString(
      item.recommendedTransform ?? 'logicle',
      `${base}.recommendedTransform`,
    ) as GatingTemplatePack['recommendedTransform'];
    if (!VALID_TRANSFORMS.has(recommendedTransform)) {
      throw new Error(
        `Invalid pack schema at ${base}.recommendedTransform: "${recommendedTransform}"`,
      );
    }
    const cofactor =
      item.cofactor !== undefined
        ? assertFiniteNumber(item.cofactor, `${base}.cofactor`)
        : undefined;
    if (cofactor !== undefined && cofactor <= 0) {
      throw new Error(`Invalid pack schema at ${base}.cofactor: expected positive number`);
    }

    if (!Array.isArray(item.steps) || item.steps.length === 0) {
      throw new Error(`Invalid pack schema at ${base}.steps: expected non-empty array`);
    }

    const seenIds = new Set<string>();
    const steps: GatingTemplateStep[] = item.steps.map((s, sIdx) => {
      const sPath = `${base}.steps[${sIdx}]`;
      if (!isRecord(s)) {
        throw new Error(`Invalid pack schema at ${sPath}: expected object`);
      }
      const sId = assertNonEmptyString(s.id, `${sPath}.id`);
      if (seenIds.has(sId)) {
        throw new Error(`Invalid pack schema at ${sPath}.id: duplicate step id "${sId}"`);
      }
      seenIds.add(sId);
      const sName = assertNonEmptyString(s.name, `${sPath}.name`);
      const parentId =
        s.parentId === null || s.parentId === undefined
          ? null
          : assertNonEmptyString(s.parentId, `${sPath}.parentId`);
      const gateType = assertNonEmptyString(
        s.gateType,
        `${sPath}.gateType`,
      ) as GatingTemplateStep['gateType'];
      if (!VALID_GATE_TYPES.has(gateType)) {
        throw new Error(`Invalid pack schema at ${sPath}.gateType: unknown "${gateType}"`);
      }
      const xMarker =
        gateType === 'boolean' && (s.xMarker === undefined || s.xMarker === '')
          ? ''
          : assertNonEmptyString(s.xMarker, `${sPath}.xMarker`);
      const yMarker =
        s.yMarker !== undefined ? assertNonEmptyString(s.yMarker, `${sPath}.yMarker`) : undefined;
      const sDesc = typeof s.description === 'string' ? s.description : '';

      const step: GatingTemplateStep = {
        id: sId,
        name: sName,
        parentId,
        xMarker,
        yMarker,
        gateType,
        description: sDesc,
      };
      if (s.defaultBounds !== undefined) {
        if (!isRecord(s.defaultBounds)) {
          throw new Error(`Invalid pack schema at ${sPath}.defaultBounds: expected object`);
        }
        const db: NonNullable<GatingTemplateStep['defaultBounds']> = {};
        if (s.defaultBounds.xMin !== undefined) {
          db.xMin = assertFiniteNumber(s.defaultBounds.xMin, `${sPath}.defaultBounds.xMin`);
        }
        if (s.defaultBounds.xMax !== undefined) {
          db.xMax = assertFiniteNumber(s.defaultBounds.xMax, `${sPath}.defaultBounds.xMax`);
        }
        if (s.defaultBounds.yMin !== undefined) {
          db.yMin = assertFiniteNumber(s.defaultBounds.yMin, `${sPath}.defaultBounds.yMin`);
        }
        if (s.defaultBounds.yMax !== undefined) {
          db.yMax = assertFiniteNumber(s.defaultBounds.yMax, `${sPath}.defaultBounds.yMax`);
        }
        if (s.defaultBounds.polygon !== undefined) {
          if (!Array.isArray(s.defaultBounds.polygon) || s.defaultBounds.polygon.length < 3) {
            throw new Error(`Invalid pack schema at ${sPath}.defaultBounds.polygon: expected >= 3 vertices`);
          }
          db.polygon = s.defaultBounds.polygon.map((pt, pIdx) => {
            const pair = assertNumberArray(pt, `${sPath}.defaultBounds.polygon[${pIdx}]`, 2);
            return [pair[0], pair[1]] as [number, number];
          });
        }
        if (s.defaultBounds.quadrantCenter !== undefined) {
          const pair = assertNumberArray(
            s.defaultBounds.quadrantCenter,
            `${sPath}.defaultBounds.quadrantCenter`,
            2,
          );
          db.quadrantCenter = [pair[0], pair[1]];
        }
        step.defaultBounds = db;
      }
      if (s.booleanOp !== undefined) {
        if (s.booleanOp !== 'AND' && s.booleanOp !== 'OR' && s.booleanOp !== 'NOT') {
          throw new Error(`Invalid pack schema at ${sPath}.booleanOp`);
        }
        step.booleanOp = s.booleanOp;
      }
      if (s.booleanRefs !== undefined) {
        if (!Array.isArray(s.booleanRefs) || !s.booleanRefs.every((r) => typeof r === 'string' && r.trim().length > 0)) {
          throw new Error(`Invalid pack schema at ${sPath}.booleanRefs: expected non-empty string[]`);
        }
        step.booleanRefs = s.booleanRefs;
      }
      if (gateType === 'boolean' && (!step.booleanRefs || step.booleanRefs.length === 0)) {
        throw new Error(`Invalid pack schema at ${sPath}.booleanRefs: boolean step requires at least one reference`);
      }
      return step;
    });

    // Build valid emitted gate IDs (quadrant steps expand into `${id}_q1.._q4`)
    const validTargetIds = new Set<string>();
    const targetToStep = new Map<string, GatingTemplateStep>();
    for (const step of steps) {
      if (step.gateType === 'quadrant') {
        for (const q of ['_q1', '_q2', '_q3', '_q4']) {
          const qId = `${step.id}${q}`;
          validTargetIds.add(qId);
          targetToStep.set(qId, step);
        }
      } else {
        validTargetIds.add(step.id);
        targetToStep.set(step.id, step);
      }
    }

    // Verify all parentIds and booleanRefs reference defined emitted gate IDs
    for (const step of steps) {
      if (step.parentId !== null && step.parentId !== 'root' && !validTargetIds.has(step.parentId)) {
        throw new Error(
          `Invalid pack schema at ${base}: step "${step.id}" references unknown parentId "${step.parentId}"`,
        );
      }
      if (step.booleanRefs) {
        for (const ref of step.booleanRefs) {
          if (!validTargetIds.has(ref)) {
            throw new Error(
              `Invalid pack schema at ${base}: step "${step.id}" references unknown booleanRef "${ref}"`,
            );
          }
        }
      }
    }

    // Detect cycles across parentId and booleanRefs using 3-color DFS
    const color = new Map<string, 1 | 2>();
    const visit = (step: GatingTemplateStep) => {
      const st = color.get(step.id);
      if (st === 1) {
        throw new Error(`Invalid pack schema at ${base}: cycle detected involving step "${step.id}"`);
      }
      if (st === 2) return;
      color.set(step.id, 1);
      if (step.parentId && targetToStep.has(step.parentId)) {
        visit(targetToStep.get(step.parentId)!);
      }
      if (step.booleanRefs) {
        for (const ref of step.booleanRefs) {
          if (targetToStep.has(ref)) visit(targetToStep.get(ref)!);
        }
      }
      color.set(step.id, 2);
    };
    for (const step of steps) visit(step);

    return {
      id,
      name,
      version,
      modality,
      description,
      recommendedTransform,
      cofactor,
      steps,
    };
  });
}

/**
 * Validate and parse a custom `.flowcyto/fluorophores.json` pack (JSON string or parsed object).
 * Accepts either a top-level array of fluorophore specs or `{ fluorophores: [...] }`.
 */
export function parseCustomFluorophoresPack(input: string | unknown): FluorophoreSpec[] {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new Error(
        `Failed to parse custom fluorophores JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (isRecord(raw) && Array.isArray(raw.fluorophores)) {
    items = raw.fluorophores;
  } else {
    throw new Error(
      'Invalid custom fluorophores pack: expected an array or an object with a "fluorophores" array',
    );
  }

  return items.map((item, idx) => {
    const base = `fluorophores[${idx}]`;
    if (!isRecord(item)) {
      throw new Error(`Invalid pack schema at ${base}: expected object`);
    }
    const id = assertNonEmptyString(item.id, `${base}.id`);
    const name = assertNonEmptyString(item.name, `${base}.name`);
    const aliases =
      item.aliases === undefined
        ? []
        : Array.isArray(item.aliases) && item.aliases.every((a) => typeof a === 'string')
          ? (item.aliases as string[])
          : (() => {
              throw new Error(`Invalid pack schema at ${base}.aliases: expected string[]`);
            })();
    const exMaxNm = assertFiniteNumber(item.exMaxNm, `${base}.exMaxNm`);
    const emMaxNm = assertFiniteNumber(item.emMaxNm, `${base}.emMaxNm`);
    const recommendedLaserNm = assertFiniteNumber(
      item.recommendedLaserNm,
      `${base}.recommendedLaserNm`,
    );
    const colorHex = assertNonEmptyString(item.colorHex, `${base}.colorHex`);
    const stainIndex = assertNonEmptyString(
      item.stainIndex ?? 'moderate',
      `${base}.stainIndex`,
    ) as FluorophoreSpec['stainIndex'];
    if (!VALID_STAIN_INDICES.has(stainIndex)) {
      throw new Error(`Invalid pack schema at ${base}.stainIndex: "${stainIndex}"`);
    }
    const emissionSpectrum = assertNumberArray(
      item.emissionSpectrum,
      `${base}.emissionSpectrum`,
      25,
    );
    const excitationSpectrum = assertNumberArray(
      item.excitationSpectrum,
      `${base}.excitationSpectrum`,
      19,
    );
    const notes = typeof item.notes === 'string' ? item.notes : undefined;

    return {
      id,
      name,
      aliases,
      exMaxNm,
      emMaxNm,
      recommendedLaserNm,
      colorHex,
      stainIndex,
      emissionSpectrum,
      excitationSpectrum,
      notes,
    };
  });
}
