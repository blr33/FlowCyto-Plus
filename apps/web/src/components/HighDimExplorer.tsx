import { useState, useRef, useEffect } from 'react';
import {
  defaultTransformForChannel,
  transformColumn,
  resolveChannelIndex,
  buildColormapLut,
} from '@flowcyto/cyto-core';
import { getState } from '../store/windowManager';
import { viewKey } from '../store/model';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';
import { num } from './UI';
const color = (i: number) => 'hsl(' + ((194 + i * 137) % 360) + ' 71% 56%)';
export function HighDimExplorer() {
  const s = useStudio(),
    { data } = s;
  const markers = data.channels.filter((c) => !c.isScatterOrTime && !c.name.startsWith('Cluster_'));
  const [channels, check] = useState(markers.map((c) => c.name)),
    [n, setN] = useState(1200);
  const [method, setMethod] = useState<'umap' | 'pca'>('pca'),
    [cluster, setCluster] = useState<'flowsom' | 'leiden'>('flowsom');
  const [colorBy, paint] = useState(''),
    [selected, select] = useState(0);
  const [config, set] = useState({ method, cluster, n, channels, id: s.gateId });
  const mask = s.mask(config.id);
  const { value, error } = useResult(
    async () =>
      s.ev && (config.id === 'root' || mask)
        ? run('dim', data, config.channels, config.n, config.method, config.cluster, mask)
        : undefined,
    [data, config, mask, !!s.ev],
  );
  const canvas = useRef<HTMLCanvasElement>(null),
    points = useRef<number[][]>([]);
  const activeIndexRef = useRef(s.index);
  activeIndexRef.current = s.index;
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx || !value) return;
    const { clusters, embedding } = value,
      [x, y] = embedding.embedding;
    const minX = Math.min(...x),
      minY = Math.min(...y),
      w = Math.max(...x) - minX || 1,
      h = Math.max(...y) - minY || 1;
    const idx = resolveChannelIndex(data, colorBy);
    const expr =
      colorBy && idx >= 0
        ? transformColumn(
            Float32Array.from(embedding.sampleIndices, (event) => data.columns[idx][event]),
            defaultTransformForChannel(data.channels[idx], data.modality),
          )
        : null;
    const lut = buildColormapLut('turbo');
    ctx.clearRect(0, 0, 900, 720);
    points.current = Array.from(embedding.sampleIndices, (_, i) => {
      const a = 40 + (820 * (x[i] - minX)) / w,
        b = 680 - (640 * (y[i] - minY)) / h,
        id = clusters.clusterIds[i];
      const k = expr ? 3 * Math.max(0, Math.min(255, Math.round(expr[i] * 255))) : 0;
      ctx.fillStyle = expr ? 'rgb(' + lut.slice(k, k + 3).join(',') + ')' : color(id);
      ctx.globalAlpha = selected === id ? 1 : 0.56;
      ctx.beginPath();
      ctx.arc(a, b, selected === id ? 5 : 3.4, 0, Math.PI * 2);
      ctx.fill();
      return [a, b, id];
    });
  }, [value, selected, colorBy, data]);
  function promote() {
    if (!value) return;
    const { clusterIds, sampleIndices, method } = value.clusters;
    const channel = 'Cluster_' + Date.now();
    const originStudy = s.study;
    const originIndex = s.index;
    void s.task(async () => {
      const { derived, channel: ch, column } = await run('promote', data, sampleIndices, clusterIds, channel);
      if (getState().study !== originStudy || activeIndexRef.current !== originIndex) return;
      const tx = { type: 'linear' as const, min: -0.5, max: value.clusters.clusterCount - 0.5 };
      const sampled = {
        id: channel + '_sample',
        name: method + ' subsample',
        type: 'range' as const,
        xChannel: channel,
        xTransform: tx,
        min: -0.5,
        max: tx.max,
        parentId: config.id === 'root' ? null : config.id,
        coordinateSpace: 'raw' as const,
        metadata: { rationale: 'Fixed event membership · seed 42 · ' + config.channels.join(', ') },
      };
      const g = {
        ...sampled,
        id: channel,
        name: method + ' ' + (selected + 1) + ' (sampled)',
        min: selected - 0.5,
        max: selected + 0.5,
        parentId: sampled.id,
      };
      const gates = [...s.gates, sampled, g];
      const next = { ...data, channels: [...data.channels, ch], columns: [...data.columns, column] };
      const samples = s.study.samples.map((a, i) =>
        i === s.index ? { ...a, data: next, derived: [...(a.derived ?? []), derived] } : a,
      );
      const views = {
        ...s.study.views,
        [viewKey(s.index, g.id)]: s.view,
        [viewKey(s.index, sampled.id)]: s.view,
      };
      s.commit(gates, s.gates, { ...s.study, samples, views });
      s.select(g.id, gates, s.view);
      s.setTab('canvas');
      s.notify(
        num(value.clusters.clusterSizes[selected]) +
          ' of ' +
          num(sampleIndices.length) +
          ' subsampled events. Membership is frozen.',
      );
    });
  }
  const c = value?.clusters;
  return (
    <div className="page">
      <div>
        <h1>High-Dim Explorer</h1>
        <p className="tabSubtitle">
          Run seeded PCA or UMAP with FlowSOM / Leiden clustering on the active population, inspect marker heatmaps, and promote clusters into gates.
        </p>
      </div>
      <div className="row wrap">
        {(['pca', 'umap'] as const).map((m) => (
          <button className={m === method ? 'active' : ''} key={m} onClick={() => setMethod(m)}>
            {m.toUpperCase()}
          </button>
        ))}
        {(['flowsom', 'leiden'] as const).map((m) => (
          <button className={m === cluster ? 'active' : ''} key={m} onClick={() => setCluster(m)}>
            {m === 'flowsom' ? 'FlowSOM' : 'Leiden'}
          </button>
        ))}
        <label>
          Events
          <input type="number" min={20} max={5000} value={n} onChange={(e) => setN(+e.target.value)} />
        </label>
        <button
          className="primary"
          data-testid="run-dimred"
          onClick={() => {
            select(0);
            set({ method, cluster, n, channels, id: s.gateId });
          }}
        >
          Run on {s.gate?.name ?? 'All Events'}
        </button>
      </div>
      <div className="row wrap">
        {markers.map((m) => (
          <label key={m.name}>
            <input
              type="checkbox"
              checked={channels.includes(m.name)}
              onChange={(e) =>
                check(e.target.checked ? [...channels, m.name] : channels.filter((a) => a !== m.name))
              }
            />
            {m.stain || m.name}
          </label>
        ))}
      </div>
      {c ? (
        <div className="grid grid-cols-2 gap-3">
          <section className="card blockPanel">
            <div className="row spread">
              <h2>
                {config.method.toUpperCase()} 1 × 2 · {num(c.sampleIndices.length)} events
              </h2>
              <select aria-label="Color by" value={colorBy} onChange={(e) => paint(e.target.value)}>
                <option value="">Cluster ID</option>
                {markers.map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.stain || m.name}
                  </option>
                ))}
              </select>
            </div>
            <canvas
              className="embedding"
              ref={canvas}
              width={900}
              height={720}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect(),
                  x = ((e.clientX - r.left) * 900) / r.width,
                  y = ((e.clientY - r.top) * 720) / r.height;
                let best = 14;
                for (const [a, b, id] of points.current) {
                  const d = Math.hypot(a - x, b - y);
                  if (d < best) {
                    best = d;
                    select(id);
                  }
                }
              }}
            />
          </section>
          <section className="card blockPanel">
            <h2>{c.method === 'flowsom' ? 'FlowSOM' : 'Leiden'} · Cluster × marker</h2>
            <p>Column z-scores of median expression · blue low / red high</p>
            <div className="tableScroll">
              <table className="heatmap">
                <thead>
                  <tr>
                    <th>ID</th>
                    {c.channels.map((ch) => (
                      <th key={ch}>{data.channels[resolveChannelIndex(data, ch)].stain || ch}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {c.heatmapZScores.map((row, i) => (
                    <tr key={i} className={selected === i ? 'chosen' : ''}>
                      <th style={{ color: color(i) }}>{i + 1}</th>
                      {row.map((z, j) => (
                        <td
                          key={j}
                          style={{
                            background:
                              'rgba(' +
                              (z > 0 ? '238,105,85,' : '44,142,223,') +
                              Math.min(0.9, 0.14 + Math.abs(z) * 0.36) +
                              ')',
                          }}
                        >
                          <button
                            className="flat"
                            style={Math.abs(z) > 1.2 ? { color: '#ffffff' } : undefined}
                            title={'Median ' + num(c.heatmapMedians[i][j], 3)}
                            onClick={() => {
                              select(i);
                              paint(c.channels[j]);
                            }}
                          >
                            {num(z, 1)}
                          </button>
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p>
              Cluster {selected + 1} · {num(c.clusterSizes[selected])} sampled events of{' '}
              {num(c.sampleIndices.length)} ·{' '}
              {num((100 * c.clusterSizes[selected]) / c.sampleIndices.length, 1)}% of subsample
            </p>
            <button data-testid="promote-cluster" onClick={promote}>
              Promote Cluster to Gate
            </button>
          </section>
        </div>
      ) : (
        (error ?? 'Computing embedding and clusters…')
      )}
    </div>
  );
}
