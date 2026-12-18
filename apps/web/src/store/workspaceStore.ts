import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as c from '@flowcyto/cyto-core';
import type { Fixture, Study, View, jobs } from '../workers/engine';
import {
  getState,
  subscribe,
  update,
  query,
  openWindow,
  popout,
  notionEmbed,
  onSyncConflict,
} from './windowManager';
import { watchFiles, openedFile, type OpenedFile } from './desktop';
import { linked, mergeGates, partition, replaceGate } from './gates';
import { snapshot, studioKey, viewKey, type Layout } from './model';
import { isGateDragging, nudge } from '../components/plots/GateOverlay';
import { save } from '../components/UI';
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
export type FontPreset = 'native' | 'plex' | 'source' | 'publication';
export const FONT_PRESETS: ReadonlyArray<{ id: FontPreset; label: string }> = [
  { id: 'native', label: 'SF Pro' },
  { id: 'plex', label: 'IBM Plex' },
  { id: 'source', label: 'Source Sans' },
  { id: 'publication', label: 'Helvetica' },
];
const FONT_STORAGE_KEY = 'flowcyto:font-preset';
function resolveFontPreset(raw?: string | null): FontPreset {
  if (raw === 'plex' || raw === 'source' || raw === 'publication' || raw === 'native') return raw;
  return 'native';
}
function useFontPreset(): [FontPreset, (preset: FontPreset) => void] {
  const [preset, setPresetState] = useState<FontPreset>(() => {
    try {
      return resolveFontPreset(localStorage.getItem(FONT_STORAGE_KEY));
    } catch {
      return 'native';
    }
  });
  useEffect(() => {
    document.documentElement.dataset.fontPreset = preset;
  }, [preset]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === FONT_STORAGE_KEY) setPresetState(resolveFontPreset(e.newValue));
    };
    window.addEventListener('storage', onStorage);
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('flowcyto-font-preset');
        channel.onmessage = (e) => {
          if (typeof e.data === 'string') setPresetState(resolveFontPreset(e.data));
        };
      } catch {
        channel = null;
      }
    }
    return () => {
      window.removeEventListener('storage', onStorage);
      channel?.close();
    };
  }, []);
  const setPreset = (next: FontPreset) => {
    const resolved = resolveFontPreset(next);
    setPresetState(resolved);
    try {
      localStorage.setItem(FONT_STORAGE_KEY, resolved);
    } catch {
      /* ignore storage quota errors */
    }
    try {
      const ch = new BroadcastChannel('flowcyto-font-preset');
      ch.postMessage(resolved);
      ch.close();
    } catch {
      /* ignore BroadcastChannel unavailability */
    }
  };
  return [preset, setPreset];
}
export function viewFor(ds: c.FcsDataset, g?: c.GateNode): View {
  const a = ds.channels;
  const axis = (q?: string) => (q ? a[c.resolveChannelIndex(ds, q)] : undefined);
  const signals = a.filter((ch) => !/^time$|^event #$/i.test(ch.name));
  const fsc = axis('FSC-A'),
    ssc = axis('SSC-A');
  const scatterPair = fsc && ssc && fsc.name !== ssc.name;
  const x =
    axis(g && 'xChannel' in g ? g.xChannel : undefined) ??
    (scatterPair ? fsc : undefined) ??
    signals[0] ??
    a[0];
  const y =
    [
      axis(g && 'yChannel' in g ? g.yChannel : undefined),
      scatterPair ? ssc : undefined,
      ...signals,
      ...a,
    ].find((ch) => ch && ch.name !== x.name) ?? x;
  return {
    x: x.name,
    y: y.name,
    tx: g?.xTransform ?? c.defaultTransformForChannel(x, ds.modality),
    ty: g?.yTransform ?? c.defaultTransformForChannel(y, ds.modality),
    type: g?.type === 'range' || x === y ? 'histogram' : 'density',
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
  return { index, gateId: g?.id ?? 'root', view: v, drilled: false };
}
function savedView(study: Study, index: number, id: string) {
  const v = study.views?.[viewKey(index, id)];
  const ds = study.samples[index].data;
  return v && [v.x, v.y].every((name) => ds.channels.some((ch) => ch.name === name)) ? v : undefined;
}
type Trees = c.GateNode[][];
type Proposal = ReturnType<typeof jobs.propose>;
type Dialog = 'palette' | 'migration' | 'ai' | 'notion' | 'agent' | null;
type Focus = { index: number; gateId: string; view: View; drilled?: boolean };
function windowFocus(study: Study): Focus {
  const requested = Number(query.get('sample'));
  const index = (popout || notionEmbed) && study.samples[requested] ? requested : 0;
  if ((popout !== 'plot' && !notionEmbed) || (!query.has('gate') && !query.has('x'))) {
    return initial(study, index);
  }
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
  return { index, gateId: gate?.id ?? 'root', view, drilled: !!gate && query.get('drill') === '1' };
}

export function useWorkspace() {
  const shared = useSyncExternalStore(subscribe, getState);
  const { study, exclude, theme, disabledComp, lut, fmo } = shared;
  const light = theme === 'light';
  const setLight = (value: boolean) => update({ theme: value ? 'light' : 'dark' });
  const setExclude = (exclude: boolean) => update({ exclude, dirty: true });
  const setStudy = (study: Study) => update({ study, dirty: true });
  const setLayout = (layout: Layout) => setStudy({ ...study, layout });
  const [fontPreset, setFontPreset] = useFontPreset();
  const [focus, setFocus] = useState<Focus>(() => windowFocus(study));
  const { index, gateId, view, drilled } = focus;
  const sample = study.samples[index] ?? study.samples[0],
    { gates, data, qc } = sample;
  const [tab, setTab] = useState<Tab>('canvas');
  const [dialog, setDialog] = useState<Dialog>(null),
    [importMode, setImportMode] = useState<'replace' | 'append'>('replace'),
    [notice, notify] = useState(''),
    [busyCount, setBusyCount] = useState(0);
  const openImport = (mode: 'replace' | 'append' = 'replace') => {
    setImportMode(mode);
    setDialog('migration');
  };
  const busy = busyCount > 0;
  const loadSeq = useRef(0);
  const nudgeSession = useRef<{ gateId: string; at: number } | null>(null);
  const [tool, setTool] = useState<Drawing>('select');
  const [proposal, setProposal] = useState<Proposal>(),
    [connected, setConnected] = useState(false);
  const [highlight, setHighlight] = useState<number>(),
    [consoleOpen, setConsole] = useState(false),
    [hoveredGateId, setHoveredGateId] = useState<string | null>(null),
    [zen, setZen] = useState(false),
    [sidebarCollapsed, setSidebarCollapsed] = useState(false),
    [peeking, setPeeking] = useState(false);
  const [history, setHistory] = useState<{ past: Trees[]; future: Trees[] }>({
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
      if (popout || !study.samples[index]) setFocus(initial(study));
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
    if (
      study.samples !== previous.study.samples &&
      study.samples.some((s, i) => s.gates !== previous.study.samples[i]?.gates)
    ) {
      if (gates !== localGates.current) setHistory({ past: [], future: [] });
      localGates.current = undefined;
    }
  }
  const root = exclude ? qc.mask : undefined;
  const gate = gates.find((g) => g.id === gateId);
  // Reuse masks when the same immutable node and all its dependencies are unchanged.
  // Checking the DAG avoids rescanning millions of mask entries in every plot.
  const evaluated = useRef<{
    data: c.FcsDataset;
    root?: Uint8Array;
    nodes: Map<string, c.GateNode>;
    ev: c.GateEvaluationResult;
  }>(undefined);
  const result = useResult(
    async () => {
      const ev = await run('evaluate', data, gates, root);
      const previous = evaluated.current;
      const nodes = new Map(gates.map((g) => [g.id, g]));
      if (previous?.data === data && previous.root === root) {
        const same = new Set<string>();
        for (const id of ev.order) {
          const node = nodes.get(id)!;
          if (
            previous.nodes.get(id) !== node ||
            (node.parentId && !same.has(node.parentId)) ||
            (node.type === 'boolean' && !node.refs.every((ref) => same.has(ref)))
          )
            continue;
          same.add(id);
          ev.masks.set(id, previous.ev.masks.get(id)!);
        }
      }
      return (evaluated.current = { data, root, nodes, ev });
    },
    [data, gates, root],
    true,
  );
  const ev = result.value?.data === data && result.value.root === root ? result.value.ev : undefined;
  const mask = (id?: string | null) => (id && id !== 'root' ? ev?.masks.get(id) : root);
  const count = (id?: string | null) => ev?.counts.get(id || 'root') ?? 0;
  useEffect(() => {
    if (result.error) notify(result.error);
  }, [result.error]);
  useEffect(() => onSyncConflict((message) => notify(message)), []);
  useEffect(() => {
    if (notice) {
      const t = setTimeout(() => notify(''), 3300);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [notice]);
  const setView = (v: View) => {
    setFocus((f) => ({ ...f, view: v }));
    update({
      dirty: true,
      study: { ...study, views: { ...study.views, [viewKey(index, gateId)]: v } },
      axes: { index, gateId, view: v },
    });
    setTool('select');
  };
  const swapAxes = () => {
    if (view.type === 'histogram' || view.type === 'ridge' || view.x === view.y) return;
    setView({ ...view, x: view.y, y: view.x, tx: view.ty, ty: view.tx });
  };
  const pickTool = (t: Drawing) => {
    if (t !== 'range' && t !== 'select' && ['ridge', 'histogram'].includes(view.type)) {
      notify('Choose a 2D plot to draw a ' + t + ' gate. Range gates work on this plot.');
      return;
    }
    setTool(t);
  };
  function select(id: string, list = gates, custom?: View, nextDrilled = false) {
    const node = list.find((g) => g.id === id);
    setFocus({
      index,
      gateId: node?.id ?? 'root',
      view: custom ?? savedView(study, index, node?.id ?? 'root') ?? viewFor(data, node),
      drilled: !!node && nextDrilled,
    });
    setTool('select');
  }
  function change(next: Study, i = 0, preserveView = false) {
    notify('');
    const switching = next === study;
    const restored = next.restored;
    if (!switching) {
      update({
        study: next,
        disabledComp: restored?.disabledComp,
        axes: undefined,
        fmo: false,
        dirty: false,
        exclude: restored?.exclude ?? false,
      });
      setHistory({ past: [], future: [] });
    }
    const id = switching ? gateId : restored?.gateId;
    const target = next.samples[i];
    const node = target.gates.find((g) => g.id === id);
    const fallback = initial(next, i);
    const selected = node?.id ?? (id ? 'root' : fallback.gateId);
    const pinned =
      switching &&
      selected === gateId &&
      [view.x, view.y].every((n) => target.data.channels.some((c) => c.name === n));
    setFocus({
      index: i,
      gateId: selected,
      view: preserveView && pinned
        ? view
        : savedView(next, i, selected) ?? (pinned ? view : id ? viewFor(target.data, node) : fallback.view),
      drilled: switching && preserveView ? drilled : false,
    });
    setTool('select');
    setHighlight(undefined);
  }
  const workspace = () => snapshot(study, index, exclude, gateId, view, disabledComp);
  const markSaved = () => {
    if (getState() === shared) update({ dirty: false });
  };
  const saveWorkspaceFile = () => {
    const fileName =
      study.fixture === 'local' ? 'workspace.flowcyto.json' : study.fixture + '.flowcyto.json';
    save(fileName, c.serializeWorkspaceJson(workspace()), 'application/json');
    markSaved();
    notify('Saved ' + fileName);
  };
  const removeSample = (sampleIndex: number) => {
    if (study.samples.length <= 1 || !study.samples[sampleIndex]) return;
    const removedName = study.samples[sampleIndex].name;
    const samples = study.samples.filter((_, i) => i !== sampleIndex);
    const nextIdx =
      sampleIndex < index ? index - 1 : Math.min(index, samples.length - 1);
    const nextStudy: Study = { ...study, samples };
    update({ study: nextStudy, dirty: true });
    setHistory({ past: [], future: [] });
    const target = samples[nextIdx];
    const fallback = initial(nextStudy, nextIdx);
    setFocus({
      index: nextIdx,
      gateId: target.gates.some((g) => g.id === gateId) ? gateId : fallback.gateId,
      view: viewFor(target.data, target.gates.find((g) => g.id === gateId)),
      drilled: false,
    });
    notify('Removed ' + removedName);
  };
  useEffect(() => {
    if (!shared.dirty || popout) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [shared.dirty]);
  async function task(fn: () => Promise<void>) {
    setBusyCount((c) => c + 1);
    try {
      await fn();
    } catch (e) {
      notify(String(e));
    } finally {
      setBusyCount((c) => Math.max(0, c - 1));
    }
  }
  const load = (name: Fixture) =>
    task(async () => {
      const seq = ++loadSeq.current;
      const next = await run('fixture', name);
      if (seq !== loadSeq.current) return;
      change(next);
    });
  const trees = () => study.samples.map((s) => s.gates);
  function write(lists: Trees, drag = false, base = study, activeIndex = index) {
    localGates.current = lists[activeIndex];
    const samples = base.samples.map((s, i) => (s.gates === lists[i] ? s : { ...s, gates: lists[i] }));
    update({ study: { ...base, samples }, dirty: true }, drag);
  }
  function remember(before: Trees) {
    setHistory((h) => ({ past: [...h.past.slice(-39), before], future: [] }));
  }
  function commit(list: c.GateNode[], before = gates, base = study) {
    nudgeSession.current = null;
    const prior = trees();
    prior[index] = before;
    remember(prior);
    const next = trees();
    next[index] = list;
    write(next, false, base);
  }
  function travel(redo = false) {
    nudgeSession.current = null;
    const { past, future } = history;
    const lists = redo ? future[0] : past.at(-1);
    if (!lists) return;
    setHistory(
      redo
        ? { past: [...past, trees()], future: future.slice(1) }
        : { past: past.slice(0, -1), future: [trees(), ...future] },
    );
    write(lists);
    select(gateId, lists[index]);
  }
  function edit(next: c.GateNode, finish: boolean, before: c.GateNode[]) {
    const list = replaceGate(before, next);
    if (finish) commit(list, before);
    else {
      const all = trees();
      all[index] = list;
      write(all, true);
    }
    return list;
  }
  function add(g: c.GateNode) {
    const existing = gates.find((a) => linked(a, g));
    if (existing && g.type === 'quadrant' && existing.type === 'quadrant') {
      const list = replaceGate(gates, {
        ...existing,
        cx: g.cx,
        cy: g.cy,
        xTransform: g.xTransform,
        yTransform: g.yTransform,
        coordinateSpace: g.coordinateSpace,
      });
      for (const q of partition(g)) {
        if (!list.some((a) => linked(a, q) && a.type === 'quadrant' && a.region === q.region)) list.push(q);
      }
      commit(list);
      select(existing.id, list);
      return;
    }
    const added = g.type === 'quadrant' ? partition(g) : [g];
    const list = [...gates, ...added];
    commit(list);
    select(added[1]?.id ?? g.id, list);
  }
  function remove() {
    if (!gate) return;
    const removed = new Set(gates.filter((g) => g.id === gate.id || linked(g, gate)).map((g) => g.id));
    const family = removed.size;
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
    const list = gates.filter((g) => !removed.has(g.id));
    commit(list);
    select(gate.parentId ?? 'root', list);
    notify(
      'Removed ' +
        (family > 1 ? 'linked quadrants' : gate.name) +
        (size > family ? ' (+' + (size - family) + ' child' + (size - family > 1 ? 'ren' : '') + ')' : '') +
        ' · ⌘Z to undo',
    );
  }
  const toggleComp = () =>
    task(async () => {
      if (!study.comp && !disabledComp) return;
      const origin = study;
      const next = await run('correct', origin, origin.comp ? 'raw' : disabledComp!);
      if (getState().study !== origin) return;
      update({ study: next, disabledComp: origin.comp, dirty: true });
    });
  function openPlot(id = gateId, plot?: View, sampleIndex = index, drill = false) {
    const sample = study.samples[sampleIndex];
    const node = sample.gates.find((g) => g.id === id);
    void openWindow(
      'plot',
      sampleIndex,
      id,
      plot ?? savedView(study, sampleIndex, id) ?? viewFor(sample.data, node),
      drill,
    ).catch((e) => notify(String(e)));
  }
  function drillGate(targetId: string, inPlace = false) {
    const target = gates.find((g) => g.id === targetId);
    if (!target) return;
    const children = gates.filter((g) => g.parentId === target.id && g.type !== 'boolean');
    if (children.length > 0) {
      const childView = viewFor(data, children[0]);
      if (inPlace) select(children[0].id, gates, childView, false);
      else openPlot(children[0].id, childView, index, false);
      return;
    }
    const subsetView = viewFor(data, target);
    if (inPlace) select(target.id, gates, subsetView, true);
    else openPlot(target.id, subsetView, index, true);
  }
  function openStrategy() {
    void openWindow('strategy', index).catch((e) => notify(String(e)));
  }
  const propose = () =>
    task(async () => {
      const origin = study;
      const response = await run(
        'propose',
        data,
        origin.samples.find((x) => x.role === 'fmo')?.data,
        root,
        origin.samples.find((x) => x.role === 'unstained')?.data,
      );
      if (getState().study !== origin) return;
      setProposal(response);
      setDialog('ai');
    });
  const batch = () =>
    task(async () => {
      const origin = study;
      const lists = await run('batch', origin, index);
      if (getState().study !== origin) return;
      remember(trees());
      write(lists);
      notify(
        'Applied ' +
          gates.length +
          ' gates to ' +
          origin.samples.filter((s) => s.role === 'sample').length +
          ' samples',
      );
    });
  const useTemplate = (id: string) =>
    task(async () => {
      const origin = study;
      const list = await run('template', data, id);
      if (!list.length) throw Error('Template has no matching channels');
      await run('validate', data, list);
      if (getState().study !== origin) return;
      commit(list);
      select(list[0].id, list);
      setTab('canvas');
    });
  async function importFiles(
    input: Parameters<typeof jobs.migrate>[0],
    source?: c.MigrationSourceType,
    mode: 'replace' | 'append' = 'replace',
  ) {
    const res = await run('migrate', input, study, index, source, mode);
    change(res.study, res.current);
    setDialog(null);
    setTab('canvas');
    notify(res.warnings.join(' · ') || 'Import complete');
  }
  const upload = (
    files: FileList,
    source?: c.MigrationSourceType,
    mode: 'replace' | 'append' = 'replace',
  ) =>
    task(async () => {
      await importFiles(
        await Promise.all(
          Array.from(files, async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })),
        ),
        source,
        mode,
      );
    });
  const openFiles = useRef((_: OpenedFile[]) => {});
  openFiles.current = (entries) =>
    void task(async () => importFiles(await Promise.all(entries.map(openedFile))));
  useEffect(() => {
    if (!popout && window.__TAURI__) return watchFiles((files) => openFiles.current(files), notify);
    return undefined;
  }, []);

  async function remote(type: string, p: Record<string, unknown>) {
    if (
      ![
        'sample:load',
        'plot:focus',
        'gate:propose',
        'gate:remove',
        'gates:sync',
        'workspace:update',
        'qc:highlight',
      ].includes(type)
    )
      return;
    const ws = p.workspace as Partial<c.FlowCytoWorkspace> | undefined;
    if (
      type === 'workspace:update' &&
      ws?.schemaVersion &&
      (p.tool === 'load_workspace' || ws.provenance?.some((e) => e.tool === studioKey))
    ) {
      await importFiles([
        { name: 'workspace.flowcyto.json', bytes: new TextEncoder().encode(JSON.stringify(ws)) },
      ]);
      return;
    }
    const path = String(p.samplePath ?? '');
    const name = String(p.sampleName ?? path.split(/[\\/]/).at(-1) ?? '');
    const target = name
      ? study.samples.findIndex((a) => [a.raw.sampleName, a.data.sampleName, a.name].includes(name))
      : study.samples.length > 0
        ? Math.min(index, study.samples.length - 1)
        : -1;
    if (target < 0 || !study.samples[target]) {
      if (type === 'sample:load' && path && window.__TAURI__) {
        if (shared.dirty) throw Error('Save changes before loading ' + name);
        await importFiles([await openedFile({ path, name: path.split(/[\\/]/).at(-1)! })]);
        return;
      }
      throw Error('Open ' + (path || name || 'a sample') + ' in Studio to receive bridge updates.');
    }
    const sample = study.samples[target],
      { data, gates } = sample;
    if (target !== index || type === 'sample:load') change(study, target);
    if (type === 'sample:load') {
      setTab('canvas');
      return;
    }
    if (type === 'plot:focus') {
      const x = data.channels[c.resolveChannelIndex(data, String(p.xChannel ?? p.channel ?? ''))];
      const y = data.channels[c.resolveChannelIndex(data, String(p.yChannel ?? ''))];
      if (!x || (p.yChannel && !y)) throw Error('Bridge requested an unavailable channel');
      const v = viewFor(data, {
        type: 'rectangle',
        xChannel: x.name,
        yChannel: y?.name,
      } as c.RectangleGateNode);
      setFocus({ index: target, gateId: 'root', view: { ...v, type: y ? 'density' : 'histogram' } });
      setTool('select');
      setTab('canvas');
      return;
    }
    if (type === 'qc:highlight') {
      const report = Array.isArray(p.results)
        ? (p.results.find((v) => v.sampleName === data.sampleName) ?? p.results[0])
        : (p.qc ?? p);
      const bin = report?.anomalousIntervals?.[0]?.startBin ?? report?.startBin;
      setHighlight(bin == null ? undefined : Number(bin));
      setTab('canvas');
      return;
    }
    if (type === 'gate:remove') {
      const removeIds = new Set<string>(
        Array.isArray(p.gateIds)
          ? p.gateIds.map(String)
          : p.gateId
            ? [String(p.gateId)]
            : [],
      );
      if (removeIds.size > 0) {
        let size: number;
        do {
          size = removeIds.size;
          for (const g of gates) {
            if (
              (g.parentId && removeIds.has(g.parentId)) ||
              (g.type === 'boolean' && g.refs.some((r) => removeIds.has(r)))
            ) {
              removeIds.add(g.id);
            }
          }
        } while (removeIds.size !== size);
        const remaining = gates.filter((g) => !removeIds.has(g.id));
        const lists = trees();
        lists[target] = remaining;
        remember(trees());
        write(lists, false, study, target);
        const nextNode = remaining.find((g) => g.id === gateId);
        setFocus({ index: target, gateId: nextNode?.id ?? 'root', view: viewFor(data, nextNode) });
        setTab('canvas');
      }
      return;
    }
    const input =
      type === 'gate:propose'
        ? (p.proposals ?? p.gates ?? ws?.gates)
        : (p.gates ?? ws?.gates ?? (p.gate ? [p.gate] : []));
    if (!Array.isArray(input)) throw Error('Invalid bridge gates');
    const list = input.map((x) => c.GateNodeSchema.parse(x.gate ?? x));
    const shouldReplace =
      p.replace === true ||
      p.action === 'remove' ||
      (type === 'gates:sync' && p.replace !== false);
    const merged = shouldReplace ? list : mergeGates(gates, list);
    let base = study;
    if (type === 'workspace:update') {
      const correction =
        p.unmixingModel ??
        p.compensationMatrix ??
        ws?.unmixingModels?.at(-1) ??
        ws?.compensationMatrices?.at(-1);
      if (correction)
        base = await run('correct', study, correction as c.CompensationMatrix | c.SpectralUnmixingModel);
      if (ws?.schemaVersion) base = { ...base, workspace: c.parseWorkspaceJson(ws) };
    }
    const ds = base.samples[target].data;
    await run('validate', ds, merged);
    if (getState().study !== study) throw Error('Workspace changed during bridge update. Retry.');
    if (type === 'gate:propose') {
      setProposal({
        proposals: list.map((gate, i) => ({
          gate,
          confidence: Number(input[i].confidence ?? gate.metadata?.confidence),
          rationale: String(input[i].rationale ?? gate.metadata?.rationale ?? ''),
          estimatedCount: Number(input[i].estimatedCount),
          estimatedPctParent: Number(input[i].estimatedPctParent),
        })),
        check: undefined,
      });
      setDialog('ai');
    } else {
      const lists = trees();
      lists[target] = merged;
      remember(trees());
      write(lists, false, base, target);
      const node = list[0] ?? merged.find((g) => g.id === gateId);
      setFocus({ index: target, gateId: node?.id ?? 'root', view: viewFor(ds, node) });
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
    let incoming = Promise.resolve();
    function connect() {
      try {
        ws = new WebSocket('ws://127.0.0.1:47831');
        ws.onopen = () => setConnected(true);
        ws.onmessage = (e) => {
          try {
            const m = JSON.parse(e.data);
            incoming = incoming
              .then(async () => {
                if (disposed) return;
                await handler.current(m.type, m.payload ?? m);
                // Let React commit sample changes before dispatching a dependent message.
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
              })
              .catch((error) => notify(String(error)));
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
    const clearPeek = () => setPeeking(false);
    function key(e: KeyboardEvent) {
      if (shared.syncing || shared.syncError) return;
      if (e.key === 'Escape') {
        setDialog(null);
        setTool('select');
        setConsole(false);
        setPeeking(false);
        if (zen) setZen(false);
        return;
      }
      const dragging = isGateDragging();
      const inInput =
        e.target instanceof HTMLElement &&
        (e.target.isContentEditable || !!e.target.closest('input,textarea,select'));
      const onWidget =
        e.target instanceof HTMLElement && !!e.target.closest('button,a,input,textarea,select,summary,[role="button"]');
      if (busy || dragging) {
        const lower = e.key.toLowerCase();
        if (
          ((e.metaKey || e.ctrlKey) &&
            (lower === 'k' || (lower === 'z' && (dragging || (!dialog && !inInput))))) ||
          ((dragging || (!dialog && !inInput)) &&
            (e.key === 'Delete' || e.key === 'Backspace' || e.key.startsWith('Arrow')))
        ) {
          e.preventDefault();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setDialog('palette');
        return;
      }
      if (!popout && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        openImport('replace');
        return;
      }
      if (!popout && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveWorkspaceFile();
        return;
      }
      if (!popout && (e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
        return;
      }
      if (dialog || busy || e.defaultPrevented || inInput) return;
      if (e.key === ' ' && !onWidget && tab === 'canvas' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setPeeking(true);
        return;
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (tab === 'canvas') {
          const toolKeys: Record<string, Drawing> = {
            v: 'select',
            p: 'polygon',
            r: 'rectangle',
            e: 'ellipse',
            q: 'quadrant',
            g: 'range',
          };
          const mapped = toolKeys[e.key.toLowerCase()];
          if (mapped) {
            e.preventDefault();
            pickTool(mapped);
            return;
          }
          if (e.key.toLowerCase() === 'x') {
            e.preventDefault();
            swapAxes();
            return;
          }
          if (!popout && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            setZen((v) => !v);
            return;
          }
        }
        if ((e.key === '[' || e.key === ']') && study.samples.length > 1) {
          e.preventDefault();
          const delta = e.key === ']' ? 1 : -1;
          const nextIdx = (index + delta + study.samples.length) % study.samples.length;
          change(study, nextIdx, true);
          notify(study.samples[nextIdx].name + ' (' + (nextIdx + 1) + '/' + study.samples.length + ')');
          return;
        }
      }
      if (tab === 'canvas' && gate && tool === 'select') {
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          remove();
          return;
        }
        if (gate.type !== 'boolean' && e.key.startsWith('Arrow') && !e.metaKey && !e.ctrlKey) {
          e.preventDefault();
          const nextGate = nudge(gate, viewFor(data, gate), view, e.key, e.shiftKey ? 0.02 : 0.002);
          const now = Date.now();
          const sess = nudgeSession.current;
          if (sess && sess.gateId === gate.id && now - sess.at <= 350) {
            nudgeSession.current = { gateId: gate.id, at: now };
            const nextList = replaceGate(gates, nextGate);
            const all = trees();
            all[index] = nextList;
            write(all, false);
          } else {
            edit(nextGate, true, gates);
            nudgeSession.current = { gateId: gate.id, at: now };
          }
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        travel(e.shiftKey);
      }
    }
    function keyup(e: KeyboardEvent) {
      if (e.key === ' ') setPeeking(false);
    }
    window.addEventListener('keydown', key);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', clearPeek);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', clearPeek);
    };
  });
  return {
    study,
    workspace,
    markSaved,
    saveWorkspaceFile,
    removeSample,
    importMode,
    setImportMode,
    openImport,
    setLayout,
    dirty: shared.dirty,
    lut,
    fmo,
    setLut: (lut: c.ColormapName) => update({ lut }),
    setFmo: (fmo: boolean) => update({ fmo }),
    disabledComp,
    toggleComp,
    remove,
    openPlot,
    drillGate,
    drilled: !!drilled && !!gate,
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
    setTool: pickTool,
    view,
    setView,
    swapAxes,
    tab,
    setTab,
    light,
    setLight,
    fontPreset,
    setFontPreset,
    zen,
    setZen,
    sidebarCollapsed,
    setSidebarCollapsed,
    peeking,
    hoveredGateId,
    setHoveredGateId,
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
    importFiles,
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
