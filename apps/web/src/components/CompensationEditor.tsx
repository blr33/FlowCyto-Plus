import { useState } from 'react';
import { buildCompensationMatrix } from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';
import type { jobs } from '../workers/engine';
import { num } from './UI';

export function CompensationEditor() {
  const s = useStudio(),
    { study } = s,
    { model } = study;
  const [spread, toggle] = useState(false);
  const comp = study.comp ?? (s.data.spillover ? buildCompensationMatrix(s.data.spillover) : undefined);
  const ssm = useResult(
    async () => (spread && comp ? (comp.ssm ?? (await run('ssm', study, comp))) : undefined),
    [study, spread],
  );
  const update = (action: Parameters<typeof jobs.correct>[1]) =>
    s.task(async () => {
      const next = await run('correct', study, action);
      s.change(next, s.index);
      s.notify('Recomputed from raw events');
    });
  const rows = model?.detectors ?? comp?.channels,
    cols = model?.endmembers ?? comp?.channels;
  const values = model?.signatures ?? (spread ? ssm.value : comp?.spillover);
  const edit = (i: number, j: number, value: string) => {
    if (!value.trim() || !Number.isFinite(Number(value)) || !values) return;
    const matrix = values.map((r) => [...r]);
    matrix[i][j] = Number(value);
    if (model) update({ ...model, signatures: matrix });
    else if (comp) update({ ...comp, spillover: matrix });
  };
  return (
    <div className="page">
      <div className="row spread">
        <h1>{model ? 'Spectral unmixing' : 'Compensation'}</h1>
        {rows && (
          <button className="primary" data-testid="auto-compensate" onClick={() => update('auto')}>
            Auto-Compute from Controls
          </button>
        )}
      </div>
      {!rows || !cols ? (
        <p>
          No matrix is attached to this sample. Open the PBMC or Aurora fixture, or import a compatible
          compensation matrix.
        </p>
      ) : (
        <>
          <div className="row wrap">
            {model ? (
              <>
                {(['ols', 'nnls'] as const).map((solver) => (
                  <button
                    key={solver}
                    data-testid={'solver-' + solver}
                    className={solver === model.method ? 'active' : ''}
                    onClick={() => update({ ...model, method: solver })}
                  >
                    {solver.toUpperCase()}
                  </button>
                ))}
                <label>
                  <input
                    data-testid="af-toggle"
                    type="checkbox"
                    checked={model.includeAutofluorescence}
                    onChange={(e) => update({ af: e.target.checked, solver: model.method })}
                  />
                  Autofluorescence Extraction
                </label>
                <code>Mean RMS residual {num(study.residual!, 2)}</code>
              </>
            ) : (
              <>
                <button className={!spread ? 'active' : ''} onClick={() => toggle(false)}>
                  Spillover
                </button>
                <button data-testid="ssm" className={spread ? 'active' : ''} onClick={() => toggle(true)}>
                  Spillover Spreading Matrix (SSM)
                </button>
                {!study.comp && comp && <button onClick={() => update(comp)}>Apply embedded matrix</button>}
              </>
            )}
            <code>Condition number {num((model ?? comp)!.conditionNumber, 2)}</code>
          </div>
          <div className={'matrixLayout ' + (model ? 'spectral' : '')}>
            <section className="card blockPanel">
              <h2>{model ? 'Reference signatures' : spread ? 'Spread' : 'Spillover coefficients'}</h2>
              <p>
                {model ? 'Detector × endmember' : 'Source × detector'} ·{' '}
                {spread ? 'read only' : 'edit a cell and press Enter to recompute'}
              </p>
              <div className="tableScroll">
                {ssm.error ?? (
                  <table className="matrix">
                    <thead>
                      <tr>
                        <th />
                        {cols.map((k) => (
                          <th key={k}>{k === 'Autofluorescence' ? 'AF' : k}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {values?.map((row, i) => (
                        <tr key={i}>
                          <th>{rows[i]}</th>
                          {row.map((val, j) => (
                            <td
                              key={j}
                              style={{
                                background:
                                  'color-mix(in srgb, var(--ink) ' +
                                  Math.min(28, 2 + Math.sqrt(Math.abs(val)) * 26) +
                                  '%, transparent)',
                              }}
                            >
                              {spread ? (
                                num(val, 3)
                              ) : (
                                <input
                                  aria-label={rows[i] + ' to ' + cols[j]}
                                  key={val}
                                  defaultValue={+val.toFixed(5)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') e.currentTarget.blur();
                                  }}
                                  onBlur={(e) => {
                                    const a = e.target.value;
                                    e.target.value = String(+val.toFixed(5));
                                    if (a !== e.target.value) edit(i, j, a);
                                  }}
                                />
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
            {model && (
              <section className="card blockPanel">
                <h2>Emission signatures</h2>
                <svg viewBox="0 0 420 300" width="100%">
                  {cols.map((k, j) => (
                    <polyline
                      key={k}
                      fill="none"
                      stroke={colors[j]}
                      strokeWidth="2.5"
                      points={model.signatures
                        .map((r, i) => [18 + 25 * i, 257 - 231 * r[j]].join(','))
                        .join(' ')}
                    />
                  ))}
                  {rows.map((k, i) => (
                    <text
                      key={k}
                      x={18 + i * 25}
                      y="279"
                      fontSize="9"
                      textAnchor="middle"
                      fill="currentColor"
                    >
                      {k.split('-')[0]}
                    </text>
                  ))}
                </svg>
                <div className="row wrap">
                  {cols.map((k, j) => (
                    <b key={k} style={{ color: colors[j] }}>
                      {k}
                    </b>
                  ))}
                </div>
              </section>
            )}
          </div>
        </>
      )}
    </div>
  );
}
const colors = ['#8b68ad', '#37836d', '#b57025', '#c5516a', '#5475ad'];
