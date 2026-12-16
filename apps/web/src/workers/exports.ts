import * as c from '@flowcyto/cyto-core';
import type { Sample } from '../store/model';
const escape = (v: string | number) =>
  typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : '"' + v.replaceAll('"', '""') + '"';
export function csv(data: c.FcsDataset, rows: (c.PopulationStats & { stain: number })[], channel: string) {
  const header = 'Sample,GateID,Population,ParentID,Count,PctParent,PctTotal';

  const lines = rows.map((r) => {
    const m = r.channels[channel];
    return [
      data.sampleName,
      r.gateId,
      r.gateName,
      r.parentId ?? 'root',
      r.count,
      r.pctParent,
      r.pctTotal,
      channel,
      m.mean,
      m.gMFI,
      m.median,
      m.rSD,
      m.cv,
      m.rCV,
      r.stain,
    ]
      .map(escape)
      .join(',');
  });
  return [header + ',Channel,MFI,gMFI,Median,rSD,CV,rCV,StainIndex', ...lines].join('\n') + '\n';
}
export function python(data: c.FcsDataset, raw: c.FcsDataset, wsp: string) {
  const bundle = c.exportPythonHandoff(data, { fcsFileName: 'sample.fcs' });
  const files = {
    'events.csv': bundle.eventsCsv,
    'metadata.json': bundle.metadataJson,
    'anndata_export.py': bundle.exportAnnDataScript,
    'flowkit_load.py': bundle.loadFlowKitScript,
    'workspace.wsp': wsp,
  };
  return c.createZipArchive([
    ...Object.entries(files).map(([name, content]) => ({
      name,
      data: new TextEncoder().encode(content),
    })),
    { name: 'sample.fcs', data: c.writeFcs(raw) },
  ]);
}

export function groupStats(samples: Sample[], channel: string, exclude: boolean) {
  const names = new Map<string, string>();
  const group = samples
    .filter((s) => s.role === 'sample')
    .map(({ data, gates, qc }) => {
      const rootMask = exclude ? qc.mask : undefined;
      const stats = c.computePopulationStats(data, gates, { rootMask, channels: [channel] });
      const values = new Map<string, number[]>();
      for (const row of stats) {
        if (!names.has(row.gateId)) names.set(row.gateId, row.gateName);
        values.set(row.gateId, [row.parentCount ? row.pctParent : NaN, row.channels[channel]?.mean ?? NaN]);
      }
      return { name: data.sampleName, values };
    });
  const headers = [
    'Sample',
    ...Array.from(names, ([id, name]) => {
      const title = [...names.values()].filter((n) => n === name).length > 1 ? name + ' (' + id + ')' : name;
      return [title + ' % Parent', title + ' MFI (' + channel + ')'];
    }).flat(),
  ];
  const rows = group.map(({ name, values }) => [
    name,
    ...Array.from(names.keys(), (id) => values.get(id) ?? [NaN, NaN]).flat(),
  ]);
  return { headers, rows };
}

export function batchExport(table: ReturnType<typeof groupStats>, format: 'csv' | 'prism') {
  const { headers, rows } = table;
  if (format === 'csv') return [headers, ...rows].map((row) => row.map(escape).join(',')).join('\n') + '\n';
  const xml = (v: string | number) =>
    String(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  function column(i: number) {
    return (
      '<Title>' +
      xml(headers[i]) +
      '</Title><Subcolumn>' +
      rows
        .map((r) => '<d>' + (typeof r[i] === 'number' && !Number.isFinite(r[i]) ? '' : xml(r[i])) + '</d>')
        .join('') +
      '</Subcolumn>'
    );
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?><GraphPadPrismFile PrismXMLVersion="5.00"><Table ID="Table0" TableType="OneWay" XFormat="none" YFormat="replicates" Replicates="1"><Title>Group statistics</Title><RowTitlesColumn>' +
    column(0) +
    '</RowTitlesColumn>' +
    headers
      .slice(1)
      .map((_, i) => '<YColumn Subcolumns="1">' + column(i + 1) + '</YColumn>')
      .join('') +
    '</Table></GraphPadPrismFile>'
  );
}
