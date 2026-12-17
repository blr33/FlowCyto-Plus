import { useEffect, useState } from 'react';
import { resolveChannelIndex } from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import type { Layout, Study, View } from '../store/model';
import { run } from '../store/compute';
import { Channel, Icon, save } from './UI';

function defaults(study: Study, index: number, view: View, gateId: string): Layout {
  const sample = study.samples[index];
  const marker = sample.data.channels.find((c) => c.stain === 'CD25')?.name ?? view.x;
  const other = study.samples.findIndex(
    (s) =>
      s !== sample &&
      s.role === 'sample' &&
      [view.x, view.y, marker].every((n) => resolveChannelIndex(s.data, n) >= 0),
  );
  return {
    marker,
    view,
    dark: false,
    overlay: false,
    panels: Array.from({ length: 4 }, (_, i) => {
      const id = i % 2 && other >= 0 ? other : index;
      const gated = i < 2 && study.samples[id].gates.some((g) => g.id === gateId);
      return {
        sample: id,
        gateId: gated ? gateId : 'root',
        histogram: i >= 2,
        title: 'ABCD'[i] + '   ' + study.samples[id].name + ' / ' + (i < 2 ? 'Density' : marker),
      };
    }),
  };
}
export function LayoutComposer() {
  const s = useStudio(),
    { study, exclude } = s;
  const [initial] = useState(() => defaults(study, s.index, s.view, s.gateId));
  const layout = study.layout ?? initial;
  const { panels, overlay, dark, marker } = layout;
  const update = (patch: Partial<Layout>) => s.setLayout({ ...layout, ...patch });
  const change = (i: number, patch: Partial<Layout['panels'][number]>) =>
    update({ panels: panels.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const [images, set] = useState<string[]>([]);
  const [error, report] = useState('');
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      run('figure', study.samples, layout, exclude, 'preview').then(
        (result) => {
          if (live) {
            set(result.images!);
            report('');
          }
        },
        (e) => {
          if (live) {
            report(String(e));
            set([]);
          }
        },
      );
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [study.samples, layout, exclude]);
  function download(format: 'svg' | 'pdf') {
    void s.task(async () => {
      const { file } = await run('figure', study.samples, layout, exclude, format);
      save('figure.' + format, file!, format === 'svg' ? 'image/svg+xml' : 'application/pdf');
    });
  }
  return (
    <div className="page">
      <div className="row spread wrap">
        <h1>Layout Composer</h1>
        <div className="row">
          <button
            onClick={() =>
              update({
                panels: [
                  ...panels,
                  {
                    ...panels[0],
                    sample: s.index,
                    gateId: s.gateId,
                    title: s.sample.name + ' / ' + (s.gate?.name ?? 'All Events'),
                  },
                ],
              })
            }
          >
            Add panel
          </button>
          <button onClick={() => update({ dark: !dark })}>{dark ? 'Light Print' : 'Dark Studio'}</button>
          <button data-testid="export-svg" onClick={() => download('svg')}>
            <Icon name="export" />
            Export Vector SVG
          </button>
          <button data-testid="export-pdf" className="primary" onClick={() => download('pdf')}>
            <Icon name="export" />
            Export PDF
          </button>
          <button onClick={() => s.setDialog('notion')}>
            <Icon name="export" />
            Share to Notion
          </button>
        </div>
      </div>
      <div className="row spread wrap">
        <p>{exclude ? 'QC retained' : 'All acquired events'} · Choose a population per panel</p>
        {study.samples.filter((x) => x.role === 'sample').length > 1 && (
          <label>
            <input
              type="checkbox"
              checked={overlay}
              onChange={(e) => update({ overlay: e.target.checked })}
            />
            Overlay other sample · dashed, peak normalized
          </label>
        )}
        <Channel
          ds={study.samples[panels[0].sample].data}
          value={marker}
          onChange={(marker) => update({ marker })}
          axis="Histogram"
        />
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="figure grid grid-cols-2 gap-3">
        {panels.map((p, i) => {
          const label = 'Panel ' + (i + 1) + ' ',
            sample = study.samples[p.sample];
          return (
            <div key={i} className="min-w-0">
              <div className="row">
                <input
                  aria-label={label + 'title'}
                  value={p.title}
                  onChange={(e) => change(i, { title: e.target.value })}
                />
                <select
                  aria-label={label + 'population'}
                  value={p.gateId}
                  onChange={(e) => change(i, { gateId: e.target.value })}
                >
                  <option value="root">All Events</option>
                  {p.gateId !== 'root' && !sample.gates.some((g) => g.id === p.gateId) && (
                    <option disabled value={p.gateId}>
                      Missing gate
                    </option>
                  )}
                  {sample.gates.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <button
                  disabled={panels.length === 1}
                  aria-label={'Remove panel ' + (i + 1)}
                  onClick={() => update({ panels: panels.filter((_, j) => i !== j) })}
                >
                  <Icon name="trash" />
                </button>
              </div>
              {images[i] && (
                <img
                  alt={p.title || label}
                  src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(images[i])}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
