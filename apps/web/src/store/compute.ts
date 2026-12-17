import { useEffect, useState } from 'react';
import type { jobs } from '../workers/engine';
type Job = keyof typeof jobs;
type Pending = { resolve: (r: never) => void; reject: (e: Error) => void; fallback: () => void };
const pending = new Map<number, Pending>();
let worker: Worker | undefined,
  seq = 0;
const refs = new Map<object, number>();
try {
  worker = new Worker(new URL('../workers/cyto.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data: { id, result, error } }) => {
    const p = pending.get(id);
    pending.delete(id);
    if (error) {
      const msg = typeof error === 'string' ? error.replace(/^Error:\s*/i, '') : String(error);
      p?.reject(Error(msg));
    } else p?.resolve(result as never);
  };
  worker.onerror = (e) => {
    e.preventDefault();
    worker?.terminate();
    worker = undefined;
    pending.forEach((p) => p.fallback());
    pending.clear();
    refs.clear();
  };
} catch {
  /* Window without module-worker support */
}

export function run<K extends Job>(
  key: K,
  ...args: Parameters<(typeof jobs)[K]>
): Promise<ReturnType<(typeof jobs)[K]>> {
  return new Promise((resolve, reject) => {
    const fallback = () =>
      import('../workers/engine')
        .then(({ jobs }) =>
          resolve((jobs[key] as (...params: unknown[]) => ReturnType<(typeof jobs)[K]>)(...args)),
        )
        .catch(reject);
    if (!worker) {
      fallback();
      return;
    }
    const id = ++seq;
    pending.set(id, { resolve, reject, fallback });
    let ref, drop;
    const payload: unknown[] = [...args];
    const first = args[0];
    if (typeof first === 'object' && ('columns' in first || key === 'figure')) {
      ref = refs.get(first);
      if (ref) payload[0] = null;
      else {
        if (refs.size >= 4) {
          const old = refs.keys().next().value!;
          drop = refs.get(old);
          refs.delete(old);
        }
        refs.set(first, (ref = id));
      }
    }
    worker.postMessage({ id, key, args: payload, ref, drop });
  });
}
export function useResult<T>(compute: () => Promise<T>, deps: unknown[], retain = false) {
  const [state, set] = useState<{ value?: T; error?: string; deps?: unknown[] }>({});
  useEffect(() => {
    let live = true;
    compute().then(
      (value) => {
        if (live) set({ value, deps });
      },
      (e) => {
        if (live) set({ error: String(e), deps });
      },
    );
    return () => {
      live = false;
    };
  }, deps);
  return retain || state.deps?.every((v, i) => Object.is(v, deps[i])) ? state : {};
}
