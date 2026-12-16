import { useMemo, useState } from 'react';
import {
  bin1D,
  defaultTransformForChannel,
  exportPlotSvg,
  exportPlotPdf,
  resolveChannelIndex,
  type PlotExportOptions,
  type FcsDataset,
} from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { Channel, Icon, save } from './UI';
type Panel = { ds: FcsDataset; options: PlotExportOptions; line?: number[][] };
function panelSvg({ ds, options, line }: Panel) {
  const svg = exportPlotSvg(ds, options);
  if (!line) return svg;
  return svg.replace(
    '</svg>',
    '<polyline points="' +
      line.map(([x, y]) => x + ',' + (h - y)).join(' ') +
      '" fill="none" stroke="#da7a0a" stroke-width="2" stroke-dasharray="5 3"/></svg>',
  );
}
const w = 480,
  h = 380;
export function vectorFigure(panels: Panel[]) {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="760" viewBox="0 0 960 760">' +
    panels
      .map((panel, i) =>
        panelSvg(panel).replace(
          /^[\s\S]*?<svg /,
          '<svg x="' + (i % 2) * w + '" y="' + Math.floor(i / 2) * h + '" ',
        ),
      )
      .join('') +
    '</svg>'
  );
}
// Core emits single-panel, uncompressed Helvetica PDF streams. Reuse their
// drawing commands on one page with isolated graphics state for each panel.
export function pdfFigure(panels: Panel[]) {
  const enc = new TextEncoder();
  const stream = panels
    .map(({ ds, options, line }, i) => {
      const raw = new TextDecoder().decode(exportPlotPdf(ds, options));
      const contents = raw.match(/\nstream\n([\s\S]*?)\nendstream\n/)?.[1];
      if (!contents || raw.includes('/Filter ')) throw Error('Unsupported core PDF stream');
      const path = line
        ? '\n0.855 0.478 0.039 RG 2 w [5 3] 0 d\n' +
          line.map(([x, y], j) => x + ' ' + y + (j ? ' l' : ' m')).join('\n') +
          ' S'
        : '';
      return (
        'q 1 0 0 1 ' + (i % 2) * w + ' ' + (1 - Math.floor(i / 2)) * h + ' cm\n' + contents + path + '\nQ\n'
      );
    })
    .join('');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 960 760] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + enc.encode(stream).length + ' >>\nstream\n' + stream + 'endstream',
  ];
  let pdf = '%PDF-1.4\n',
    xref = 'xref\n0 6\n0000000000 65535 f \n';
  objects.forEach((o, i) => {
    xref += String(enc.encode(pdf).length).padStart(10, '0') + ' 00000 n \n';
    pdf += i + 1 + ' 0 obj\n' + o + '\nendobj\n';
  });
  return enc.encode(
    pdf + xref + 'trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n' + enc.encode(pdf).length + '\n%%EOF\n',
  );
}
export function LayoutComposer() {
  const s = useStudio(),
    { study, data } = s;
  const [dark, toggle] = useState(false),
    [titles, rename] = useState<Record<number, string>>({});
  const [overlay, compare] = useState(false);
  const [marker, set] = useState(data.channels.find((c) => c.stain === 'CD25')?.name ?? s.view.x);
  const samples = study.samples.filter((x) => x.role === 'sample');
  const other = samples.find(
    (a) =>
      a !== s.sample &&
      resolveChannelIndex(a.data, marker) >= 0 &&
      resolveChannelIndex(a.data, s.view.x) >= 0 &&
      resolveChannelIndex(a.data, s.view.y) >= 0,
  );
  const panels = useMemo(
    () =>
      Array.from({ length: 4 }, (_, i) => {
        const sample = i % 2 && other ? other : s.sample,
          ds = sample.data;
        const xChannel = i < 2 ? s.view.x : marker,
          yChannel = i < 2 ? s.view.y : undefined;
        const title = titles[i] ?? 'ABCD'[i] + '   ' + sample.name + ' / ' + (i < 2 ? 'Density' : marker);
        const options: PlotExportOptions = {
          xChannel,
          yChannel,
          title,
          width: w,
          height: h,
          bins: 112,
          theme: dark ? 'dark' : 'light',
          colormap: 'turbo',
          mask: s.exclude ? sample.qc.mask : undefined,
          xTransform: i < 2 ? s.view.tx : undefined,
          yTransform: i < 2 ? s.view.ty : undefined,
        };
        // Use the same display transform and margins as the core histogram.
        if (overlay && other && i >= 2) {
          const ref = sample === other ? s.sample : other;
          const tx = defaultTransformForChannel(ds.channels[resolveChannelIndex(ds, marker)], ds.modality);
          const hist = bin1D(
            ref.data.columns[resolveChannelIndex(ref.data, marker)],
            s.exclude ? ref.qc.mask : null,
            { bins: options.bins, transform: tx },
          );
          const line = Array.from(hist.kde, (y, j) => [
            64 + ((j + 0.5) * (w - 88)) / hist.bins,
            52 + (y * (h - 88)) / Math.max(0.000001, hist.maxKde),
          ]);
          return { ds, options, line };
        }
        return { ds, options };
      }),
    [s.sample, other, marker, s.view, titles, dark, s.exclude, overlay],
  );
  return (
    <div className="page">
      <div className="row spread">
        <h1>Layout Composer</h1>
        <div className="row">
          <button onClick={() => toggle(!dark)}>{dark ? 'Light Print' : 'Dark Studio'}</button>
          <button
            data-testid="export-svg"
            onClick={() => save('figure.svg', vectorFigure(panels), 'image/svg+xml')}
          >
            <Icon name="export" />
            Export Vector SVG
          </button>
          <button
            data-testid="export-pdf"
            className="primary"
            onClick={() => save('figure.pdf', pdfFigure(panels), 'application/pdf')}
          >
            <Icon name="export" />
            Export PDF
          </button>
        </div>
      </div>
      <div className="row spread">
        <p>
          {other ? 'Sample comparison' : 'Single sample'} · {s.exclude ? 'QC retained' : 'All events'} · Edit
          titles above each panel
        </p>
        {other && (
          <label>
            <input type="checkbox" checked={overlay} onChange={(e) => compare(e.target.checked)} />
            Overlay other sample · dashed, peak normalized
          </label>
        )}
        <Channel ds={data} value={marker} onChange={set} axis="Histogram" />
      </div>
      <div className="figure grid grid-cols-2 gap-3">
        {panels.map(({ options, line, ds }, i) => (
          <div key={i}>
            <input
              aria-label={'Panel ' + (i + 1) + ' title'}
              value={options.title}
              onChange={(e) => rename({ ...titles, [i]: e.target.value })}
            />
            <img
              alt={options.title}
              src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(panelSvg({ ds, options, line }))}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
