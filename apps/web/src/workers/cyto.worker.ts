import { jobs } from './engine';
import type { FcsDataset } from '@flowcyto/cyto-core';
import type { Sample } from '../store/model';

const datasets = new Map<number, FcsDataset | Sample[]>();
self.onmessage = ({ data: { id, key, args, ref, drop } }) => {
  try {
    if (drop) datasets.delete(drop);
    if (ref) {
      if (args[0]) datasets.set(ref, args[0]);
      args[0] = datasets.get(ref);
    }
    const result = (jobs[key as keyof typeof jobs] as (...a: unknown[]) => unknown)(...args);
    const transfer: ArrayBuffer[] = [];
    if (
      key === 'plot' ||
      key === 'backgate' ||
      key === 'dim' ||
      key === 'evaluate' ||
      key === 'preview' ||
      key === 'python' ||
      key === 'figure' ||
      key === 'promote' ||
      key === 'migrate' ||
      key === 'correct' ||
      key === 'fixture' ||
      key === 'restore'
    ) {
      const collect = (v: unknown) => {
        if (ArrayBuffer.isView(v)) {
          if (v.buffer instanceof ArrayBuffer && v.buffer.byteLength > 0) {
            transfer.push(v.buffer);
          }
          return;
        }
        if (v instanceof Map) v.forEach(collect);
        else if (v && typeof v === 'object') Object.values(v).forEach(collect);
      };
      collect(result);
    }
    self.postMessage({ id, result }, { transfer: [...new Set(transfer)] });
  } catch (e) {
    self.postMessage({ id, error: e instanceof Error ? e.message : String(e) });
  }
};
