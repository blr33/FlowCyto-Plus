import type { MarkerOntologyEntry } from './types.js';

export const BUILTIN_MARKERS: readonly MarkerOntologyEntry[] = [
  { id: 'FSC-A', symbol: 'FSC-A', name: 'Forward Scatter Area', aliases: ['FS-A', 'FSC', 'FS Lin'], category: 'scatter', modalities: ['conventional', 'spectral', 'bead', 'cell_cycle'], expectedPositivePopulations: ['Cells'] },
  { id: 'FSC-H', symbol: 'FSC-H', name: 'Forward Scatter Height', aliases: ['FS-H', 'FSC-Height'], category: 'scatter', modalities: ['conventional', 'spectral', 'bead', 'cell_cycle'], expectedPositivePopulations: ['Singlets'] },
  { id: 'SSC-A', symbol: 'SSC-A', name: 'Side Scatter Area', aliases: ['SS-A', 'SSC', 'SS Lin'], category: 'scatter', modalities: ['conventional', 'spectral', 'bead', 'cell_cycle'], expectedPositivePopulations: ['Cells'] },
  { id: 'LiveDead', symbol: 'Live/Dead', name: 'Fixable Viability Dye', aliases: ['Viability', 'Zombie', 'FVS', 'L/D', 'Cisplatin', 'Pt195', 'DAPI', '7-AAD'], category: 'viability', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Dead Cells (Negative = Live)'] },
  { id: 'CD45', symbol: 'CD45', name: 'PTPRC (Pan-Leukocyte)', aliases: ['LCA', 'Y89Di'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Leukocytes'] },
  { id: 'CD3', symbol: 'CD3', name: 'T-Cell Receptor Complex', aliases: ['CD3e', 'CD3-FITC', 'Gd156Di'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['T Cells'] },
  { id: 'CD4', symbol: 'CD4', name: 'Helper T-Cell Co-Receptor', aliases: ['T4', 'Nd145Di'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['CD4+ T Cells'] },
  { id: 'CD8', symbol: 'CD8', name: 'Cytotoxic T-Cell Co-Receptor', aliases: ['CD8a', 'T8', 'Nd146Di'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['CD8+ T Cells'] },
  { id: 'CD19', symbol: 'CD19', name: 'B-Cell Lineage Antigen', aliases: ['B4', 'Nd142Di'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['B Cells'] },
  { id: 'CD20', symbol: 'CD20', name: 'MS4A1 B-Cell Marker', aliases: ['B1'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Mature B Cells'] },
  { id: 'CD56', symbol: 'CD56', name: 'NCAM1 (NK Cell Marker)', aliases: ['NCAM', 'Yb176Di'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['NK Cells', 'NKT Cells'] },
  { id: 'CD16', symbol: 'CD16', name: 'Fc-gamma RIII', aliases: ['FCGR3A'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Cytotoxic NK', 'Non-Classical Monocytes'] },
  { id: 'CD14', symbol: 'CD14', name: 'LPS Co-Receptor (Monocytes)', aliases: ['Eu151Di'], category: 'lineage', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Monocytes'] },
  { id: 'CD45RA', symbol: 'CD45RA', name: 'Naive/TEMRA Isoform', aliases: ['PTPRC-RA'], category: 'memory', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Naive T', 'TEMRA'] },
  { id: 'CCR7', symbol: 'CCR7', name: 'CD197 Lymph Node Homing', aliases: ['CD197'], category: 'memory', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Naive T', 'Central Memory T'] },
  { id: 'CD25', symbol: 'CD25', name: 'IL-2R alpha', aliases: ['IL2RA', 'Sm149Di'], category: 'activation', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Activated T', 'Tregs'] },
  { id: 'HLA-DR', symbol: 'HLA-DR', name: 'MHC Class II', aliases: ['HLADR', 'MHC-II'], category: 'activation', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['APCs', 'Activated T'] },
  { id: 'PD-1', symbol: 'PD-1', name: 'CD279 Immune Checkpoint', aliases: ['PD1', 'CD279', 'PDCD1'], category: 'checkpoint', modalities: ['conventional', 'spectral', 'cytof'], expectedPositivePopulations: ['Exhausted/Activated T'] },
  { id: 'DNA', symbol: 'DNA', name: 'Stoichiometric DNA Intercalator', aliases: ['PI', 'DAPI', 'Ir191Di', 'Ir193Di', '7-AAD'], category: 'dna', modalities: ['conventional', 'cytof', 'cell_cycle'], expectedPositivePopulations: ['Nucleated Cells', 'G0/G1', 'S', 'G2/M'] },
  { id: 'CFSE', symbol: 'CFSE', name: 'Cell Proliferation Tracking Dye', aliases: ['CTV', 'CellTrace'], category: 'proliferation', modalities: ['conventional', 'cell_cycle'], expectedPositivePopulations: ['Dividing Generations G0..Gn'] },
  { id: 'BeadID', symbol: 'Bead-APC', name: 'Multiplex Bead Classification Channel', aliases: ['APC-Bead', 'Classification'], category: 'bead', modalities: ['bead'], expectedPositivePopulations: ['Cytokine Bead Analyte Panels'] },
  { id: 'ReporterPE', symbol: 'Reporter-PE', name: 'Multiplex Bead Reporter Channel', aliases: ['PE-Reporter', 'Analyte-PE'], category: 'bead', modalities: ['bead'], expectedPositivePopulations: ['Analyte Signal'] },
];

export function matchMarkerOntology(label: string): MarkerOntologyEntry | undefined {
  const clean = label.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) return undefined;

  // Pass 1: exact match on id, symbol, name, or alias (avoids CD197 matching CD19 or CD45RA matching CD45)
  for (const m of BUILTIN_MARKERS) {
    const keys = [m.id, m.symbol, m.name, ...m.aliases].map((s) =>
      s.toLowerCase().replace(/[^a-z0-9]/g, ''),
    );
    if (keys.some((k) => k === clean)) return m;
  }

  // Pass 2: longest substring match (e.g., "CD3-FITC" -> "cd3", "Live/Dead Aqua" -> "livedead")
  let best: MarkerOntologyEntry | undefined;
  let bestLen = 0;
  for (const m of BUILTIN_MARKERS) {
    const keys = [m.id, m.symbol, m.name, ...m.aliases].map((s) =>
      s.toLowerCase().replace(/[^a-z0-9]/g, ''),
    );
    for (const k of keys) {
      if (k.length >= 2 && clean.includes(k) && k.length > bestLen) {
        best = m;
        bestLen = k.length;
      }
    }
  }
  return best;
}
