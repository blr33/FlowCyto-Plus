import { useState } from 'react';
import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';
import type { MigrationSourceType } from '@flowcyto/cyto-core';
import { DesktopActions } from './DesktopActions';
import { NotionModal } from './NotionModal';
import { AgentHubModal } from './AgentHubModal';
import { popout } from '../store/windowManager';
import { fixtures, type Fixture } from '../store/model';
import { FONT_PRESETS, tabs, useStudio, type Tab } from '../store/workspaceStore';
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
  const actions: Array<{ section: string; label: string; hint?: string; run: () => void }> = [
    ...Object.entries(tabs).map(([k, v]) => ({
      section: 'Navigate',
      label: 'Go to ' + v,
      run: () => s.setTab(k as Tab),
    })),
    { section: 'Actions', label: 'New Workspace / Open FCS Files', hint: '⌘O', run: () => s.openImport('replace') },
    { section: 'Actions', label: 'Add Samples to Current Workspace', run: () => s.openImport('append') },
    { section: 'Actions', label: 'Save Workspace (.flowcyto.json)', hint: '⌘S', run: s.saveWorkspaceFile },
    { section: 'Actions', label: 'Auto-Gate', run: s.propose },
    { section: 'Actions', label: 'Import / Migrate', run: () => s.openImport('replace') },
    { section: 'Actions', label: 'Swap X and Y axes', hint: 'X', run: s.swapAxes },
    ...(s.gate
      ? [
          {
            section: 'Actions',
            label: s.drilled ? 'Exit subset view' : 'Enter subset · ' + s.gate.name,
            run: () =>
              s.drilled
                ? s.select(s.gate!.id, s.gates, s.view, false)
                : s.drillGate(s.gate!.id, true),
          },
        ]
      : []),
    {
      section: 'Actions',
      label: s.light ? 'Switch to Dark Mode' : 'Switch to Light Mode',
      run: () => s.setLight(!s.light),
    },
    { section: 'Actions', label: 'Toggle Zen Focus Mode', hint: 'Z', run: () => s.setZen(!s.zen) },
    {
      section: 'Actions',
      label: s.sidebarCollapsed ? 'Show Sidebar' : 'Hide Sidebar',
      hint: '⌘\\',
      run: () => s.setSidebarCollapsed(!s.sidebarCollapsed),
    },
    { section: 'Actions', label: 'Apply gates to group', run: s.batch },
    { section: 'Actions', label: 'Export / Publish to Notion', run: () => s.setDialog('notion') },
    { section: 'Actions', label: 'Open AI Agent Hub & Diagnostics', run: () => s.setDialog('agent') },
    { section: 'Actions', label: 'Open Bio/Cyto console', run: () => s.setConsole(true) },
    ...FONT_PRESETS.map((f) => ({
      section: 'Typography',
      label: 'Font · ' + f.label + (s.fontPreset === f.id ? ' ✓' : ''),
      run: () => s.setFontPreset(f.id),
    })),
    ...s.gates.map((g) => ({
      section: 'Populations',
      label: 'Gate · ' + g.name,
      run: () => {
        s.select(g.id);
        s.setTab('canvas');
      },
    })),
    ...s.study.samples.map((a, i) => ({
      section: 'Samples',
      label: 'Sample · ' + a.name,
      run: () => s.change(s.study, i),
    })),
    ...BUILTIN_GATING_TEMPLATES.map((t) => ({
      section: 'Templates',
      label: 'Template · ' + t.name,
      run: () => s.useTemplate(t.id),
    })),
  ];
  const filtered = actions.filter(
    (item) =>
      (!popout ||
        (!item.label.startsWith('Go to ') &&
          item.label !== 'Open Bio/Cyto console' &&
          item.label !== 'Import / Migrate' &&
          item.label !== 'New Workspace / Open FCS Files' &&
          item.label !== 'Add Samples to Current Workspace' &&
          item.label !== 'Save Workspace (.flowcyto.json)' &&
          item.label !== 'Toggle Zen Focus Mode' &&
          !item.label.endsWith('Sidebar'))) &&
      (item.label + ' ' + item.section).toLowerCase().includes(query.toLowerCase()),
  );
  const choose = (i: number) => {
    close();
    filtered[i]?.run();
  };
  if (s.dialog === 'palette')
    return (
      <Modal id="command-palette" title="Commands" close={close}>
        <input
          autoFocus
          type="search"
          placeholder="Search actions, fonts, samples, gates, templates…"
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
          {filtered.map((item, i) => {
            const showSection = i === 0 || filtered[i - 1].section !== item.section;
            return (
              <div key={item.section + ':' + item.label + ':' + i}>
                {showSection && <div className="cmdSection">{item.section}</div>}
                <button
                  className={'flat ' + (position === i ? 'active' : '')}
                  id={'cmd' + i}
                  onClick={() => choose(i)}
                >
                  <span className="truncate">{item.label}</span>
                  {item.hint && <kbd className="ml-auto">{item.hint}</kbd>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="cmdShortcuts muted">
          <span>V Select</span>
          <span>P Poly</span>
          <span>R Rect</span>
          <span>E Ellipse</span>
          <span>Q Quad</span>
          <span>G Range</span>
          <span>Space Peek</span>
          <span>[ ] Flip sample</span>
        </div>
      </Modal>
    );
  if (s.dialog === 'migration') {
    const demoMeta: Record<Fixture, string> = {
      pbmc: '12 tubes · Compensation, FMO & full T/B/NK hierarchy',
      spectral: '16 detectors · OLS / WLS / NNLS spectral unmixing + AF',
      cytof: 'Mass cytometry · Arcsinh cofactor 5 immune panel',
      cycle: 'DNA cell-cycle S-phase fit & CFSE proliferation peaks',
      beads: '6-plex cytokine standard curve & interpolated concentrations',
    };
    return (
      <Modal id="migration-modal" title="New Workspace & Open Data" close={close}>
        <div className="importModeBar" role="tablist" aria-label="Import mode">
          <button
            type="button"
            role="tab"
            aria-selected={s.importMode === 'replace'}
            data-testid="import-mode-replace"
            className={s.importMode === 'replace' ? 'active' : ''}
            onClick={() => s.setImportMode('replace')}
          >
            Start New Workspace
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={s.importMode === 'append'}
            data-testid="import-mode-append"
            className={s.importMode === 'append' ? 'active' : ''}
            onClick={() => s.setImportMode('append')}
          >
            Add Samples to Current
          </button>
        </div>
        <p className="importLead">
          {s.importMode === 'replace'
            ? 'Load your own FCS/LMD/ACS files or open a saved FlowCyto (.flowcyto.json) or FlowJo (.wsp) workspace. Importing only a .wsp or matrix applies it to the current sample.'
            : 'Append additional .fcs or .lmd files to your current study without losing existing samples or gates.'}
        </p>
        <label
          className="drop"
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            s.upload(e.dataTransfer.files, source, s.importMode);
          }}
        >
          <Icon name="import" size={28} />
          <strong>
            {s.importMode === 'replace'
              ? 'Drop files here or click to choose from computer'
              : 'Drop additional FCS/LMD files or click to browse'}
          </strong>
          <span>
            Raw data: .fcs (2.0–3.2), .lmd, .acs · Workspaces: .flowcyto.json, .wsp, .xml, .csv, .mtx
          </span>
          <input
            className="sr-only"
            data-testid="file-input"
            type="file"
            multiple
            accept=".fcs,.lmd,.acs,.wsp,.xml,.csv,.tsv,.mtx,.json,.flowcyto"
            onChange={(e) => {
              if (e.target.files?.length) s.upload(e.target.files, source, s.importMode);
              e.target.value = '';
            }}
          />
        </label>
        <details className="advancedImport">
          <summary>Migration source format override (optional)</summary>
          <label style={{ marginTop: 8 }}>
            Source{' '}
            <select
              value={source ?? ''}
              onChange={(e) => setSource((e.target.value as MigrationSourceType) || undefined)}
            >
              <option value="">Detect automatically from file</option>
              {['wsp', 'gatingml', 'matrix', 'cytobank', 'omiq', 'fcs-express'].map((k, i) => (
                <option key={k} value={k}>
                  {['FlowJo WSP', 'Gating-ML 2.0', 'Compensation matrix', 'Cytobank', 'OMIQ', 'FCS Express'][i]}
                </option>
              ))}
            </select>
          </label>
        </details>
        {window.__TAURI__ && !popout && <DesktopActions />}
        <div className="demoSection">
          <div className="row spread">
            <h3>Built-in Demo Datasets</h3>
            <span className="smallText">Click any study to explore</span>
          </div>
          <div className="demoGrid">
            {(Object.entries(fixtures) as [Fixture, string][]).map(([key, title]) => (
              <button
                key={key}
                type="button"
                className={'demoCard ' + (s.study.fixture === key ? 'active' : '')}
                data-testid={'demo-card-' + key}
                onClick={() => {
                  close();
                  void s.load(key);
                }}
              >
                <span className="demoCardTitle">{title}</span>
                <span className="smallText">{demoMeta[key]}</span>
              </button>
            ))}
          </div>
        </div>
      </Modal>
    );
  }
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
  if (s.dialog === 'notion') return <NotionModal close={close} />;
  if (s.dialog === 'agent') return <AgentHubModal close={close} />;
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
          <Icon name="console" size={14} />
          Bio/Cyto Console <Icon name={s.consoleOpen ? 'down' : 'right'} size={12} />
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
          <button
            type="button"
            className="bridge flat"
            data-testid="agent-hub-btn"
            title="Open AI Agent Hub & Diagnostics · ws://127.0.0.1:47831"
            onClick={() => s.setDialog('agent')}
          >
            <i className={s.connected ? 'online' : ''} />
            Bridge {s.connected ? 'connected' : 'offline'}
          </button>
        </div>
      </div>
      {s.consoleOpen && (
        <div className="drawer">
          <div className="row wrap">
            {['inspect', 'qc', 'analyze_study', 'diagnose_panel', 'compare_samples', 'notion_export', 'propose-gates', 'stats', 'dimred', 'help'].map((v) => (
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
