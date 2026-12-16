import type { FcsDataset } from '../types.js';
import { parseFcs, writeMultiDatasetFcs, type WriteFcsOptions } from './fcs.js';

export interface LmdArchive {
  /** All datasets contained in the Beckman Coulter .lmd file (ordered as stored) */
  datasets: FcsDataset[];
  /** Primary listmode dataset (typically the highest-version / 32-bit float dataset, e.g. FCS 3.0+) */
  primary: FcsDataset;
  /** Index of primary dataset in `datasets` */
  primaryIndex: number;
}

/**
 * Parse a Beckman Coulter `.lmd` file (multi-dataset FCS chained via `$NEXTDATA`,
 * commonly storing an FCS 2.0 compatibility dataset followed by an FCS 3.0/3.1 high-resolution dataset).
 */
export function parseLmd(input: Uint8Array | ArrayBuffer): LmdArchive {
  const first = parseFcs(input);
  const extras = first.extraDatasets ? [...first.extraDatasets] : [];
  const cleanFirst: FcsDataset = { ...first };
  delete cleanFirst.extraDatasets;

  const datasets = [cleanFirst, ...extras];

  // Prefer the last FCS 3.x float dataset (standard Beckman Coulter LMD convention), else largest eventCount
  let primaryIndex = 0;
  for (let i = 0; i < datasets.length; i++) {
    const ds = datasets[i];
    const cur = datasets[primaryIndex];
    const dsIsFcs3 = ds.version.startsWith('FCS3');
    const curIsFcs3 = cur.version.startsWith('FCS3');
    if (dsIsFcs3 && !curIsFcs3) {
      primaryIndex = i;
    } else if (dsIsFcs3 === curIsFcs3 && ds.dataType === 'F' && cur.dataType !== 'F') {
      primaryIndex = i;
    } else if (ds.eventCount > cur.eventCount) {
      primaryIndex = i;
    }
  }

  return {
    datasets,
    primary: datasets[primaryIndex],
    primaryIndex,
  };
}

/**
 * Serialize one or more datasets into a Beckman Coulter `.lmd` multi-dataset file.
 * If only a single dataset is provided and `includeFcs20Header` is true, creates a classic
 * 2-dataset LMD (FCS 2.0 integer preview + FCS 3.0 float listmode dataset).
 */
export function writeLmd(
  datasets: readonly FcsDataset[],
  options: WriteFcsOptions & { includeFcs20Header?: boolean } = {},
): Uint8Array {
  if (datasets.length === 0) {
    throw new Error('writeLmd requires at least one dataset');
  }
  if (datasets.length === 1 && options.includeFcs20Header) {
    const ds = datasets[0];
    const fcs20Compat: FcsDataset = {
      ...ds,
      version: 'FCS2.0',
      dataType: 'I',
      channels: ds.channels.map((ch) => ({ ...ch, bits: 16 })),
      keywords: { ...ds.keywords, $SYS: 'FlowCyto LMD FCS2.0 Compat' },
    };
    const fcs30Main: FcsDataset = {
      ...ds,
      version: 'FCS3.0',
      dataType: 'F',
    };
    return writeMultiDatasetFcs([fcs20Compat, fcs30Main], {
      byteOrder: options.byteOrder ?? 'LE',
      delimiter: options.delimiter ?? '/',
    });
  }
  return writeMultiDatasetFcs(datasets, options);
}
