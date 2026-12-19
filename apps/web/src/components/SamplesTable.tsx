import { useEffect, useMemo, useState } from 'react';
import { useStudio } from '../store/workspaceStore';
import { num } from './UI';

// Fork: one row per sample with an editable Group and any FCS keywords as columns (FlowJo-style).
const COLS_KEY = 'flowcyto.sampleKeywordCols.v1';
const PREFERRED = ['$DATE', '$WELLID', 'WELL ID', 'TUBE NAME', '$SRC', '$CYT'];

export function SamplesTable() {
  const s = useStudio();
  const { study } = s;
  const allKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const sm of study.samples) for (const k of Object.keys(sm.raw.keywords ?? {})) keys.add(k);
    // Skip per-parameter keywords ($P1N, P2DISPLAY, ...): they describe channels, not samples.
    return [...keys].filter((k) => !/^\$?P\d+/i.test(k)).sort((a, b) => a.localeCompare(b));
  }, [study.samples]);
  const [cols, setCols] = useState<string[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(COLS_KEY) ?? 'null');
      if (Array.isArray(v)) return v.filter((x) => typeof x === 'string');
    } catch {
      /* ignore */
    }
    return PREFERRED.filter((k) => allKeys.includes(k)).slice(0, 3);
  });
  useEffect(() => {
    try {
      localStorage.setItem(COLS_KEY, JSON.stringify(cols));
    } catch {
      /* storage unavailable */
    }
  }, [cols]);
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const kw = (i: number, k: string) => study.samples[i].raw.keywords?.[k] ?? '';
  const cell = (i: number, key: string) =>
    key === '#name' ? study.samples[i].name : key === '#group' ? (study.samples[i].group ?? '') : kw(i, key);
  const order = study.samples.map((_, i) => i);
  if (sort)
    order.sort((a, b) => sort.dir * cell(a, sort.key).localeCompare(cell(b, sort.key), undefined, { numeric: true }));
  const header = (key: string, label: string, removable: boolean) => (
    <th key={key}>
      <div className="quickTh" style={{ justifyContent: 'flex-start' }}>
        <button
          className="flat"
          onClick={() => setSort({ key, dir: sort?.key === key ? (-sort.dir as 1 | -1) : 1 })}
        >
          {label}
          {sort?.key === key ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}
        </button>
        {removable && (
          <button
            className="flat xBtn"
            aria-label={'Remove column ' + label}
            onClick={() => setCols(cols.filter((c) => c !== key))}
          >
            ×
          </button>
        )}
      </div>
    </th>
  );
  return (
    <details className="card blockPanel" data-testid="samples-table">
      <summary>
        <h2>Samples, groups and keywords</h2>
      </summary>
      <p>
        Give samples a group (for example a condition) to apply gates within that group only. Add any keyword stored in
        the data files as a column, and click a column name to sort.
      </p>
      <div className="row wrap quickTableControls">
        <label className="row" style={{ gap: 4 }}>
          <span className="smallText">Add keyword</span>
          <select
            data-testid="add-keyword"
            value=""
            onChange={(e) => e.target.value && setCols([...cols, e.target.value])}
          >
            <option value="">Choose a keyword…</option>
            {allKeys
              .filter((k) => !cols.includes(k))
              .map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
          </select>
        </label>
      </div>
      <div className="tableScroll">
        <table>
          <thead>
            <tr>
              {header('#name', 'Sample', false)}
              {header('#group', 'Group', false)}
              <th>Type</th>
              <th>Events</th>
              {cols.map((k) => header(k, k, true))}
            </tr>
          </thead>
          <tbody>
            {order.map((i) => {
              const sm = study.samples[i];
              return (
                <tr key={i}>
                  <td>{sm.name}</td>
                  <td>
                    <input
                      className="groupInput"
                      aria-label={'Group for ' + sm.name}
                      placeholder="—"
                      defaultValue={sm.group ?? ''}
                      key={sm.group ?? ''}
                      onBlur={(e) => s.setSampleGroup(i, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      }}
                    />
                  </td>
                  <td>{sm.role === 'sample' ? 'Sample' : sm.role.replace('_', ' ')}</td>
                  <td>{num(sm.data.eventCount)}</td>
                  {cols.map((k) => (
                    <td key={k} style={{ textAlign: 'left' }}>
                      {kw(i, k)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}
