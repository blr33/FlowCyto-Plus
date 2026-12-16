import { useState } from 'react';
import { fixtures, type Fixture } from '../store/model';
import { useStudio } from '../store/workspaceStore';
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
        <div key={g.id}>
          <button
            className={'population ' + (s.gateId === g.id ? 'active' : '')}
            style={{ paddingLeft: 9 + Math.min(8, level) * 8 }}
            title={g.name + ' · ' + num(s.count(g.id)) + ' events'}
            data-testid={'gate-' + g.id}
            onDoubleClick={() => s.openPlot(g.id)}
            onClick={() => {
              s.select(g.id);
              s.setTab('canvas');
            }}
          >
            <Icon name={g.type === 'boolean' ? 'layers' : g.type} size={13} />
            <span
              className="truncate"
              style={g.color ? { borderLeft: '3px solid ' + g.color, paddingLeft: 4 } : undefined}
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
          <span className="badge">{study.fixture === 'local' ? 'Local' : 'Synthetic'}</span>
        </div>
        <select
          data-testid="fixture-switcher"
          aria-label="Modality / Fixture"
          value={study.fixture}
          onChange={(e) => s.load(e.target.value as Fixture)}
        >
          {study.fixture === 'local' && <option value="local">Imported files</option>}
          {Object.entries(fixtures).map(([k, v]) => (
            <option value={k} key={k}>
              {v}
            </option>
          ))}
        </select>
        <button className="w-full" data-testid="import-migrate" onClick={() => s.setDialog('migration')}>
          <Icon name="import" /> Import / Migrate
        </button>
      </div>
      <div className="sidebarScroll">
        <div className="samples">
          <div className="row spread">
            <h3>All Samples</h3>
            <span className="smallText">{study.samples.length} files</span>
          </div>
          {['sample', 'control'].map((kind) => {
            const control = kind === 'control',
              n = control ? study.samples.length - group.length : group.length;
            if (!n) return null;
            return (
              <div key={kind}>
                {control && (
                  <button className="flat groupRow" onClick={() => setControls(!controls)}>
                    <Icon name={controls ? 'down' : 'right'} />
                    <Icon name="folder" />
                    Controls <code>{n}</code>
                  </button>
                )}
                {(!control || controls) &&
                  study.samples.map(
                    (a, i) =>
                      control === (a.role !== 'sample') && (
                        <button
                          key={i}
                          title={a.raw.sampleName}
                          data-testid={'sample-' + i}
                          className={'sample ' + (index === i ? 'active' : '')}
                          onClick={() => s.change(study, i)}
                          onDoubleClick={() => s.openPlot('root', undefined, i)}
                        >
                          <Icon name="file" size={17} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate">{a.name}</div>
                            <div className="smallText">
                              <span>{a.role === 'sample' ? a.data.modality : a.role.replace('_', ' ')}</span>{' '}
                              · {num(a.data.eventCount)}
                            </div>
                          </div>
                          <span className={'qc ' + (a.qc.passed ? 'good' : 'warn')}>
                            {a.qc.passed ? 'PASS' : 'WARN'}
                          </span>
                        </button>
                      ),
                  )}
              </div>
            );
          })}
        </div>
        <div className="populations">
          <div className="row spread">
            <h3>Populations</h3>
            <span className="smallText">% Parent</span>
          </div>
          <button
            onDoubleClick={() => s.openPlot('root')}
            className={'population ' + (s.gateId === 'root' ? 'active' : '')}
            onClick={() => {
              s.select('root');
              s.setTab('canvas');
            }}
          >
            <Icon name="layers" />
            All Events<code>{num(s.count())}</code>
          </button>
          {rows(null)}
        </div>
      </div>
      <div className="sidebarFoot">
        <button
          className="w-full"
          disabled={!gates.length || !group.length}
          data-testid="apply-group"
          onClick={s.batch}
        >
          <Icon name="tree" />
          Apply Gates to Group
        </button>
      </div>
    </aside>
  );
}
