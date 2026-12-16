import {
  exportPlotSvg,
  exportPlotPdf,
  evaluateGateDag,
  resolveChannelIndex,
  defaultTransformForChannel,
  forwardTransformValue,
  inverseTransformValue,
  type PlotExportOptions,
  type FcsDataset,
} from '@flowcyto/cyto-core';
import type { Sample, Layout } from '../store/model';
type Panel = { ds: FcsDataset; options: PlotExportOptions };
const w = 480,
  h = 380;
function panelSvg({ ds, options }: Panel) {
  return exportPlotSvg(ds, options);
}
export function vectorFigure(panels: Panel[]) {
  const height = Math.ceil(panels.length / 2) * h;
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="' +
    height +
    '" viewBox="0 0 960 ' +
    height +
    '">' +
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
  const rows = Math.ceil(panels.length / 2);
  const enc = new TextEncoder();
  const stream = panels
    .map(({ ds, options }, i) => {
      const raw = new TextDecoder().decode(exportPlotPdf(ds, options));
      const contents = raw.match(/\nstream\n([\s\S]*?)\nendstream\n/)?.[1];
      if (!contents || raw.includes('/Filter ')) throw Error('Unsupported core PDF stream');
      return (
        'q 1 0 0 1 ' + (i % 2) * w + ' ' + (rows - 1 - Math.floor(i / 2)) * h + ' cm\n' + contents + '\nQ\n'
      );
    })
    .join('');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 960 ' +
      rows * h +
      '] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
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

export function figure(
  samples: Sample[],
  layout: Layout,
  exclude: boolean,
  format: 'preview' | 'svg' | 'pdf',
) {
  const { marker, panels, view, overlay, dark } = layout;
  const masks = new Map<Sample, ReturnType<typeof evaluateGateDag>>();
  function mask(s: Sample, id: string) {
    const rootMask = exclude ? s.qc.mask : undefined;
    if (id === 'root') return rootMask;
    if (!masks.has(s)) masks.set(s, evaluateGateDag(s.data, s.gates, { rootMask }));
    const result = masks.get(s)!.masks.get(id);
    if (!result) throw Error('Choose an available population for ' + s.name);
    return result;
  }
  const plots = panels.map(({ sample, gateId, histogram, title }): Panel => {
    const s = samples[sample],
      ds = s.data;
    const g = s.gates.find((g) => g.id === gateId);
    const options: PlotExportOptions = {
      title: g && !title.includes(g.name) ? title + ' / ' + g.name : title,
      width: w,
      height: h,
      bins: 112,
      theme: dark ? 'dark' : 'light',
      colormap: 'turbo',
      xChannel: histogram ? marker : view.x,
      yChannel: histogram ? undefined : view.y,
      xTransform: histogram ? undefined : view.tx,
      yTransform: histogram ? undefined : view.ty,
      mask: mask(s, gateId),
    };
    if (!histogram && g?.type === 'quadrant') {
      const ix = resolveChannelIndex(ds, g.xChannel),
        iy = resolveChannelIndex(ds, g.yChannel);
      if (ix === resolveChannelIndex(ds, view.x) && iy === resolveChannelIndex(ds, view.y)) {
        const project = (v: number, i: number, axis: 'tx' | 'ty') => {
          const tx =
            (axis === 'tx' ? g.xTransform : g.yTransform) ??
            defaultTransformForChannel(ds.channels[i], ds.modality);
          return forwardTransformValue(
            g.coordinateSpace === 'raw' ? v : inverseTransformValue(v, tx),
            view[axis],
          );
        };
        const cx = project(g.cx, ix, 'tx'),
          cy = project(g.cy, iy, 'ty');
        const left = g.region === 'Q1' || g.region === 'Q4',
          top = g.region === 'Q1' || g.region === 'Q2';
        options.gates = [
          {
            id: g.id,
            name: g.region,
            parentId: null,
            type: 'rectangle',
            xChannel: view.x,
            yChannel: view.y,
            xMin: left ? 0 : cx,
            xMax: left ? cx : 1,
            yMin: top ? cy : 0,
            yMax: top ? 1 : cy,
          },
        ];
      }
    }
    if (overlay && histogram) {
      const other = samples.find(
        (a) =>
          a !== s &&
          a.role === 'sample' &&
          resolveChannelIndex(a.data, marker) >= 0 &&
          (gateId === 'root' || a.gates.some((g) => g.id === gateId)),
      );
      if (!other)
        throw Error(
          'No matching population for the histogram overlay. Disable overlay or change population.',
        );
      options.primaryLabel = s.name;
      options.comparator = { dataset: other.data, label: other.name, mask: mask(other, gateId) };
    }
    return { ds, options };
  });
  if (format === 'preview') return { images: plots.map(panelSvg) };
  return { file: format === 'svg' ? vectorFigure(plots) : pdfFigure(plots) };
}
