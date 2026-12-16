import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as c from '@flowcyto/cyto-core';
import type { Fixture, Study, View, jobs } from '../workers/engine';
import { getState, subscribe, update, query, openWindow, popout } from './windowManager';
import { run, useResult } from './compute';

export const tabs = {
  canvas: 'Canvas',
  layout: 'Layout',
  compensation: 'Compensation',
  stats: 'Stats & Assays',
  highdim: 'High-Dim',
};
export type Tab = keyof typeof tabs;
export type Drawing = 'select' | Exclude<c.GateNode['type'], 'boolean'>;
export function viewFor(ds: c.FcsDataset, g?: c.GateNode): View {
  const a = ds.channels;
  const axis = (q: string | undefined, i: number) => a[c.resolveChannelIndex(ds, q ?? '')] ?? a[i] ?? a[0];
  const x = axis(g && 'xChannel' in g ? g.xChannel : undefined, 0),
    y = axis(g && 'yChannel' in g ? g.yChannel : undefined, 1);
  return {
    x: x.name,
    y: y.name,
    tx: g?.xTransform ?? c.defaultTransformForChannel(x, ds.modality),
    ty: g?.yTransform ?? c.defaultTransformForChannel(y, ds.modality),
    type: g?.type === 'range' ? 'histogram' : 'density',
  };
}
export function initial(study: Study, index = 0) {
  const { data, gates } = study.samples[index];
  const focus = {
    pbmc: 'ai_cd4_cm',
    cytof: 'ai_cytof_t',
    spectral: 'root',
    cycle: 'root',
    beads: 'root',
    local: gates[0]?.id,
  }[study.fixture];
  const g = gates.find((g) => g.id === focus);
  const v = viewFor(data, g);
  const pair = {
    spectral: ['FITC', 'BV421'],
    cycle: ['PI-A', 'CFSE-A'],
    beads: ['APC-A', 'PE-A'],
    pbmc: [],
    cytof: [],
    local: [],
  }[study.fixture];
  if (pair.length)
    Object.assign(
      v,
      viewFor(data, { type: 'rectangle', xChannel: pair[0], yChannel: pair[1] } as c.RectangleGateNode),
    );
  return { index, gateId: g?.id ?? 'root', view: v };
}
type Proposal = ReturnType<typeof jobs.propose>;
type Dialog = 'palette' | 'migration' | 'ai' | null;
function windowFocus(study: Study) {
  const requested = Number(query.get('sample'));
  const index = popout && study.samples[requested] ? requested : 0;
  if (popout !== 'plot' || !query.has('gate')) return initial(study, index);
  const { gates, data } = study.samples[index];
  const gate = gates.find((g) => g.id === query.get('gate'));
  const view = viewFor(data, gate);
  for (const axis of ['x', 'y'] as const) {
    const channel = data.channels[c.resolveChannelIndex(data, query.get(axis) ?? '')];
    if (!channel) continue;
    view[axis] = channel.name;
    const t = axis === 'x' ? 'tx' : 'ty';
    view[t] = c.defaultTransformForChannel(channel, data.modality);
    try {
      const spec = c.TransformSpecSchema.safeParse(JSON.parse(query.get(t) ?? 'null'));
      if (spec.success) view[t] = spec.data;
    } catch {
      /* Use the channel default for malformed links. */
    }
  }
  const type = query.get('type');
  if (type && ['density', 'dot', 'contour', 'zebra', 'histogram', 'ridge'].includes(type))
    view.type = type as View['type'];
  return { index, gateId: gate?.id ?? 'root', view };
}

export function useWorkspace() {
  const shared = useSyncExternalStore(subscribe, getState);
  const { study, exclude, theme, disabledComp, lut, fmo } = shared;
  const light = theme === 'light';
  const setLight = (value: boolean) => update({ theme: value ? 'light' : 'dark' });
  const setExclude = (exclude: boolean) => update({ exclude });
  const setStudy = (study: Study) => update({ study });
  const [focus, setFocus] = useState(() => windowFocus(study));
  const { index, gateId, view } = focus;
  const sample = study.samples[index] ?? study.samples[0],
    { gates, data, qc } = sample;
  const [tab, setTab] = useState<Tab>('canvas');
  const [dialog, setDialog] = useState<Dialog>(null),
    [notice, notify] = useState(''),
    [busy, setBusy] = useState(false);
  const [tool, setTool] = useState<Drawing>('select');
  const [proposal, setProposal] = useState<Proposal>(),
    [connected, setConnected] = useState(false);
  const [highlight, setHighlight] = useState<number>(),
    [consoleOpen, setConsole] = useState(false);
  const [history, setHistory] = useState<{ past: c.GateNode[][]; future: c.GateNode[][] }>({
    past: [],
    future: [],
  });
  // Keep navigation independent. Only explicit axis edits on the same population are linked.
  const [previous, setPrevious] = useState(shared);
  const localGates = useRef<c.GateNode[]>(undefined);
  if (previous !== shared) {
    setPrevious(shared);
    const old = previous.study.samples[index];
    if (
      !study.samples[index] ||
      previous.study.fixture !== study.fixture ||
      (old &&
        old.raw !== sample.raw &&
        study.fixture === 'local' &&
        old.raw.sampleName !== sample.raw.sampleName)
    ) {
      setFocus(initial(study));
      setTool('select');
      setHighlight(undefined);
      setDialog(null);
    } else if (gateId !== 'root' && !gates.some((g) => g.id === gateId)) {
      const parent = old?.gates.find((g) => g.id === gateId)?.parentId;
      select(parent ?? 'root');
    } else if (
      shared.axes &&
      shared.axes.index === index &&
      shared.axes.gateId === gateId &&
      JSON.stringify(shared.axes) !== JSON.stringify(previous.axes)
    ) {
      setFocus({ ...focus, view: shared.axes.view });
    } else if (
      !data.channels.some((c) => c.name === view.x) ||
      !data.channels.some((c) => c.name === view.y)
    ) {
      select(gateId);
    }
    if (old?.gates !== gates && gates !== localGates.current) setHistory({ past: [], future: [] });
  }
  const root = exclude ? qc.mask : undefined;
  const gate = gates.find((g) => g.id === gateId);
  const result = useResult(
    async () => ({ data, ev: await run('evaluate', data, gates, root) }),
    [data, gates, root],
    true,
  );
  const ev = result.value?.data === data ? result.value.ev : undefined;
  const mask = (id?: string | null) => (id && id !== 'root' ? ev?.masks.get(id) : root);
  const count = (id?: string | null) => ev?.counts.get(id || 'root') ?? 0;
  useEffect(() => {
    if (result.error) notify(result.error);
  }, [result.error]);
  useEffect(() => {
    if (notice) {
      const t = setTimeout(() => notify(''), 3300);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [notice]);
  const setView = (v: View) => {
    setFocus((f) => ({ ...f, view: v }));
    update({ axes: { index, gateId, view: v } });
    setTool('select');
  };
  function select(id: string, list = gates, custom?: View) {
    const node = list.find((g) => g.id === id);
    setFocus({ index, gateId: node?.id ?? 'root', view: custom ?? viewFor(data, node) });
    setTool('select');
  }
  function change(next: Study, i = 0) {
    notify('');
    if (study !== next) update({ study: next, disabledComp: undefined, axes: undefined, fmo: false });
    setFocus(initial(next, i));
    setTool('select');
    setHighlight(undefined);
    setHistory({ past: [], future: [] });
  }
  async function task(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      notify(String(e));
    } finally {
      setBusy(false);
    }
  }
  const load = (name: Fixture) =>
    task(async () => {
      change(await run('fixture', name));
      setExclude(false);
    });
  function write(list: c.GateNode[]) {
    localGates.current = list;
    setStudy({ ...study, samples: study.samples.map((s, i) => (i === index ? { ...s, gates: list } : s)) });
  }
  function commit(list: c.GateNode[], before = gates) {
    setHistory((h) => ({ past: [...h.past.slice(-39), before], future: [] }));
    write(list);
  }
  function travel(redo = false) {
    const { past, future } = history;
    const list = redo ? future[0] : past.at(-1);
    if (!list) return;
    setHistory(
      redo
        ? { past: [...past, gates], future: future.slice(1) }
        : { past: past.slice(0, -1), future: [gates, ...future] },
    );
    write(list);
    select(gateId, list);
  }
  function edit(next: c.GateNode, finish: boolean, before: c.GateNode[]) {
    const list = before.map((g) => {
      if (g.id === next.id) return next;
      if (
        next.type === 'quadrant' &&
        g.type === 'quadrant' &&
        g.parentId === next.parentId &&
        g.xChannel === next.xChannel &&
        g.yChannel === next.yChannel &&
        g.id.startsWith('ai_cd4_') &&
        next.id.startsWith('ai_cd4_')
      )
        return { ...g, cx: next.cx, cy: next.cy };
      return g;
    });
    if (finish) commit(list, before);
    else write(list);
  }
  function add(g: c.GateNode) {
    const list = [...gates, g];
    commit(list);
    select(g.id, list);
  }
  function remove() {
    if (!gate) return;
    const removed = new Set([gate.id]);
    // Remove descendants and dependent Boolean gates even in unordered imports.
    let size;
    do {
      size = removed.size;
      for (const g of gates)
        if (
          (g.parentId && removed.has(g.parentId)) ||
          (g.type === 'boolean' && g.refs.some((r) => removed.has(r)))
        )
          removed.add(g.id);
    } while (removed.size !== size);
    if (size > 1 && !confirm('Delete ' + gate.name + ' and ' + (size - 1) + ' dependent gates?')) return;
    const list = gates.filter((g) => !removed.has(g.id));
    commit(list);
    select(gate.parentId ?? 'root', list);
  }
  const toggleComp = () =>
    task(async () => {
      if (!study.comp && !disabledComp) return;
      const next = await run('correct', study, study.comp ? 'raw' : disabledComp!);
      update({ study: next, disabledComp: study.comp });
    });
  function openPlot(id = gateId, plot?: View, sampleIndex = index) {
    const sample = study.samples[sampleIndex];
    const node = sample.gates.find((g) => g.id === id);
    void openWindow('plot', sampleIndex, id, plot ?? viewFor(sample.data, node)).catch((e) =>
      notify(String(e)),
    );
  }
  function openStrategy() {
    void openWindow('strategy', index).catch((e) => notify(String(e)));
  }
  const propose = () =>
    task(async () => {
      const response = await run(
        'propose',
        data,
        study.samples.find((x) => x.role === 'fmo')?.data,
        root,
        study.samples.find((x) => x.role === 'unstained')?.data,
      );
      setProposal(response);
      setDialog('ai');
    });
  const batch = () =>
    task(async () => {
      const samples = await run('batch', study, index);
      setStudy({ ...study, samples });
      notify(
        'Applied ' +
          gates.length +
          ' gates to ' +
          samples.filter((s) => s.role === 'sample').length +
          ' samples',
      );
    });
  const useTemplate = (id: string) =>
    task(async () => {
      const list = await run('template', data, id);
      if (!list.length) throw Error('Template has no matching channels');
      await run('validate', data, list);
      commit(list);
      select(list[0].id, list);
      setTab('canvas');
    });
  const upload = (files: FileList, source?: c.MigrationSourceType) =>
    task(async () => {
      const input = await Promise.all(
        Array.from(files, async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })),
      );
      const res = await run('migrate', input, study, index, source);
      change(res.study, res.current);
      setDialog(null);
      setTab('canvas');
      notify(res.warnings.join(' · ') || 'Import complete');
    });
  function remote(type: string, p: Record<string, unknown>) {
    if (type === 'plot:focus') {
      const x = data.channels[c.resolveChannelIndex(data, String(p.xChannel))],
        y = data.channels[c.resolveChannelIndex(data, String(p.yChannel))];
      if (!x) throw Error('Bridge requested an unavailable channel');
      setFocus({
        index,
        gateId: 'root',
        view: {
          x: x.name,
          y: y?.name ?? view.y,
          tx: c.defaultTransformForChannel(x, data.modality),
          ty: y ? c.defaultTransformForChannel(y, data.modality) : view.ty,
          type: y ? 'density' : 'histogram',
        },
      });
      setTab('canvas');
    } else if (type === 'workspace:update' || type === 'gate:propose') {
      const workspace = (p.workspace ?? p) as Record<string, unknown>;
      const input = workspace.gates ?? p.proposals ?? (p.gate ? [p.gate] : undefined);
      if (!Array.isArray(input)) {
        notify('Bridge · ' + String(p.tool ?? 'Workspace') + ' updated remotely (summary only)');
        return;
      }
      const list = input.map((x) => c.GateNodeSchema.parse(x.gate ?? x));
      const merged = [...gates.filter((g) => !list.some((n) => n.id === g.id)), ...list];
      void task(async () => {
        await run('validate', data, merged);
        if (type === 'gate:propose') {
          setProposal({
            proposals: list.map((gate, i) => ({
              gate,
              confidence: Number(input[i].confidence ?? gate.metadata?.confidence),
              rationale: String(input[i].rationale ?? ''),
              estimatedCount: Number(input[i].estimatedCount),
              estimatedPctParent: Number(input[i].estimatedPctParent),
            })),
            check: undefined,
          });
          setDialog('ai');
        } else {
          commit(merged);
          select(list[0]?.id, merged);
        }
      });
    } else if (type === 'qc:highlight') {
      const report = Array.isArray(p.results)
        ? (p.results.find((v) => v.sampleName === data.sampleName) ?? p.results[0])
        : p;
      setHighlight(
        Number(
          report?.anomalousIntervals?.[0]?.startBin ??
            report?.startBin ??
            qc.anomalousIntervals[0]?.startBin ??
            0,
        ),
      );
      setTab('canvas');
    }
  }
  const handler = useRef(remote);
  handler.current = remote;
  useEffect(() => {
    if (popout) return;
    let ws: WebSocket | undefined,
      t: number,
      disposed = false;
    function connect() {
      try {
        ws = new WebSocket('ws://127.0.0.1:47831');
        ws.onopen = () => setConnected(true);
        ws.onmessage = (e) => {
          try {
            const m = JSON.parse(e.data);
            handler.current(m.type, m.payload ?? m);
          } catch (e) {
            notify(String(e));
          }
        };
        ws.onerror = () => setConnected(false);
        ws.onclose = () => {
          setConnected(false);
          if (!disposed) t = window.setTimeout(connect, 10000);
        };
      } catch {
        setConnected(false);
      }
    }
    connect();
    return () => {
      disposed = true;
      window.clearTimeout(t);
      ws?.close();
    };
  }, []);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (shared.syncing || shared.syncError) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setDialog('palette');
      }
      if (e.key === 'Escape') {
        setDialog(null);
        setTool('select');
        setConsole(false);
      }
      if (e.target instanceof HTMLInputElement) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        travel(e.shiftKey);
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  return {
    study,
    lut,
    fmo,
    setLut: (lut: c.ColormapName) => update({ lut }),
    setFmo: (fmo: boolean) => update({ fmo }),
    disabledComp,
    toggleComp,
    remove,
    openPlot,
    openStrategy,
    setStudy,
    index,
    change,
    load,
    sample,
    gates,
    gate,
    gateId,
    select,
    data,
    qc,
    root,
    exclude,
    setExclude,
    ev,
    mask,
    count,
    tool,
    setTool,
    view,
    setView,
    tab,
    setTab,
    light,
    setLight,
    dialog,
    setDialog,
    notice,
    notify,
    task,
    busy: busy || shared.syncing,
    syncError: shared.syncError,
    history,
    travel,
    edit,
    add,
    commit,
    proposal,
    propose,
    batch,
    useTemplate,
    upload,
    connected,
    highlight,
    setHighlight,
    consoleOpen,
    setConsole,
  };
}
export type Studio = ReturnType<typeof useWorkspace>;
export const Context = createContext<Studio>(null!);
export const useStudio = () => useContext(Context);
