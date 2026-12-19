import { useState, type CSSProperties } from 'react';
import { fixtures, type Fixture, type Sample } from '../store/model';
import { MOD_KEY, projectFileStem, useStudio, viewFor } from '../store/workspaceStore';
import { Icon, num, pct } from './UI';

const ROLE_CYCLE: Sample['role'][] = ['sample', 'fmo', 'unstained', 'single_stain'];
const ROLE_LABEL: Record<NonNullable<Sample['role']>, string> = {
  sample: 'Sample',
  control: 'Control',
  fmo: 'FMO',
  unstained: 'Unstained',
  single_stain: 'Single stain',
};
/** Drag-and-drop types used to drop samples and populations into the Stats table editor. */
export const DRAG_GATE = 'application/x-flowcyto-gate';
export const DRAG_SAMPLE = 'application/x-flowcyto-sample';
/** Position of a dragged sample in the Samples list, used to reorder samples. */
export const DRAG_SAMPLE_INDEX = 'application/x-flowcyto-sample-index';

export function WorkspaceTree() {
  const s = useStudio(),
    { study, index, gates } = s;
  const [controls, setControls] = useState(true);
  const [sampleDrop, setSampleDrop] = useState<{ i: number; after: boolean; copy?: boolean } | null>(null);
  const group = study.samples.filter((x) => x.role === 'sample');
  const isLocal = study.fixture === 'local';
  // Control samples (FMO, unstained, single stain) and sample-type editing appear only on the
  // Compensation tab, so a stray click elsewhere can't move a sample out of sight.
  const compTab = s.tab === 'compensation';
  const showControls = compTab && (controls || group.length === 0);
  const rows = (id: string | null, level = 0): React.ReactNode =>
    gates
      .filter((g) => g.parentId === id)
      .map((g) => (
        <div
          key={g.id}
          style={{ '--depth': Math.max(0, level - 1) } as CSSProperties}
        >
          <button
            className={'population ' + (s.gateId === g.id ? 'active' : '')}
            aria-current={s.gateId === g.id ? 'true' : undefined}
            style={{ paddingLeft: 8 + Math.min(5, level) * 8 }}
            title={g.name + ' · ' + num(s.count(g.id)) + ' events · Double-click to open'}
            data-testid={'gate-' + g.id}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_GATE, g.id);
              e.dataTransfer.effectAllowed = 'copy';
            }}
            onMouseEnter={() => s.setHoveredGateId(g.id)}
            onMouseLeave={() => s.setHoveredGateId(null)}
            onDoubleClick={() => s.openPlot(g.id, viewFor(s.data, g), s.index)}
            onClick={() => {
              s.select(g.id);
              s.setTab('canvas');
            }}
          >
            <Icon name={g.type === 'boolean' ? 'layers' : g.type} size={13} />
            <span
              className="truncate"
              style={g.color ? { borderLeft: '2.5px solid ' + g.color, paddingLeft: 5 } : undefined}
            >
              {g.name}
            </span>
            <code>{pct(s.count(g.id), s.count(id))}</code>
          </button>
          {rows(g.id, level + 1)}
        </div>
      ));
  return (
    <aside>
      <div className="workspace-head">
        <div className="row spread">
          <h3>Workspace{s.dirty ? ' •' : ''}</h3>
          <span className={'badge ' + (isLocal ? 'badgeLocal' : '')}>
            {isLocal ? 'My Project' : 'Demo'}
          </span>
        </div>
        {isLocal && (
          <input
            className="projectNameInput sidebarProjectName"
            data-testid="sidebar-project-name"
            aria-label="Project name"
            title="Project name (saved with the workspace)"
            placeholder="Untitled project"
            value={projectFileStem(study.workspace.name) ? study.workspace.name : ''}
            onChange={(e) => s.renameProject(e.target.value)}
          />
        )}
        <select
          className="fixtureSelect"
          data-testid="fixture-switcher"
          aria-label="Workspace or Demo Dataset"
          value={study.fixture}
          onChange={(e) => s.load(e.target.value as Fixture)}
        >
          {isLocal && (
            <optgroup label="Current Project">
              <option value="local">
                {projectFileStem(study.workspace.name) ? study.workspace.name : 'Local Project'} ({study.samples.length} files)
              </option>
            </optgroup>
          )}
          <optgroup label="Built-in Demo Datasets">
            {Object.entries(fixtures).map(([k, v]) => (
              <option value={k} key={k}>
                {v}
              </option>
            ))}
          </optgroup>
        </select>
        <div className="wsActionRow">
          <button
            type="button"
            className="wsActionBtn primaryTint"
            data-testid="import-migrate"
            title={`Start a new workspace or open local FCS, LMD, ACS, WSP, or .flowcyto files (${MOD_KEY}O)`}
            onClick={() => s.openImport('replace')}
          >
            <Icon name="import" size={13} /> Open / New
          </button>
          <button
            type="button"
            className="wsActionBtn"
            data-testid="sidebar-save"
            title={
              s.savedLocation
                ? `Save to ${s.savedLocation.path ?? s.savedLocation.name} (${MOD_KEY}S)`
                : `Save current workspace — choose folder & filename (${MOD_KEY}S)`
            }
            onClick={() => void s.saveWorkspaceFile(false)}
          >
            <Icon name="save" size={13} /> Save
          </button>
          <button
            type="button"
            className="wsActionBtn wsSaveAsBtn"
            data-testid="sidebar-save-as"
            title={`Save As… — choose folder & filename (⇧${MOD_KEY}S)`}
            onClick={() => void s.saveWorkspaceFile(true)}
          >
            As…
          </button>
        </div>
        {s.savedLocation && (
          <div
            className="wsSavedHint"
            data-testid="sidebar-saved-location"
            title={s.savedLocation.path ?? s.savedLocation.name}
          >
            <Icon name="file" size={11} />
            <span>{s.savedLocation.name}</span>
          </div>
        )}
      </div>
      <div className="sidebarPanes">
        <div className="populations" data-testid="populations-panel">
          <div className="row spread">
            <h3>Populations</h3>
            <span className="smallText">% Parent</span>
          </div>
          <button
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_GATE, 'root');
              e.dataTransfer.effectAllowed = 'copy';
            }}
            onDoubleClick={() => s.openPlot('root')}
            aria-current={s.gateId === 'root' ? 'true' : undefined}
            className={'population ' + (s.gateId === 'root' ? 'active' : '')}
            onMouseEnter={() => s.setHoveredGateId(null)}
            onClick={() => {
              s.select('root');
              s.setTab('canvas');
            }}
          >
            <Icon name="layers" size={13} />
            All Events<code>{num(s.count())}</code>
          </button>
          {rows(null)}
          {!gates.length && (
            <p className="smallText emptyPopHint">
              Draw a gate on the plot or click Auto-Gate to start gating.
            </p>
          )}
        </div>
        <div className="samples">
          <div className="row spread">
            <div className="row" style={{ gap: 6 }}>
              <h3>Samples</h3>
              <span className="smallText">{study.samples.length}</span>
            </div>
            <button
              type="button"
              className="flat addSampleBtn"
              data-testid="add-samples-btn"
              title={
                isLocal
                  ? 'Add .fcs / .lmd samples to this workspace'
                  : 'Switch to your own files first — starts a fresh local project'
              }
              onClick={() => s.openImport(isLocal ? 'append' : 'replace')}
            >
              <Icon name="plus" size={12} /> Add
            </button>
          </div>
          {['sample', 'control'].map((kind) => {
            const control = kind === 'control',
              n = control ? study.samples.length - group.length : group.length;
            if (!n) return null;
            if (control && !compTab)
              return (
                <button
                  key={kind}
                  type="button"
                  className="flat groupRow controlsHint"
                  data-testid="controls-hint"
                  title="Control samples are listed on the Compensation tab"
                  onClick={() => s.setTab('compensation')}
                >
                  <Icon name="folder" size={13} />
                  {n} control{n === 1 ? '' : 's'} · on Compensation tab
                </button>
              );
            return (
              <div key={kind}>
                {control && (
                  <button
                    className="flat groupRow"
                    aria-expanded={showControls}
                    onClick={() => setControls(!showControls)}
                  >
                    <Icon name={showControls ? 'down' : 'right'} size={13} />
                    <Icon name="folder" size={13} />
                    Controls <code>{n}</code>
                  </button>
                )}
                {(!control || showControls) &&
                  study.samples.map(
                    (a, i) =>
                      control === (a.role !== 'sample') && (
                        <div
                          className={
                            'sampleRowWrap' +
                            (sampleDrop?.i === i
                              ? sampleDrop.copy
                                ? ' dropCopy'
                                : sampleDrop.after
                                  ? ' dropAfter'
                                  : ' dropBefore'
                              : '')
                          }
                          key={i}
                          onDragOver={(e) => {
                            if (e.dataTransfer.types.includes(DRAG_GATE) && i !== index) {
                              e.preventDefault();
                              e.dataTransfer.dropEffect = 'copy';
                              if (sampleDrop?.i !== i || !sampleDrop.copy) setSampleDrop({ i, after: false, copy: true });
                              return;
                            }
                            if (!e.dataTransfer.types.includes(DRAG_SAMPLE_INDEX)) return;
                            e.preventDefault();
                            e.dataTransfer.dropEffect = 'move';
                            const r = e.currentTarget.getBoundingClientRect();
                            const after = e.clientY > r.top + r.height / 2;
                            if (sampleDrop?.i !== i || sampleDrop.after !== after) setSampleDrop({ i, after });
                          }}
                          onDragLeave={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node)) setSampleDrop(null);
                          }}
                          onDrop={(e) => {
                            const gateDropped = e.dataTransfer.getData(DRAG_GATE);
                            if (gateDropped) {
                              e.preventDefault();
                              setSampleDrop(null);
                              s.copyGateTo(gateDropped, i);
                              return;
                            }
                            const raw = e.dataTransfer.getData(DRAG_SAMPLE_INDEX);
                            setSampleDrop(null);
                            if (raw === '') return;
                            e.preventDefault();
                            const from = Number(raw);
                            const r = e.currentTarget.getBoundingClientRect();
                            const after = e.clientY > r.top + r.height / 2;
                            let to = i + (after ? 1 : 0);
                            if (from < to) to -= 1;
                            s.moveSample(from, to);
                          }}
                        >
                          <button
                            title={a.raw.sampleName + ' · QC ' + (a.qc.passed ? 'PASS' : 'WARN') + ' · drag to reorder · drop a population here to copy its gates'}
                            data-testid={'sample-' + i}
                            draggable
                            onDragStart={(e) => {
                              e.dataTransfer.setData(DRAG_SAMPLE, a.name);
                              e.dataTransfer.setData(DRAG_SAMPLE_INDEX, String(i));
                              e.dataTransfer.effectAllowed = 'copyMove';
                            }}
                            aria-current={index === i ? 'true' : undefined}
                            className={'sample ' + (index === i ? 'active' : '')}
                            onClick={() => s.change(study, i)}
                            onDoubleClick={() => s.openPlot('root', undefined, i)}
                          >
                            <span
                              role="img"
                              className={'qcDot ' + (a.qc.passed ? 'good' : 'warn')}
                              aria-label={a.qc.passed ? 'QC PASS' : 'QC WARN'}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate">{a.name}</div>
                              <div className="smallText">
                                <span>{a.role === 'sample' ? a.data.modality : a.role.replace('_', ' ')}</span>{' '}
                                · {num(a.data.eventCount)}
                                {a.group && <span className="sampleGroupTag"> · {a.group}</span>}
                              </div>
                            </div>
                          </button>
                          {isLocal && (
                            <div className="sampleRowActions">
                              {compTab && (
                                <select
                                  className="sampleRoleSelect"
                                  aria-label={'Sample type for ' + a.name}
                                  title="Sample type. Controls are used for compensation."
                                  value={a.role}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => s.setSampleRole(i, e.target.value as Sample['role'])}
                                >
                                  {[...ROLE_CYCLE, ...(a.role === 'control' ? (['control'] as const) : [])].map((r) => (
                                    <option key={r} value={r}>
                                      {ROLE_LABEL[r ?? 'sample']}
                                    </option>
                                  ))}
                                </select>
                              )}
                              {study.samples.length > 1 && (
                                <button
                                  type="button"
                                  className="flat sampleRemoveBtn"
                                  aria-label={'Remove ' + a.name}
                                  title={'Remove ' + a.name}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    s.removeSample(i);
                                  }}
                                >
                                  <Icon name="close" size={11} />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      ),
                  )}
              </div>
            );
          })}
          <button
            type="button"
            className="dropHintBtn"
            onClick={() => s.openImport(isLocal ? 'append' : 'replace')}
          >
            <Icon name="import" size={12} />
            <span>Drop .fcs, .lmd, .wsp, or .flowcyto anywhere</span>
          </button>
        </div>
      </div>
      <div className="sidebarFoot">
        <button
          className="flat w-full applyGroupBtn"
          disabled={!gates.length || group.length < 2}
          title={
            group.length < 2
              ? 'Need at least 2 biological samples to apply gates across a group'
              : s.sample.group
                ? 'Copy active sample gates to the other samples in group ' + s.sample.group + ' (replaces their gates)'
                : 'Copy active sample gates to all other biological samples (replaces existing gates on those samples)'
          }
          data-testid="apply-group"
          onClick={s.batch}
        >
          <Icon name="tree" size={14} />
          Apply Gates to Group
        </button>
      </div>
    </aside>
  );
}
