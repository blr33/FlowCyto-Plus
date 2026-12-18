import { useEffect, useMemo, useState } from 'react';
import type * as c from '@flowcyto/cyto-core';
import { DesktopActions } from './DesktopActions';
import { popout } from '../store/windowManager';
import { useStudio } from '../store/workspaceStore';
import { run } from '../store/compute';
import { Icon, Modal, num } from './UI';

export function AgentHubModal({ close }: { close: () => void }) {
  const s = useStudio();
  const [diag, setDiag] = useState<c.PanelDiagnosticsResult | null>(null);
  const [cmp, setCmp] = useState<c.CohortComparisonResult | null>(null);
  const [busy, setBusy] = useState(false);

  const bioIndices = useMemo(
    () =>
      s.study.samples
        .map((sample, i) => ({ sample, i }))
        .filter((x) => x.sample.role === 'sample')
        .map((x) => x.i),
    [s.study.samples],
  );
  const [armMap, setArmMap] = useState<Record<number, 'baseline' | 'treatment'>>(() => {
    const mid = Math.ceil(bioIndices.length / 2);
    return Object.fromEntries(bioIndices.map((idx, pos) => [idx, pos < mid ? 'baseline' : 'treatment']));
  });
  useEffect(() => {
    const mid = Math.ceil(bioIndices.length / 2);
    setArmMap((prev) => {
      const next: Record<number, 'baseline' | 'treatment'> = {};
      bioIndices.forEach((idx, pos) => {
        next[idx] = prev[idx] ?? (pos < mid ? 'baseline' : 'treatment');
      });
      return next;
    });
  }, [bioIndices]);

  const baselineIndices = bioIndices.filter((i) => armMap[i] === 'baseline');
  const treatmentIndices = bioIndices.filter((i) => armMap[i] === 'treatment');

  async function runDiagnostics() {
    setBusy(true);
    try {
      setDiag(await run('diagnose', s.study, s.index));
    } catch (e) {
      s.notify(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function runCompare() {
    if (bioIndices.length < 2) {
      s.notify('Need at least 2 biological samples to compare', 'warn');
      return;
    }
    if (!baselineIndices.length || !treatmentIndices.length) {
      s.notify('Assign at least 1 sample to Baseline and 1 sample to Treatment', 'warn');
      return;
    }
    setBusy(true);
    try {
      setCmp(await run('compare', s.study, s.index, baselineIndices, treatmentIndices, s.exclude));
    } catch (e) {
      s.notify(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function copyContextSnapshot() {
    const payload = {
      workspace: s.study.workspace.name,
      activeSample: s.sample.name,
      modality: s.data.modality,
      events: s.exclude ? s.qc.goodEvents : s.data.eventCount,
      qcFiltered: s.exclude,
      activeGate: s.gate ? { id: s.gate.id, name: s.gate.name, type: s.gate.type, count: s.count(s.gate.id) } : null,
      gateCount: s.gates.length,
      channels: s.data.channels.map((ch) => ({ name: ch.name, stain: ch.stain })),
      wsBridge: 'ws://127.0.0.1:47831',
      mcpEndpoint: 'http://127.0.0.1:47832/mcp',
    };
    try {
      await navigator.clipboard?.writeText(JSON.stringify(payload, null, 2));
      s.notify('Copied AI agent context JSON');
    } catch {
      s.notify('Clipboard unavailable in this browser context', 'warn');
    }
  }

  return (
    <Modal id="agent-hub-modal" title="AI Agent Hub & Diagnostics" close={close}>
      <div className="row spread wrap">
        <span className="bridge" style={{ marginLeft: 0 }}>
          <i className={s.connected ? 'online' : ''} />
          WS Bridge {s.connected ? 'connected' : 'offline'} · ws://127.0.0.1:47831
        </span>
        <span className="badge">25 MCP tools · Vision PNG · 9 agents</span>
      </div>
      <div className="agentCards">
        <div className="agentCard">
          <strong>Quick CLI / MCP Setup</strong>
          <code>flowcyto install-agent --target all</code>
          <code>flowcyto analyze *.fcs --workspace study.flowcyto.json --sync</code>
          <code>flowcyto-mcp --http --port 47832</code>
        </div>
        {bioIndices.length >= 2 && (
          <div className="agentCard">
            <strong>Cohort Comparison Arms ({s.exclude ? 'QC-filtered' : 'All events'})</strong>
            <div className="row wrap" style={{ gap: 6 }}>
              {bioIndices.map((idx) => {
                const arm = armMap[idx] ?? 'baseline';
                return (
                  <button
                    key={idx}
                    type="button"
                    className={'armChip ' + arm}
                    title="Click to toggle between Baseline and Treatment arm"
                    onClick={() =>
                      setArmMap((prev) => ({
                        ...prev,
                        [idx]: prev[idx] === 'baseline' ? 'treatment' : 'baseline',
                      }))
                    }
                  >
                    <span>{s.study.samples[idx].name}</span>
                    <code>{arm === 'baseline' ? 'Base' : 'Treat'}</code>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        <div className="row wrap">
          <button
            type="button"
            className="primary"
            data-testid="run-panel-diagnostics"
            disabled={busy}
            onClick={() => void runDiagnostics()}
          >
            <Icon name="ai" size={14} />
            Run Panel Diagnostics
          </button>
          <button
            type="button"
            data-testid="run-cohort-compare"
            disabled={busy || bioIndices.length < 2 || !baselineIndices.length || !treatmentIndices.length}
            onClick={() => void runCompare()}
          >
            <Icon name="stats" size={14} />
            Compare Cohort Samples
          </button>
          <button type="button" data-testid="copy-agent-context" onClick={() => void copyContextSnapshot()}>
            <Icon name="console" size={14} />
            Copy AI Context Snapshot
          </button>
        </div>
      </div>

      {diag && (
        <section className="diagBox" data-testid="panel-diagnostics-result">
          <div className="row spread">
            <strong>
              Panel Health · {diag.sampleName} ({diag.modality})
            </strong>
            <span className={'diagBadge ' + diag.status}>
              {diag.status.toUpperCase()} · {diag.score}/100
            </span>
          </div>
          {diag.issues.length === 0 ? (
            <p className="good">All margin, spillover, transform, and control audits passed cleanly.</p>
          ) : (
            <div className="list">
              {diag.issues.map((iss, i) => (
                <div className="proposal" key={i}>
                  <div className="row spread">
                    <strong>{iss.channel ?? iss.category}</strong>
                    <code>{iss.severity.toUpperCase()}</code>
                  </div>
                  <p>
                    {iss.message} — {iss.recommendation}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {cmp && (
        <section className="diagBox" data-testid="cohort-compare-result">
          <strong>Cohort Population Shifts</strong>
          <p className="smallText">
            Baseline ({cmp.baselineIds.map((id) => s.study.samples[Number(id)]?.name ?? id).join(', ')}) vs
            Treatment ({cmp.treatmentIds.map((id) => s.study.samples[Number(id)]?.name ?? id).join(', ')})
          </p>
          {cmp.topShifts.length === 0 ? (
            <p className="smallText">
              No gated populations to compare yet. Draw gates or run Auto-Gate first.
            </p>
          ) : (
            <div className="tableScroll">
              <table>
                <thead>
                  <tr>
                    <th>Population</th>
                    <th>Baseline % parent</th>
                    <th>Treatment % parent</th>
                    <th>Δ (pp)</th>
                    <th>log2 FC</th>
                    <th>p-value</th>
                  </tr>
                </thead>
                <tbody>
                  {cmp.topShifts.slice(0, 8).map((sh) => (
                    <tr key={sh.gateId}>
                      <td>{sh.gateName}</td>
                      <td>{num(sh.baselineMeanPct, 2)}%</td>
                      <td>{num(sh.treatmentMeanPct, 2)}%</td>
                      <td>
                        {sh.deltaPctParent >= 0 ? '+' : ''}
                        {num(sh.deltaPctParent, 2)} pp
                      </td>
                      <td>{sh.log2FoldChange === null ? '—' : num(sh.log2FoldChange, 2)}</td>
                      <td>{sh.pValue === null ? '—' : sh.pValue < 0.001 ? '<0.001' : num(sh.pValue, 3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {window.__TAURI__ && !popout && <DesktopActions />}
    </Modal>
  );
}
