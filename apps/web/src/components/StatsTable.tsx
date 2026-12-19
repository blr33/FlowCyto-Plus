import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';
import { DRAG_GATE, DRAG_SAMPLE } from './WorkspaceTree';
import { Icon, num, save } from './UI';

// A user-built statistics table, in the spirit of a cytometry "table editor":
// rows are sample × population pairs dragged in from the sidebar, columns are
// statistics the user adds. Nothing is added automatically.

type StatKey = 'count' | 'pctParent' | 'pctTotal' | 'mean' | 'gMFI' | 'median' | 'rSD' | 'cv' | 'rCV' | 'stain';
type Row = { sample: string; gateId: string };
type Col = { stat: StatKey; channel?: string };
type Saved = { rows: Row[]; cols: Col[] };

const STATS: Record<StatKey, { label: string; channel: boolean; digits: number; pct?: boolean }> = {
  count: { label: 'Count', channel: false, digits: 0 },
  pctParent: { label: '% of Parent', channel: false, digits: 1, pct: true },
  pctTotal: { label: '% of Total', channel: false, digits: 1, pct: true },
  mean: { label: 'Mean (MFI)', channel: true, digits: 1 },
  gMFI: { label: 'Geometric Mean', channel: true, digits: 1 },
  median: { label: 'Median', channel: true, digits: 1 },
  rSD: { label: 'Robust SD', channel: true, digits: 1 },
  cv: { label: 'CV %', channel: true, digits: 1 },
  rCV: { label: 'Robust CV %', channel: true, digits: 1 },
  stain: { label: 'Stain Index', channel: true, digits: 2 },
};

const storageKey = (fixture: string) => 'flowcyto.statsTable.v1:' + fixture;
function load(fixture: string): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(storageKey(fixture)) ?? 'null');
    if (v && Array.isArray(v.rows) && Array.isArray(v.cols)) return v;
  } catch {
    /* Ignore unreadable storage. */
  }
  return { rows: [], cols: [] };
}

/** onSamples reports the samples currently in the table (in table order), so the Quick table can follow them. */
export function StatsTable({ onSamples }: { onSamples?: (names: string[]) => void } = {}) {
  const s = useStudio(),
    { study, data } = s;
  const [table, setTable] = useState<Saved>(() => load(study.fixture));
  useEffect(() => setTable(load(study.fixture)), [study.fixture]);
  const update = (next: Saved) => {
    setTable(next);
    try {
      localStorage.setItem(storageKey(study.fixture), JSON.stringify(next));
    } catch {
      /* Keep in memory only. */
    }
  };
  const { rows, cols } = table;
  const sampleKey = [...new Set(rows.map((r) => r.sample))].join('\u0000');
  useEffect(() => {
    onSamples?.(sampleKey ? sampleKey.split('\u0000') : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sampleKey]);

  const sampleIndex = (name: string) => study.samples.findIndex((x) => x.name === name);
  const gateName = (sample: string, gateId: string) => {
    if (gateId === 'root') return 'All Events';
    const sm = study.samples[sampleIndex(sample)];
    return sm?.gates.find((g) => g.id === gateId)?.name;
  };

  const addRows = (next: Row[]) => {
    const key = (r: Row) => r.sample + '\u0000' + r.gateId;
    const have = new Set(rows.map(key));
    const fresh = next.filter((r) => !have.has(key(r)) && (have.add(key(r)), true));
    if (fresh.length) update({ rows: [...rows, ...fresh], cols });
  };
  const addPopulation = (gateId: string) => {
    const samples = [...new Set(rows.map((r) => r.sample))];
    addRows((samples.length ? samples : [s.sample.name]).map((sample) => ({ sample, gateId })));
  };
  const addSample = (sample: string) => {
    const gateIds = [...new Set(rows.map((r) => r.gateId))];
    addRows((gateIds.length ? gateIds : [s.gateId]).map((gateId) => ({ sample, gateId })));
  };

  const [over, setOver] = useState(false);
  const accepts = (e: DragEvent) => e.dataTransfer.types.includes(DRAG_GATE) || e.dataTransfer.types.includes(DRAG_SAMPLE);
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const gate = e.dataTransfer.getData(DRAG_GATE);
    const sample = e.dataTransfer.getData(DRAG_SAMPLE);
    if (gate) addPopulation(gate);
    else if (sample) addSample(sample);
  };

  // Manual add controls (for keyboard users or when dragging is awkward).
  const [pickSample, setPickSample] = useState(s.sample.name);
  const [pickGate, setPickGate] = useState('root');
  const pickGates = study.samples[sampleIndex(pickSample)]?.gates ?? [];
  const [pickStat, setPickStat] = useState<StatKey>('count');
  const [pickChannel, setPickChannel] = useState(s.view.x);
  const channelLabel = (name?: string) => {
    const ch = data.channels.find((x) => x.name === name);
    return ch ? (ch.stain && ch.stain !== ch.name ? ch.stain + ' (' + ch.name + ')' : ch.name) : (name ?? '');
  };

  // Compute per sample: only the populations and channels the table uses.
  const channels = useMemo(() => [...new Set(cols.filter((c) => c.channel).map((c) => c.channel!))], [cols]);
  const bySample = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const r of rows) m.set(r.sample, [...new Set([...(m.get(r.sample) ?? []), r.gateId])]);
    return m;
  }, [rows]);
  const result = useResult(
    async () => {
      const out = new Map<string, Awaited<ReturnType<typeof run<'tableStats'>>>>();
      if (!cols.length) return out;
      for (const [name, ids] of bySample) {
        const sm = study.samples[sampleIndex(name)];
        if (!sm) continue;
        out.set(name, await run('tableStats', sm.data, sm.gates, ids, channels, s.exclude ? sm.qc.mask : undefined));
      }
      return out;
    },
    [bySample, channels, cols.length, study.samples, s.exclude],
  );
  const cell = (r: Row, c: Col): number => {
    const st = result.value?.get(r.sample)?.[r.gateId];
    if (!st) return NaN;
    if (c.stat === 'count' || c.stat === 'pctParent' || c.stat === 'pctTotal') return st[c.stat];
    return st.channels[c.channel ?? '']?.[c.stat] ?? NaN;
  };
  const fmt = (v: number, c: Col) =>
    Number.isFinite(v) ? num(v, STATS[c.stat].digits) + (STATS[c.stat].pct ? '%' : '') : '—';
  const colLabel = (c: Col) => STATS[c.stat].label + (c.channel ? ' · ' + channelLabel(c.channel) : '');

  const exportCsv = () =>
    s.task(async () => {
      const q = (v: string) => '"' + v.replace(/"/g, '""') + '"';
      const lines = [
        ['Sample', 'Population', ...cols.map(colLabel)].map(q).join(','),
        ...rows.map((r) =>
          [q(r.sample), q(gateName(r.sample, r.gateId) ?? '(missing)'), ...cols.map((c) => {
            const v = cell(r, c);
            return Number.isFinite(v) ? String(v) : '';
          })].join(','),
        ),
      ];
      await save('stats-table.csv', lines.join('\n') + '\n', 'text/csv');
    });

  return (
    <section className="card blockPanel statsEditor" data-testid="stats-editor">
      <div className="row spread wrap">
        <h2>Statistics table</h2>
        <div className="row wrap" style={{ gap: 6 }}>
          <button disabled={!rows.length || !cols.length} onClick={exportCsv}>
            Export table CSV
          </button>
          <button className="flat" disabled={!rows.length && !cols.length} onClick={() => update({ rows: [], cols: [] })}>
            Clear
          </button>
        </div>
      </div>
      <p className="smallText">
        Drag populations or samples from the left panel onto the table. A population is added for every sample
        already in the table, and a sample is added for every population already in it. Add the statistics you
        want as columns. Remove anything with ×.
      </p>
      <div className="row wrap statsEditorControls">
        <span className="smallText">Add column</span>
        <select aria-label="Statistic" data-testid="add-col-stat" value={pickStat} onChange={(e) => setPickStat(e.target.value as StatKey)}>
          {Object.entries(STATS).map(([k, v]) => (
            <option key={k} value={k}>
              {v.label}
            </option>
          ))}
        </select>
        {STATS[pickStat].channel && (
          <select aria-label="Parameter" data-testid="add-col-channel" value={pickChannel} onChange={(e) => setPickChannel(e.target.value)}>
            {data.channels
              .filter((ch) => !/^time$/i.test(ch.name))
              .map((ch) => (
                <option key={ch.name} value={ch.name}>
                  {channelLabel(ch.name)}
                </option>
              ))}
          </select>
        )}
        <button
          data-testid="add-col"
          onClick={() => {
            const col: Col = STATS[pickStat].channel ? { stat: pickStat, channel: pickChannel } : { stat: pickStat };
            if (!cols.some((c) => c.stat === col.stat && c.channel === col.channel)) update({ rows, cols: [...cols, col] });
          }}
        >
          <Icon name="plus" size={12} /> Add column
        </button>
        <span className="statsEditorSep" />
        <span className="smallText">Add row</span>
        <select aria-label="Sample" data-testid="add-row-sample" value={pickSample} onChange={(e) => setPickSample(e.target.value)}>
          {study.samples.map((x, i) => (
            <option key={i} value={x.name}>
              {x.name}
            </option>
          ))}
        </select>
        <select aria-label="Population" data-testid="add-row-gate" value={pickGate} onChange={(e) => setPickGate(e.target.value)}>
          <option value="root">All Events</option>
          {pickGates.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
        <button data-testid="add-row" onClick={() => addRows([{ sample: pickSample, gateId: pickGate }])}>
          <Icon name="plus" size={12} /> Add row
        </button>
      </div>
      <div
        className={'statsDrop' + (over ? ' over' : '') + (rows.length ? '' : ' empty')}
        data-testid="stats-drop"
        onDragOver={(e) => {
          if (!accepts(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        {rows.length ? (
          <div className="tableScroll">
            <table data-testid="custom-stats-table" className="customStatsTable">
              <thead>
                <tr>
                  <th />
                  <th>Sample</th>
                  <th>Population</th>
                  {cols.map((c, j) => (
                    <th key={j}>
                      <span className="colHead">
                        {colLabel(c)}
                        <button
                          className="flat xBtn"
                          aria-label={'Remove column ' + colLabel(c)}
                          title="Remove column"
                          onClick={() => update({ rows, cols: cols.filter((_, k) => k !== j) })}
                        >
                          ×
                        </button>
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const name = gateName(r.sample, r.gateId);
                  return (
                    <tr key={r.sample + r.gateId}>
                      <td>
                        <button
                          className="flat xBtn"
                          aria-label={'Remove row ' + r.sample + ' ' + (name ?? '')}
                          title="Remove row"
                          onClick={() => update({ rows: rows.filter((_, k) => k !== i), cols })}
                        >
                          ×
                        </button>
                      </td>
                      <th>{r.sample}</th>
                      <th>{name ?? <span className="muted">(not in this sample)</span>}</th>
                      {cols.map((c, j) => (
                        <td key={j}>{result.value ? fmt(cell(r, c), c) : '…'}</td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!cols.length && <p className="smallText">Add a column to choose which statistics to show.</p>}
          </div>
        ) : (
          <div className="statsDropHint">
            <Icon name="plus" size={16} />
            Drop populations or samples here
          </div>
        )}
      </div>
      {result.error && <p className="warn">{result.error}</p>}
    </section>
  );
}
