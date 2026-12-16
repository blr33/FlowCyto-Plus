import type { jobs } from '../workers/engine';
import { useState } from 'react';
import * as c from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';
import { snapshot } from '../store/model';
import { Channel, num, save } from './UI';

const headers = [
  'Population',
  'Count',
  '% Parent',
  '% Total',
  'MFI',
  'gMFI',
  'Median',
  'rSD',
  'CV%',
  'rCV%',
  'Stain Index',
];
type Result = ReturnType<typeof jobs.stats>;
function Assays({ cycle: a, proliferation: b, beads }: Result) {
  if (a && b)
    return (
      <div className="grid grid-cols-2 gap-3">
        <section className="card blockPanel">
          <h2>Cell-Cycle DNA Fit</h2>
          <p>
            G0/G1 {num(a.pctG0G1, 1)}% · S {num(a.pctS, 1)}% · G2/M {num(a.pctG2M, 1)}%
          </p>
          <svg viewBox="0 0 480 170">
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
            Observed (gray) · Fit (blue) · G2/G1 {num(a.g2g1Ratio, 2)} · CV G1 {num(a.cvG1, 2)}%
          </p>
        </section>
        <section className="card blockPanel">
          <h2>CFSE Proliferation Generations</h2>
          <p>
            Division index {num(b.divisionIndex, 2)} · Proliferation index {num(b.proliferationIndex, 2)} ·{' '}
            {num(b.percentDivided, 1)}% divided
          </p>
          {b.generations.map((g) => (
            <div className="barRow" key={g.generation}>
              G{g.generation}
              <meter value={g.fraction} max={Math.max(...b.generations.map((q) => q.fraction))} />
              <code>{num(100 * g.fraction, 1)}%</code>
            </div>
          ))}
        </section>
      </div>
    );
  if (beads)
    return (
      <section className="card blockPanel">
        <h2>Multiplex Cytokine Bead Assay</h2>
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
                  <meter value={a.peMedian} max={Math.max(...beads.analytes.map((x) => x.peMedian))} />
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
    { data, gates, study, index, root } = s;
  const [channel, set] = useState(s.view.x);
  const [sort, order] = useState({ i: -1, d: 1 });
  const { value, error } = useResult(
    () => run('stats', data, gates, channel, root),
    [data, gates, channel, root],
  );
  const rows = value?.rows ?? [];
  const table = rows.map((r) => {
    const m = r.channels[channel];
    return [
      r.gateName,
      r.count,
      r.pctParent,
      r.pctTotal,
      m.mean,
      m.gMFI,
      m.median,
      m.rSD,
      m.cv,
      m.rCV,
      r.stain,
    ];
  });
  if (sort.i >= 0)
    table.sort(
      (a, b) =>
        sort.d * (sort.i ? Number(a[sort.i]) - Number(b[sort.i]) : String(a[0]).localeCompare(String(b[0]))),
    );
  const ws = snapshot(study, index);
  const wsp = () =>
    c.writeWsp({
      samples: [
        { name: s.sample.raw.sampleName, gates, spillover: data.spillover, transforms: ws.transforms },
      ],
    });
  function python() {
    const bundle = c.exportPythonHandoff(data, { fcsFileName: 'sample.fcs' });
    const files = {
      'events.csv': bundle.eventsCsv,
      'metadata.json': bundle.metadataJson,
      'anndata_export.py': bundle.exportAnnDataScript,
      'flowkit_load.py': bundle.loadFlowKitScript,
      'workspace.wsp': wsp(),
    };
    save(
      'flowcyto-python.zip',
      c.createZipArchive([
        ...Object.entries(files).map(([name, content]) => ({
          name,
          data: new TextEncoder().encode(content),
        })),
        { name: 'sample.fcs', data: c.writeFcs(s.sample.raw) },
      ]),
    );
  }
  function csv() {
    const header = 'Sample,GateID,Population,ParentID,Count,PctParent,PctTotal';
    const escape = (v: string | number) =>
      typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : '"' + v.replaceAll('"', '""') + '"';
    const lines = rows.map((r) => {
      const m = r.channels[channel];
      return [
        data.sampleName,
        r.gateId,
        r.gateName,
        r.parentId ?? 'root',
        r.count,
        r.pctParent,
        r.pctTotal,
        channel,
        m.mean,
        m.gMFI,
        m.median,
        m.rSD,
        m.cv,
        m.rCV,
        r.stain,
      ]
        .map(escape)
        .join(',');
    });
    return [header + ',Channel,MFI,gMFI,Median,rSD,CV,rCV,StainIndex', ...lines].join('\n') + '\n';
  }
  const exports = {
    'Tidy CSV': () => save('populations.csv', csv()),
    'GraphPad Prism': () =>
      save(
        'populations.pzfx',
        c.exportPrismPzfx([
          { groupName: 'Samples', samples: [{ sampleName: data.sampleName, stats: rows }] },
        ]),
      ),
    'Python AnnData / FlowKit': python,
    'R flowCore': () =>
      save(
        'flowCore.R',
        c.exportRFlowCoreScript(data, {
          fcsFileName: s.sample.raw.sampleName.replace(/[^a-zA-Z0-9_. -]/g, '_'),
        }),
      ),
    'FlowJo .wsp': () => save('workspace.wsp', wsp()),
    'Gating-ML 2.0': () => save('gates.xml', c.writeGatingMl(gates, ws.transforms)),
    '.flowcyto.json': () => save('workspace.flowcyto.json', c.serializeWorkspaceJson(ws)),
  };
  return (
    <div className="page">
      <div className="row spread">
        <h1>Stats & Assays</h1>
        <Channel ds={data} value={channel} onChange={set} axis="Marker" />
      </div>
      <div className="row wrap">
        {Object.entries(exports).map(([k, fn]) => (
          <button
            key={k}
            disabled={!value}
            onClick={() => {
              try {
                fn();
              } catch (e) {
                s.notify(String(e));
              }
            }}
          >
            {k}
          </button>
        ))}
      </div>
      {value ? (
        <>
          <Assays {...value} />
          <section className="card blockPanel">
            <h2>
              {s.sample.name} · {num(s.count())} events
            </h2>
            <p>
              Stain index uses the rest of each parent as the negative reference. CSV and Prism use the
              displayed QC filter. Event and workspace exports retain all events.
            </p>
            <div className="tableScroll">
              <table data-testid="stats-table">
                <thead>
                  <tr>
                    {headers.map((name, i) => (
                      <th key={i}>
                        <button className="flat" onClick={() => order({ i, d: sort.i === i ? -sort.d : 1 })}>
                          {name}
                          {i === sort.i ? (sort.d > 0 ? ' ↑' : ' ↓') : ''}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.map((row, i) => (
                    <tr key={i}>
                      {row.map((v, j) => (
                        <td key={j}>{typeof v === 'string' ? v : num(v, j === 1 ? 0 : 2)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : (
        (error ?? 'Computing statistics…')
      )}
    </div>
  );
}
