import type { jobs } from '../workers/engine';
import { useEffect, useState } from 'react';
import * as c from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';

import { Channel, Icon, num, save } from './UI';
import { StatsTable } from './StatsTable';
import { DownloadMenu } from './DownloadMenu';
import { fluorescenceAreaChannels } from '../store/fluorescence';

const QUICK_HIDDEN_KEY = 'flowcyto.quickTable.hidden.v2';
const QUICK_EXTRA_KEY = 'flowcyto.quickTable.extraChannels.v1';
const BASE_STATS = ['Count', '% Parent', '% Total'];
const readList = (key: string, fallback: string[]) => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : fallback;
  } catch {
    return fallback;
  }
};
/** Intensity statistics, one column per fluorescence channel. */
const INTENSITY = [
  ['MFI', 'mean'],
  ['Median', 'median'],
  ['gMFI', 'gMFI'],
  ['rSD', 'rSD'],
  ['CV%', 'cv'],
  ['rCV%', 'rCV'],
  ['Stain Index', 'stain'],
] as const;
/** Shown only when added back from the Quick table's "Add back" menu. */
const DEFAULT_HIDDEN = ['Median', 'gMFI', 'rSD', 'CV%', 'rCV%', 'Stain Index'];

interface QuickCol {
  key: string;
  stat: string;
  channel?: string;
  get: (st: { count: number; pctParent: number; pctTotal: number; channels: Record<string, Record<string, number> | undefined> }) => number;
}
type Result = ReturnType<typeof jobs.stats>;
function Assays({ cycle: a, proliferation: b, beads }: Result) {
  if (a || b)
    return (
      <div className={'grid gap-3 assayFit ' + (a && b ? 'grid-cols-2' : 'grid-cols-1')}>
        {a && (
          <section className="card blockPanel">
            <h2>Cell-Cycle DNA Fit (Watson-Pragmatic Model)</h2>
            <p>
              {a.dnaChannel} · Fitted fractions: G0/G1 {num(a.pctG0G1, 1)}% · S {num(a.pctS, 1)}% · G2/M{' '}
              {num(a.pctG2M, 1)}%
            </p>
            <svg viewBox="0 0 480 170" role="img" aria-label="Cell-cycle DNA intensity histogram and model fit">
              {(['observed', 'fitted', 'g0g1', 's', 'g2m'] as const).map((key, i) => {
                const max = Math.max(...a.fitCurve.map((p) => Math.max(p.observed, p.fitted)), 1);
                return (
                  <polyline
                    key={key}
                    fill="none"
                    stroke={['#85858e', '#5475ad', '#37836d', '#b57025', '#8b68ad'][i]}
                    strokeWidth="2"
                    points={a.fitCurve
                      .map((p, j) => [(j * 480) / a.fitCurve.length, 164 - (p[key] * 155) / max].join(','))
                      .join(' ')}
                  />
                );
              })}
            </svg>
            <p>
              X: DNA intensity · Y: relative count · Observed (gray) · Fit (blue) · G0/G1 (green) · S (amber) ·
              G2/M (purple) · G2/G1 {num(a.g2g1Ratio, 2)} · CV G1 {num(a.cvG1, 2)}% · Model fractions differ from
              hard 1D gate boundaries.
            </p>
          </section>
        )}
        {b && (
          <section className="card blockPanel">
            <h2>CFSE Proliferation Generations</h2>
            <p>
              {b.dyeChannel} · Division index {num(b.divisionIndex, 2)} · Proliferation index{' '}
              {num(b.proliferationIndex, 2)} · {num(b.percentDivided, 1)}% precursor-weighted divided (bars show
              fitted event fraction per generation, distinct from raw CFSE-low gate %)
            </p>
            {b.generations.map((g) => {
              const maxFrac = Math.max(...b.generations.map((q) => q.fraction), 1e-6);
              return (
                <div className="barRow" key={g.generation}>
                  G{g.generation}
                  <div className="microBar" role="progressbar" aria-valuenow={g.fraction} aria-valuemax={maxFrac}>
                    <i style={{ width: Math.min(100, (g.fraction / maxFrac) * 100) + '%' }} />
                  </div>
                  <code>{num(100 * g.fraction, 1)}%</code>
                </div>
              );
            })}
          </section>
        )}
      </div>
    );
  if (beads)
    return (
      <section className="card blockPanel">
        <h2>Multiplex Cytokine Bead Assay</h2>
        <p className="smallText">
          Relative PE bars normalized to highest analyte median (
          {num(Math.max(...beads.analytes.map((x) => x.peMedian), 1))} RFU).
        </p>
        <table>
          <thead>
            <tr>
              <th>Analyte</th>
              <th>Events</th>
              <th>APC median</th>
              <th>PE median</th>
              <th>PE gMFI</th>
              <th>PE median intensity</th>
            </tr>
          </thead>
          <tbody>
            {beads.analytes.map((a) => (
              <tr key={a.id}>
                <th>{a.name}</th>
                <td>{a.count}</td>
                <td>{num(a.apcMedian)}</td>
                <td>{num(a.peMedian)}</td>
                <td>{num(a.peGMFI)}</td>
                <td>
                  {(() => {
                    const maxPe = Math.max(...beads.analytes.map((x) => x.peMedian), 1);
                    return (
                      <div className="microBar" role="progressbar" aria-valuenow={a.peMedian} aria-valuemax={maxPe}>
                        <i style={{ width: Math.min(100, (a.peMedian / maxPe) * 100) + '%' }} />
                      </div>
                    );
                  })()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    );
  return null;
}
export function StatsAndAssaysView() {
  const s = useStudio(),
    { data, gates, study, root } = s;
  const [channel, set] = useState(s.view.x);
  const activeChannel = data.channels.some((ch) => ch.name === channel)
    ? channel
    : (data.channels[0]?.name ?? s.view.x);
  const [sort, order] = useState<{ k: string; d: number }>({ k: '', d: 1 });
  const { value, error } = useResult(
    () => run('stats', data, gates, activeChannel, root),
    [data, gates, activeChannel, root],
  );
  // Quick table (fork): every population of each sample in the Statistics table, or of the active sample.
  const [tableSamples, setTableSamples] = useState<string[]>([]);
  const quickSamples = (tableSamples.length ? tableSamples : [s.sample.name])
    .map((name) => study.samples.find((x) => x.name === name))
    .filter((x): x is NonNullable<typeof x> => !!x);
  // Channels with intensity columns: every fluorescence area channel, plus any the user added (e.g. FSC-A).
  const [extra, setExtra] = useState<string[]>(() => readList(QUICK_EXTRA_KEY, []));
  const auto = fluorescenceAreaChannels(data.channels);
  const fluor = [...auto, ...extra.filter((ch) => !auto.includes(ch) && data.channels.some((x) => x.name === ch))];
  const allCols: QuickCol[] = [
    { key: 'Count', stat: 'Count', get: (st) => st.count },
    { key: '% Parent', stat: '% Parent', get: (st) => st.pctParent },
    { key: '% Total', stat: '% Total', get: (st) => st.pctTotal },
    ...fluor.flatMap((ch) =>
      INTENSITY.map(([stat, f]): QuickCol => ({ key: stat + ' · ' + ch, stat, channel: ch, get: (st) => st.channels[ch]?.[f] ?? NaN })),
    ),
  ];
  const quick = useResult(
    async () =>
      Promise.all(
        quickSamples.map(async (sm) => ({
          sm,
          stats: await run(
            'tableStats',
            sm.data,
            sm.gates,
            ['root', ...sm.gates.map((g) => g.id)],
            fluor.filter((ch) => sm.data.channels.some((x) => x.name === ch)),
            s.exclude ? sm.qc.mask : undefined,
          ),
        })),
      ),
    [quickSamples.map((x) => x.name).join('|'), study.samples, fluor.join('|'), s.exclude],
  );
  // Row layout: [sample, population, ...one value per entry of allCols].
  const table: (string | number)[][] = (quick.value ?? []).flatMap(({ sm, stats }) =>
    ['root', ...sm.gates.map((g) => g.id)].flatMap((id) => {
      const st = stats[id];
      if (!st) return [];
      return [
        [
          sm.name,
          id === 'root' ? 'All Events' : (sm.gates.find((g) => g.id === id)?.name ?? id),
          ...allCols.map((col) => col.get(st as Parameters<QuickCol['get']>[0])),
        ],
      ];
    }),
  );
  const sortIdx = sort.k === 'Sample' ? 0 : sort.k === 'Population' ? 1 : allCols.findIndex((col) => col.key === sort.k) + 2;
  if (sortIdx >= 0 && sort.k)
    table.sort(
      (a, b) =>
        sort.d *
        (sortIdx > 1 ? Number(a[sortIdx]) - Number(b[sortIdx]) : String(a[sortIdx]).localeCompare(String(b[sortIdx]))),
    );
  const [batch, toggle] = useState(false);
  // Quick table: columns the user removed (by header name), kept between visits.
  const [hidden, setHidden] = useState<string[]>(() => readList(QUICK_HIDDEN_KEY, DEFAULT_HIDDEN));
  useEffect(() => {
    try {
      localStorage.setItem(QUICK_HIDDEN_KEY, JSON.stringify(hidden));
      localStorage.setItem(QUICK_EXTRA_KEY, JSON.stringify(extra));
    } catch {
      /* storage unavailable */
    }
  }, [hidden, extra]);
  const isHidden = (col: QuickCol) => hidden.includes(col.stat) || hidden.includes(col.key);
  // Row indices of the visible columns (0 = Sample, 1 = Population).
  const shown = [0, 1, ...allCols.flatMap((col, i) => (isHidden(col) ? [] : [i + 2]))];
  const colAt = (i: number) => allCols[i - 2];
  const headerAt = (i: number) => (i === 0 ? 'Sample' : i === 1 ? 'Population' : colAt(i).stat);
  const keyAt = (i: number) => (i <= 1 ? headerAt(i) : colAt(i).key);
  const chLabel = (name: string) => {
    const m = data.channels.find((ch) => ch.name === name);
    return m?.stain && m.stain !== m.name ? m.stain + ' · ' + m.name : name;
  };
  // "Add column": a statistic, and for intensity statistics a channel or all fluorescence channels.
  const [pickStat, setPickStat] = useState('MFI');
  const [pickCh, setPickCh] = useState('*');
  const addColumn = () => {
    if (BASE_STATS.includes(pickStat)) return setHidden(hidden.filter((h) => h !== pickStat));
    if (pickCh === '*') return setHidden(hidden.filter((h) => h !== pickStat && !h.startsWith(pickStat + ' · ')));
    const isNew = !fluor.includes(pickCh);
    const channels = isNew ? [...fluor, pickCh] : fluor;
    let next = hidden;
    // Showing one channel of a statistic hidden for all channels: hide the others one by one instead.
    if (next.includes(pickStat))
      next = [...next.filter((h) => h !== pickStat), ...channels.map((ch) => pickStat + ' · ' + ch)];
    // A newly added channel brings only the chosen statistic.
    if (isNew) {
      setExtra([...extra, pickCh]);
      next = [...next, ...INTENSITY.map(([st]) => st + ' · ' + pickCh).filter((k) => k !== pickStat + ' · ' + pickCh)];
    }
    setHidden([...new Set(next.filter((h) => h !== pickStat + ' · ' + pickCh))]);
  };
  const group = useResult(
    async () => (batch ? run('groupStats', study.samples, activeChannel, s.exclude) : undefined),
    [batch, study.samples, activeChannel, s.exclude],
  );
  const wsp = () =>
    c.writeWsp({
      samples: [
        {
          name: s.sample.raw.sampleName,
          gates,
          spillover: study.comp
            ? { channels: study.comp.channels, matrix: study.comp.spillover }
            : s.sample.raw.spillover,
          transforms: study.workspace.transforms,
        },
      ],
    });
  const exports = {
    'Python AnnData / FlowKit': async () => {
      await save('flowcyto-python.zip', await run('python', data, s.sample.raw, wsp()), 'application/zip');
    },
    'R flowCore': async () => {
      await save(
        'flowCore.R',
        c.exportRFlowCoreScript(data, {
          fcsFileName: s.sample.raw.sampleName.replace(/[^a-zA-Z0-9_. -]/g, '_'),
        }),
        'text/plain',
      );
    },
    'FlowJo .wsp': async () => {
      await save('workspace.wsp', wsp(), 'application/xml');
    },
    'Gating-ML 2.0': async () => {
      await save('gates.xml', c.writeGatingMl(gates, study.workspace.transforms), 'application/xml');
    },
    '.flowcyto.json': async () => {
      await s.saveWorkspaceFile(true);
    },
  };
  // Quick table as shown (visible columns, current sort) for download.
  const quickPlain = () => ({
    headers: shown.map((i) => (i > 1 && colAt(i).channel ? colAt(i).stat + ' · ' + chLabel(colAt(i).channel!) : headerAt(i))),
    rows: table.map((row) => shown.map((i) => row[i])),
  });
  // Prism: % Parent of every gated population, one column per sample in the Quick table.
  const quickPrism = async () => {
    await save(
      'quick-table.pzfx',
      c.exportPrismPzfx([
        {
          groupName: 'Samples',
          samples: (quick.value ?? []).map(({ sm, stats }) => ({
            sampleName: sm.name,
            stats: sm.gates.flatMap((g) => {
              const st = stats[g.id];
              return st
                ? [{ gateId: g.id, gateName: g.name, parentId: g.parentId, count: st.count, parentCount: NaN, totalCount: NaN, pctParent: st.pctParent, pctTotal: st.pctTotal, channels: {} }]
                : [];
            }),
          })),
        },
      ]),
      'application/xml',
    );
  };
  return (
    <div className="page">
      <div className="row spread wrap">
        <div>
          <h1>Stats Table</h1>
          <p className="tabSubtitle">
            Population counts, % Parent and MFI. Each table has its own Download button (CSV, Excel, Prism).
          </p>
        </div>
        <button aria-pressed={batch} className={batch ? 'active' : ''} onClick={() => toggle(!batch)}>
          Batch Group Table
        </button>
        {batch && <Channel ds={data} value={activeChannel} onChange={set} axis="Marker" />}
      </div>
      {batch ? (
        <section className="card blockPanel">
          <div className="row wrap">
            <h2>Group · {s.exclude ? 'QC retained' : 'All events'}</h2>
            <DownloadMenu
              name="Batch Group Table"
              file="batch-group-table"
              testId="download-batch-table"
              disabled={!group.value}
              getTable={() => group.value!}
              extra={[
                {
                  label: 'GraphPad Prism (.pzfx)',
                  run: async () =>
                    void (await save('batch-group-table.pzfx', await run('batchExport', group.value!, 'prism'), 'application/xml')),
                },
              ]}
            />
          </div>
          <p>
            Populations align by gate ID. Missing gates, markers and undefined statistics are blank in
            exports.
          </p>
          {group.value ? (
            <div className="tableScroll">
              <table data-testid="batch-table">
                <thead>
                  <tr>
                    {group.value.headers.map((h, i) => (
                      <th key={i}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {group.value.rows.map((row, i) => (
                    <tr key={i}>
                      {row.map((v, j) => (
                        <td key={j}>{typeof v === 'number' ? num(v, 2) : v}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            (group.error ?? 'Computing group…')
          )}
        </section>
      ) : (
        <>
          <div className="row wrap">
            <span className="smallText">Workspace &amp; scripts (gates, not tables):</span>
            {Object.entries(exports).map(([k, fn]) => {
              const scopeTitle: Record<string, string> = {
                'Python AnnData / FlowKit': 'Download ZIP with compensated/raw .fcs, .wsp, and runnable Python script for active sample',
                'R flowCore': 'Download runnable R flowCore script referencing the active sample FCS',
                'FlowJo .wsp': 'Export FlowJo XML workspace for active sample gates + FCS filename reference',
                'Gating-ML 2.0': 'Export ISAC Gating-ML 2.0 XML gates + transforms',
                '.flowcyto.json': 'Save full FlowCyto-Plus workspace (all samples, gates, transforms, layouts)',
              };
              return (
                <button key={k} title={scopeTitle[k]} disabled={!value} onClick={() => s.task(fn)}>
                  {k}
                </button>
              );
            })}
            <button data-testid="export-notion" onClick={() => s.setDialog('notion')}>
              <Icon name="export" size={14} />
              Notion Report
            </button>
          </div>
          <p className="smallText">
            These exports cover the <strong>active sample</strong>'s gates and data. To download a table, use the{' '}
            <strong>Download</strong> button on that table (CSV, Excel or tab-separated text).
          </p>
          <StatsTable onSamples={setTableSamples} />
          {value ? (
            <>
              <Assays {...value} />
              <details className="card blockPanel autoStats" data-testid="auto-stats">
                <summary>
                  <h2>
                    Quick table:{' '}
                    {quickSamples.length === 1 ? quickSamples[0].name : quickSamples.length + ' samples'}
                  </h2>
                </summary>
                <p>
                  Summarizes every population of{' '}
                  {tableSamples.length ? 'each sample in the Statistics table above' : 'the selected sample'}. By default
                  MFI has one column per fluorescence area channel{auto.length ? ' (' + auto.length + ' in this file)' : ''}.
                  Add the statistics you want as columns, for all channels or one, and remove any column with ×.
                  {!hidden.includes('Stain Index') && ' Stain index uses the rest of each parent as the negative reference.'}
                </p>
                <div className="row wrap quickTableControls">
                  <span className="smallText">Add column</span>
                  <select aria-label="Quick table statistic" data-testid="quick-add-stat" value={pickStat} onChange={(e) => setPickStat(e.target.value)}>
                    {[...BASE_STATS, ...INTENSITY.map(([st]) => st)].map((st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    ))}
                  </select>
                  {!BASE_STATS.includes(pickStat) && (
                    <select aria-label="Quick table channel" data-testid="quick-add-channel" value={pickCh} onChange={(e) => setPickCh(e.target.value)}>
                      <option value="*">All fluorescence channels</option>
                      {data.channels
                        .filter((ch) => !/^time$/i.test(ch.name))
                        .map((ch) => (
                          <option key={ch.name} value={ch.name}>
                            {chLabel(ch.name)}
                          </option>
                        ))}
                    </select>
                  )}
                  <button data-testid="quick-add-col" onClick={addColumn}>
                    <Icon name="plus" size={12} /> Add column
                  </button>
                  <span style={{ flex: 1 }} />
                  <DownloadMenu
                    name="Quick table"
                    file="quick-table"
                    testId="download-quick-table"
                    disabled={!table.length}
                    getTable={quickPlain}
                    extra={[{ label: 'GraphPad Prism, % Parent (.pzfx)', run: quickPrism }]}
                  />
                </div>
                <div className="tableScroll">
                  <table data-testid="stats-table" className="quickStatsTable">
                    <thead>
                      <tr>
                        {shown.map((i) => (
                          <th key={keyAt(i)}>
                            <div className="quickTh">
                              <button
                                className="flat"
                                onClick={() => order({ k: keyAt(i), d: sort.k === keyAt(i) ? -sort.d : 1 })}
                              >
                                {headerAt(i)}
                                {keyAt(i) === sort.k ? (sort.d > 0 ? ' ↑' : ' ↓') : ''}
                              </button>
                              {i > 1 && (
                                <button
                                  className="flat xBtn"
                                  aria-label={'Remove column ' + keyAt(i)}
                                  title={'Remove ' + keyAt(i)}
                                  onClick={() => setHidden([...hidden, keyAt(i)])}
                                >
                                  ×
                                </button>
                              )}
                            </div>
                            {i > 1 && colAt(i).channel && <div className="quickThChannel">{chLabel(colAt(i).channel!)}</div>}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {table.map((row, r) => (
                        <tr key={r}>
                          {shown.map((j) => (
                            <td key={keyAt(j)}>{typeof row[j] === 'string' ? row[j] : num(row[j] as number, j === 2 ? 0 : 2)}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </>
          ) : (
            (error ?? 'Computing statistics…')
          )}
        </>
      )}
    </div>
  );
}
