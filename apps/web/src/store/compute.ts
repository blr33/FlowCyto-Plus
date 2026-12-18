import { useEffect, useState } from 'react';
import type { jobs } from '../workers/engine';
type Job = keyof typeof jobs;
type Pending = { resolve: (r: never) => void; reject: (e: Error) => void; fallback: () => void };
const pending = new Map<number, Pending>();
let worker: Worker | undefined,
  workerReady = false,
  workerDisabled = false,
  workerCrashes = 0,
  seq = 0;
const refs = new Map<object, number>();

function resetWorker(reason: string, runFallback: boolean) {
  worker?.terminate();
  worker = undefined;
  const inflight = Array.from(pending.values());
  pending.clear();
  refs.clear();
  if (runFallback) {
    inflight.forEach((p) => p.fallback());
  } else {
    inflight.forEach((p) => p.reject(Error(reason)));
  }
}

function ensureWorker(): Worker | undefined {
  if (worker) return worker;
  if (workerDisabled || workerCrashes >= 3) return undefined;
  try {
    const w = new Worker(new URL('../workers/cyto.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = ({ data: { id, result, error } }) => {
      workerReady = true;
      const p = pending.get(id);
      pending.delete(id);
      if (error) {
        const msg = typeof error === 'string' ? error.replace(/^Error:\s*/i, '') : String(error);
        p?.reject(Error(msg));
      } else p?.resolve(result as never);
    };
    w.onerror = (e) => {
      e.preventDefault();
      if (!workerReady) {
        // Module worker unsupported in this environment; fall back to main thread once.
        workerDisabled = true;
        resetWorker('Worker unavailable', true);
      } else {
        workerCrashes++;
        resetWorker('Computation worker restarted after an error. Please retry.', false);
      }
    };
    w.onmessageerror = () => {
      workerCrashes++;
      resetWorker('Failed to deserialize worker result. Please retry.', false);
    };
    worker = w;
    return w;
  } catch {
    workerDisabled = true;
    return undefined;
  }
}

ensureWorker();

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
    const activeWorker = ensureWorker();
    if (!activeWorker) {
      fallback();
      return;
    }
    const id = ++seq;
    pending.set(id, { resolve, reject, fallback });
    let ref: number | undefined,
      drop: number | undefined,
      insertedRef = false;
    const payload: unknown[] = [...args];
    const first = args[0];
    if (first && typeof first === 'object' && ('columns' in first || key === 'figure')) {
      ref = refs.get(first);
      if (ref) payload[0] = null;
      else {
        if (refs.size >= 4) {
          const old = refs.keys().next().value!;
          drop = refs.get(old);
          refs.delete(old);
        }
        refs.set(first, (ref = id));
        insertedRef = true;
      }
    }
    try {
      activeWorker.postMessage({ id, key, args: payload, ref, drop });
    } catch (e) {
      pending.delete(id);
      if (insertedRef && first && typeof first === 'object') refs.delete(first);
      reject(e instanceof Error ? e : Error(String(e)));
    }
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
