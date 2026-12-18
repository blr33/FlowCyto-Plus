import { useState, type CSSProperties } from 'react';
import { fixtures, type Fixture } from '../store/model';
import { useStudio, viewFor } from '../store/workspaceStore';
import { Icon, num, pct } from './UI';
export function WorkspaceTree() {
  const s = useStudio(),
    { study, index, gates } = s;
  const [controls, setControls] = useState(false);
  const group = study.samples.filter((x) => x.role === 'sample');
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
            style={{ paddingLeft: 9 + Math.min(8, level) * 10 }}
            title={g.name + ' · ' + num(s.count(g.id)) + ' events · Double-click to open'}
            data-testid={'gate-' + g.id}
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
          <span className={'badge ' + (study.fixture === 'local' ? 'badgeLocal' : '')}>
            {study.fixture === 'local' ? 'My Project' : 'Demo'}
          </span>
        </div>
        <select
          className="fixtureSelect"
          data-testid="fixture-switcher"
          aria-label="Workspace or Demo Dataset"
          value={study.fixture}
          onChange={(e) => s.load(e.target.value as Fixture)}
        >
          {study.fixture === 'local' && (
            <optgroup label="Current Project">
              <option value="local">Local Project ({study.samples.length} files)</option>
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
            title="Start a new workspace or open local FCS, LMD, ACS, WSP, or .flowcyto files (⌘O)"
            onClick={() => s.openImport('replace')}
          >
            <Icon name="import" size={13} /> Open / New
          </button>
          <button
            type="button"
            className="wsActionBtn"
            data-testid="sidebar-save"
            title="Save current workspace as .flowcyto.json (⌘S)"
            onClick={() => s.saveWorkspaceFile()}
          >
            <Icon name="save" size={13} /> Save
          </button>
        </div>
      </div>
      <div className="sidebarScroll">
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
              title="Add .fcs / .lmd samples to this workspace"
              onClick={() => s.openImport('append')}
            >
              <Icon name="plus" size={12} /> Add
            </button>
          </div>
          {['sample', 'control'].map((kind) => {
            const control = kind === 'control',
              n = control ? study.samples.length - group.length : group.length;
            if (!n) return null;
            return (
              <div key={kind}>
                {control && (
                  <button className="flat groupRow" onClick={() => setControls(!controls)}>
                    <Icon name={controls ? 'down' : 'right'} size={13} />
                    <Icon name="folder" size={13} />
                    Controls <code>{n}</code>
                  </button>
                )}
                {(!control || controls) &&
                  study.samples.map(
                    (a, i) =>
                      control === (a.role !== 'sample') && (
                        <div className="sampleRowWrap" key={i}>
                          <button
                            title={a.raw.sampleName + ' · QC ' + (a.qc.passed ? 'PASS' : 'WARN')}
                            data-testid={'sample-' + i}
                            className={'sample ' + (index === i ? 'active' : '')}
                            onClick={() => s.change(study, i)}
                            onDoubleClick={() => s.openPlot('root', undefined, i)}
                          >
                            <span
                              className={'qcDot ' + (a.qc.passed ? 'good' : 'warn')}
                              aria-label={a.qc.passed ? 'QC PASS' : 'QC WARN'}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate">{a.name}</div>
                              <div className="smallText">
                                <span>{a.role === 'sample' ? a.data.modality : a.role.replace('_', ' ')}</span>{' '}
                                · {num(a.data.eventCount)}
                              </div>
                            </div>
                          </button>
                          {study.fixture === 'local' && study.samples.length > 1 && (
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
                      ),
                  )}
              </div>
            );
          })}
          <button
            type="button"
            className="dropHintBtn"
            onClick={() => s.openImport(study.fixture === 'local' ? 'append' : 'replace')}
          >
            <Icon name="import" size={12} />
            <span>Drop .fcs, .lmd, .wsp, or .flowcyto anywhere</span>
          </button>
        </div>
        <div className="populations">
          <div className="row spread">
            <h3>Populations</h3>
            <span className="smallText">% Parent</span>
          </div>
          <button
            onDoubleClick={() => s.openPlot('root')}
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
        </div>
      </div>
      <div className="sidebarFoot">
        <button
          className="flat w-full applyGroupBtn"
          disabled={!gates.length || !group.length}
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
