import { useState } from 'react';
import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';
import type { MigrationSourceType } from '@flowcyto/cyto-core';
import { DesktopActions } from './DesktopActions';
import { popout } from '../store/windowManager';
import { tabs, useStudio, type Tab } from '../store/workspaceStore';
import { mergeGates } from '../store/gates';
import { run } from '../store/compute';
import { Icon, Modal, num } from './UI';

export function Overlays() {
  const s = useStudio(),
    [query, set] = useState(''),
    [position, pick] = useState(0);
  const [source, setSource] = useState<MigrationSourceType>();
  const close = () => {
    s.setDialog(null);
    set('');
    pick(0);
  };
  const actions: [string, () => void][] = [
    ...Object.entries(tabs).map(([k, v]): [string, () => void] => ['Go to ' + v, () => s.setTab(k as Tab)]),
    ['Auto-Gate', s.propose],
    ['Import / Migrate', () => s.setDialog('migration')],
    ['Toggle theme', () => s.setLight(!s.light)],
    ['Apply gates to group', s.batch],
    ['Open Bio/Cyto console', () => s.setConsole(true)],
    ...s.gates.map((g): [string, () => void] => [
      'Gate · ' + g.name,
      () => {
        s.select(g.id);
        s.setTab('canvas');
      },
    ]),
    ...s.study.samples.map((a, i): [string, () => void] => [
      'Sample · ' + a.name,
      () => s.change(s.study, i),
    ]),
    ...BUILTIN_GATING_TEMPLATES.map((t): [string, () => void] => [
      'Template · ' + t.name,
      () => s.useTemplate(t.id),
    ]),
  ];
  const filtered = actions.filter(
    ([v]) =>
      (!popout || (!v.startsWith('Go to ') && v !== 'Open Bio/Cyto console' && v !== 'Import / Migrate')) &&
      v.toLowerCase().includes(query.toLowerCase()),
  );
  const choose = (i: number) => {
    close();
    filtered[i]?.[1]();
  };
  if (s.dialog === 'palette')
    return (
      <Modal id="command-palette" title="Commands" close={close}>
        <input
          autoFocus
          type="search"
          placeholder="Search actions, samples, gates, templates…"
          value={query}
          onChange={(e) => {
            set(e.target.value);
            pick(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              choose(position);
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const p = Math.max(
                0,
                Math.min(filtered.length - 1, position + (e.key === 'ArrowDown' ? 1 : -1)),
              );
              pick(p);
              document.getElementById('cmd' + p)?.scrollIntoView({ block: 'nearest' });
            }
          }}
        />
        <div className="list">
          {filtered.map(([name], i) => (
            <button
              className={'flat ' + (position === i ? 'active' : '')}
              id={'cmd' + i}
              key={i}
              onClick={() => choose(i)}
            >
              {name}
            </button>
          ))}
        </div>
      </Modal>
    );
  if (s.dialog === 'migration')
    return (
      <Modal id="migration-modal" title="Import / Migrate" close={close}>
        <p>
          Drop local events and an optional workspace here. A workspace alone applies gates to the current
          sample. Importing events opens a new session.
        </p>
        {window.__TAURI__ && !popout && <DesktopActions />}
        <label>
          Source{' '}
          <select
            value={source ?? ''}
            onChange={(e) => setSource((e.target.value as MigrationSourceType) || undefined)}
          >
            <option value="">Detect from file</option>
            {['wsp', 'gatingml', 'matrix', 'cytobank', 'omiq', 'fcs-express'].map((k, i) => (
              <option key={k} value={k}>
                {['FlowJo WSP', 'Gating-ML 2.0', 'Compensation matrix', 'Cytobank', 'OMIQ', 'FCS Express'][i]}
              </option>
            ))}
          </select>
        </label>
        <label
          className="drop"
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            s.upload(e.dataTransfer.files, source);
          }}
        >
          <Icon name="import" size={30} />
          <strong>Drop files or click to browse</strong>
          <span>FCS · LMD · ACS · WSP · XML · CSV · TSV · MTX · flowcyto · flowcyto.json</span>
          <input
            className="sr-only"
            data-testid="file-input"
            type="file"
            multiple
            accept=".fcs,.lmd,.acs,.wsp,.xml,.csv,.tsv,.mtx,.json,.flowcyto"
            onChange={(e) => {
              if (e.target.files?.length) s.upload(e.target.files, source);
              e.target.value = '';
            }}
          />
        </label>
      </Modal>
    );
  if (s.dialog === 'ai' && s.proposal) {
    const { proposals, check } = s.proposal;
    return (
      <Modal id="proposal-modal" title="Proposed gates" close={close}>
        <p>Review core heuristic scores and estimated counts. Confidence is not a calibrated probability.</p>
        {check ? (
          <p className={check.passed && check.fmoTotalCount ? 'good' : 'warn'}>
            CCR7 FMO · {check.fmoTotalCount ? (check.passed ? 'PASS' : 'WARN') : 'insufficient events'} ·{' '}
            {check.fmoPositiveCount}/{check.fmoTotalCount} Q2 ({check.fmoLeakagePct}%) · limit{' '}
            {check.maxAllowedPct}%
          </p>
        ) : (
          <p>FMO check unavailable for these proposals.</p>
        )}
        <div className="list">
          {proposals.map((p) => (
            <div className="proposal" key={p.gate.id}>
              <div className="row spread">
                <strong>{p.gate.name}</strong>
                <code>
                  {num(p.estimatedCount)} events · {num(p.confidence * 100)}% confidence
                </code>
              </div>
              <p>{p.rationale}</p>
            </div>
          ))}
        </div>
        <button
          className="primary"
          disabled={!proposals.length}
          data-testid="accept-proposals"
          onClick={() =>
            s.task(async () => {
              const merged = mergeGates(
                s.gates,
                proposals.map((p) => p.gate),
              );
              await run('validate', s.data, merged);
              s.commit(merged);
              s.select(s.gateId, merged);
              close();
              s.setTab('canvas');
            })
          }
        >
          Apply {proposals.length} proposals
        </button>
      </Modal>
    );
  }
  return null;
}
function ResultTable({ rows }: { rows: Record<string, unknown>[] }) {
  const keys = Object.keys(rows[0]).filter((k) => typeof rows[0][k] !== 'object');
  return (
    <div className="tableScroll">
      <table>
        <thead>
          <tr>
            {keys.map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {keys.map((k) => {
                const value = row[k];
                return (
                  <td key={k}>
                    {typeof value === 'number'
                      ? num(value, Number.isInteger(value) ? 0 : 2)
                      : String(value ?? '—')}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function AiConsoleDrawer() {
  const s = useStudio();
  const [cmd, set] = useState(''),
    [answer, show] = useState<{ cmd: string; result: unknown }>();
  const [history, record] = useState<string[]>([]),
    [cursor, seek] = useState(-1),
    [raw, toggle] = useState(false);
  const [pending, wait] = useState(false);
  async function execute(command: string) {
    if (!command.trim() || pending) return;
    record((h) => [command, ...h].slice(0, 100));
    seek(-1);
    wait(true);
    set('');
    try {
      show({ cmd: command, result: await run('repl', s.study, s.index, command, s.exclude) });
    } catch (e) {
      show({ cmd: command, result: { error: String(e) } });
    } finally {
      wait(false);
    }
  }
  return (
    <footer data-testid="repl-drawer">
      <div className="row spread">
        <button
          className="flat"
          data-testid="repl-toggle"
          aria-expanded={s.consoleOpen}
          onClick={() => s.setConsole(!s.consoleOpen)}
        >
          <Icon name="console" />
          Bio/Cyto Console <Icon name={s.consoleOpen ? 'down' : 'right'} size={13} />
        </button>
        <div className="row muted">
          <span>
            {s.study.comp
              ? 'Compensation applied'
              : s.study.model
                ? s.study.model.method.toUpperCase() + ' unmixed'
                : s.data.modality === 'cytof'
                  ? 'Arcsinh · cofactor 5'
                  : 'Raw events'}
          </span>
          <span>·</span>
          <span>{s.data.channels.length} channels</span>
          <span className="bridge" title="ws://127.0.0.1:47831">
            <i className={s.connected ? 'online' : ''} />
            Bridge {s.connected ? 'connected' : 'offline'} <code>:47831</code>
          </span>
        </div>
      </div>
      {s.consoleOpen && (
        <div className="drawer">
          <div className="row">
            {['inspect', 'qc', 'propose-gates', 'compensate', 'unmix', 'stats', 'dimred', 'help'].map((v) => (
              <button key={v} onClick={() => execute(v)}>
                {v}
              </button>
            ))}
            <span className="muted truncate">
              {s.sample.name} · Stats {s.exclude ? 'QC retained' : 'all events'}
            </span>
            <label>
              <input type="checkbox" checked={raw} onChange={(e) => toggle(e.target.checked)} />
              Raw JSON
            </label>
          </div>
          {answer && (
            <div className="answer">
              <strong>{answer.cmd}</strong>
              {raw ? (
                <pre>{JSON.stringify(answer.result, null, 2)}</pre>
              ) : (
                Object.entries(answer.result ?? {}).map(([k, v]) =>
                  v === undefined ? null : Array.isArray(v) &&
                    v.length > 0 &&
                    v[0] &&
                    typeof v[0] === 'object' &&
                    ['channels', 'stats', 'anomalousIntervals'].includes(k) ? (
                    <div className="max-w-full" key={k}>
                      {k} ({v.length})<ResultTable rows={v} />
                    </div>
                  ) : typeof v === 'object' ? (
                    <details key={k}>
                      <summary>
                        {k} {Array.isArray(v) ? '(' + v.length + ')' : ''}
                      </summary>
                      <pre>{JSON.stringify(v, null, 2)}</pre>
                    </details>
                  ) : (
                    <span key={k}>
                      {k} <code>{String(v)}</code>
                    </span>
                  ),
                )
              )}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              execute(cmd);
            }}
            className="row"
          >
            <Icon name="console" />
            <input
              autoFocus
              data-testid="repl-input"
              onKeyDown={(e) => {
                if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                e.preventDefault();
                const next = Math.min(
                  history.length - 1,
                  Math.max(-1, cursor + (e.key === 'ArrowUp' ? 1 : -1)),
                );
                seek(next);
                set(history[next] ?? '');
              }}
              placeholder={'Command + optional JSON arguments, e.g. dimred {"method":"pca"}'}
              value={cmd}
              onChange={(e) => set(e.target.value)}
            />
            <button className="primary" disabled={pending}>
              {pending ? 'Running…' : 'Run'}
            </button>
          </form>
        </div>
      )}
    </footer>
  );
}
