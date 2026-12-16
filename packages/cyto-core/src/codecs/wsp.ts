import type {
  GateNode,
  SpilloverMatrixData,
  TransformSpec,
} from '../types.js';
import {
  parseGatingMlGateNode,
  serializeGatingMlGate,
} from './gatingml.js';
import {
  escapeXml,
  findChild,
  findChildren,
  findDescendants,
  getAttr,
  parseXml,
  type XmlNode,
} from './xml.js';

export interface WspSampleEntry {
  sampleId: string;
  name: string;
  uri: string;
  gates: GateNode[];
  spillover?: SpilloverMatrixData;
  transforms: Record<string, TransformSpec>;
}

export interface WspWorkspaceData {
  version: string;
  samples: WspSampleEntry[];
  /** Convenience flattened gates from primary sample */
  gates: GateNode[];
  /** Convenience spillover matrices discovered in workspace */
  spilloverMatrices: Array<{ id: string; name: string; spillover: SpilloverMatrixData }>;
  transforms: Record<string, TransformSpec>;
}

function serializeSpilloverMatrixXml(
  id: string,
  name: string,
  spill: SpilloverMatrixData,
  indent = '      ',
): string {
  const rows: string[] = [];
  for (let r = 0; r < spill.channels.length; r++) {
    const ch = escapeXml(spill.channels[r]);
    const coeffs = spill.channels
      .map(
        (det, c) =>
          `${indent}    <transforms:coefficient data-type:parameter="${escapeXml(det)}" transforms:value="${spill.matrix[r][c]}"/>`,
      )
      .join('\n');
    rows.push(
      `${indent}  <transforms:spillover data-type:parameter="${ch}">\n${coeffs}\n${indent}  </transforms:spillover>`,
    );
  }
  return `${indent}<transforms:spilloverMatrix spectral="0" prefix="Comp-" name="${escapeXml(name)}" editable="1" id="${escapeXml(id)}">
${indent}  <data-type:parameters>
${spill.channels.map((c) => `${indent}    <data-type:parameter data-type:name="${escapeXml(c)}"/>`).join('\n')}
${indent}  </data-type:parameters>
${rows.join('\n')}
${indent}</transforms:spilloverMatrix>`;
}

function serializeWspTransforms(
  transforms: Record<string, TransformSpec>,
  indent = '      ',
): string {
  const entries = Object.entries(transforms);
  if (entries.length === 0) return '';
  const items = entries.map(([ch, spec]) => {
    const paramXml = `<data-type:parameter data-type:name="${escapeXml(ch)}"/>`;
    switch (spec.type) {
      case 'logicle':
        return `${indent}  <transforms:biex transforms:length="256" transforms:maxRange="${spec.T}" transforms:neg="${spec.A}" transforms:width="${spec.W}" transforms:pos="${spec.M}">${paramXml}</transforms:biex>`;
      case 'arcsinh':
        return `${indent}  <transforms:fasinh transforms:T="${spec.max ?? 10000}" transforms:M="${spec.cofactor}" transforms:A="${spec.min ?? 0}">${paramXml}</transforms:fasinh>`;
      case 'linear':
        return `${indent}  <transforms:linear transforms:minRange="${spec.min ?? 0}" transforms:maxRange="${spec.max ?? 262144}">${paramXml}</transforms:linear>`;
      case 'log10':
        return `${indent}  <transforms:log transforms:offset="${spec.minDecade ?? 0}" transforms:decades="${(spec.maxDecade ?? 5.5) - (spec.minDecade ?? 0)}">${paramXml}</transforms:log>`;
    }
  });
  return `${indent}<Transformations>\n${items.join('\n')}\n${indent}</Transformations>`;
}

function renderPopulationTree(
  gates: readonly GateNode[],
  parentId: string | null,
  indent: string,
): string {
  const children = gates.filter((g) => g.parentId === parentId);
  if (children.length === 0) return '';
  const blocks = children.map((g) => {
    const sub = renderPopulationTree(gates, g.id, indent + '    ');
    const subXml = sub ? `\n${indent}  <Subpopulations>\n${sub}\n${indent}  </Subpopulations>` : '';
    const gateInner = serializeGatingMlGate(g, indent + '    ');
    return `${indent}<Population name="${escapeXml(g.name)}" annotation="" owningGroup="" expanded="1" sortPriority="10">
${indent}  <Graph smoothing="0" backColor="#ffffff" foreColor="#000000" type="Pseudocolor" fast="1"/>
${indent}  <Gate gating:id="${escapeXml(g.id)}"${g.parentId ? ` gating:parent_id="${escapeXml(g.parentId)}"` : ''}>
${gateInner}
${indent}  </Gate>${subXml}
${indent}</Population>`;
  });
  return blocks.join('\n');
}

/**
 * Serialize samples, gates, spillover matrices, and transforms into a FlowJo-compatible `.wsp` XML file.
 */
export function writeWsp(options: {
  samples: Array<{
    sampleId?: string;
    name: string;
    uri?: string;
    gates: readonly GateNode[];
    spillover?: SpilloverMatrixData;
    transforms?: Record<string, TransformSpec>;
  }>;
}): string {
  const sampleBlocks = options.samples.map((s, idx) => {
    const sid = s.sampleId ?? String(idx + 1);
    const uri = s.uri ?? `file:///${s.name}`;
    const spillXml = s.spillover
      ? serializeSpilloverMatrixXml(`comp_${sid}`, `${s.name} Matrix`, s.spillover, '      ')
      : '';
    const txXml = s.transforms ? serializeWspTransforms(s.transforms, '      ') : '';
    const popTree = renderPopulationTree(s.gates, null, '          ');
    const subpops = popTree ? `\n        <Subpopulations>\n${popTree}\n        </Subpopulations>` : '';

    return `    <Sample>
      <DataSet uri="${escapeXml(uri)}" sampleID="${escapeXml(sid)}"/>
${spillXml}
${txXml}
      <SampleNode name="${escapeXml(s.name)}" sampleID="${escapeXml(sid)}" expanded="1">${subpops}
      </SampleNode>
    </Sample>`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" modDate="2026-12-16T00:00:00Z" flowJoVersion="10.10.0"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:flowcyto="https://flowcyto.org/ns/1.0">
  <SampleList>
${sampleBlocks.join('\n')}
  </SampleList>
</Workspace>
`;
}

function parseSpilloverMatrixNode(node: XmlNode): {
  id: string;
  name: string;
  spillover: SpilloverMatrixData;
} | undefined {
  const id = getAttr(node, 'id') ?? 'wsp_comp';
  const name = getAttr(node, 'name') ?? id;
  const rows = findChildren(node, 'spillover');
  if (rows.length === 0) return undefined;

  const channels = rows.map((r) => getAttr(r, 'parameter') ?? '');
  const colIndex = new Map(channels.map((c, i) => [c, i]));
  const n = channels.length;
  const matrix: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
  );

  rows.forEach((rowNode, rIdx) => {
    for (const coeff of findChildren(rowNode, 'coefficient')) {
      const param = getAttr(coeff, 'parameter') ?? '';
      const val = Number.parseFloat(getAttr(coeff, 'value') ?? '0');
      const cIdx = colIndex.get(param);
      if (cIdx !== undefined && Number.isFinite(val)) {
        matrix[rIdx][cIdx] = val;
      }
    }
  });

  return {
    id,
    name,
    spillover: { channels, matrix, sourceKeyword: 'imported' },
  };
}

function parseWspTransforms(txRoot: XmlNode | undefined): Record<string, TransformSpec> {
  const out: Record<string, TransformSpec> = {};
  if (!txRoot) return out;

  for (const child of txRoot.children) {
    const paramNode = findChild(child, 'parameter');
    const ch = paramNode ? getAttr(paramNode, 'name') ?? '' : '';
    if (!ch) continue;
    const tag = child.localName.toLowerCase();
    if (tag === 'biex' || tag === 'logicle') {
      out[ch] = {
        type: 'logicle',
        T: Number.parseFloat(getAttr(child, 'maxRange') ?? getAttr(child, 'T') ?? '262144'),
        W: Number.parseFloat(getAttr(child, 'width') ?? getAttr(child, 'W') ?? '0.5'),
        M: Number.parseFloat(getAttr(child, 'pos') ?? getAttr(child, 'M') ?? '4.5'),
        A: Number.parseFloat(getAttr(child, 'neg') ?? getAttr(child, 'A') ?? '0'),
      };
    } else if (tag === 'fasinh' || tag === 'arcsinh') {
      out[ch] = {
        type: 'arcsinh',
        cofactor: Number.parseFloat(getAttr(child, 'M') ?? getAttr(child, 'cofactor') ?? '5'),
        min: Number.parseFloat(getAttr(child, 'A') ?? '0'),
        max: Number.parseFloat(getAttr(child, 'T') ?? '10000'),
      };
    } else if (tag === 'linear' || tag === 'flin') {
      out[ch] = {
        type: 'linear',
        min: Number.parseFloat(getAttr(child, 'minRange') ?? getAttr(child, 'A') ?? '0'),
        max: Number.parseFloat(getAttr(child, 'maxRange') ?? getAttr(child, 'T') ?? '262144'),
      };
    } else if (tag === 'log' || tag === 'flog') {
      const offset = Number.parseFloat(getAttr(child, 'offset') ?? '0');
      const decades = Number.parseFloat(getAttr(child, 'decades') ?? getAttr(child, 'M') ?? '4.5');
      out[ch] = {
        type: 'log10',
        minDecade: offset,
        maxDecade: offset + decades,
      };
    }
  }
  return out;
}

function collectPopulations(
  parentNode: XmlNode,
  parentGateId: string | null,
  out: GateNode[],
): void {
  const sub = findChild(parentNode, 'Subpopulations');
  if (!sub) return;

  for (const pop of findChildren(sub, 'Population')) {
    const popName = getAttr(pop, 'name') ?? 'Population';
    const gateWrap = findChild(pop, 'Gate');
    let thisGateId: string | null = parentGateId;

    if (gateWrap) {
      const wrapId = getAttr(gateWrap, 'id');
      const inner = gateWrap.children.find((c) =>
        [
          'PolygonGate',
          'RectangleGate',
          'EllipsoidGate',
          'QuadrantGate',
          'BooleanGate',
        ].includes(c.localName),
      );
      if (inner) {
        const parsed = parseGatingMlGateNode(inner, wrapId, parentGateId, popName);
        for (const g of parsed) {
          g.metadata = { ...g.metadata, proposedBy: 'wsp' };
          out.push(g);
          thisGateId = g.id;
        }
      }
    }

    collectPopulations(pop, thisGateId, out);
  }
}

/**
 * Parse a FlowJo `.wsp` XML workspace into FlowCyto gates, samples, spillover matrices, and transforms.
 */
export function parseWsp(xml: string): WspWorkspaceData {
  const root = parseXml(xml);
  const version = getAttr(root, 'version') ?? '20.0';
  const samples: WspSampleEntry[] = [];
  const spilloverMatrices: Array<{ id: string; name: string; spillover: SpilloverMatrixData }> = [];

  // Also capture top-level workspace spillover matrices (FlowJo v10 <Matrices>)
  for (const matNode of findDescendants(root, 'spilloverMatrix')) {
    const parsed = parseSpilloverMatrixNode(matNode);
    if (parsed && !spilloverMatrices.some((m) => m.id === parsed.id)) {
      spilloverMatrices.push(parsed);
    }
  }

  const sampleList = findChild(root, 'SampleList');
  const sampleNodes = sampleList ? findChildren(sampleList, 'Sample') : findDescendants(root, 'Sample');

  for (let i = 0; i < sampleNodes.length; i++) {
    const sNode = sampleNodes[i];
    const dataSet = findChild(sNode, 'DataSet');
    const sampleNode = findChild(sNode, 'SampleNode');
    const sampleId =
      (sampleNode && getAttr(sampleNode, 'sampleID')) ??
      (dataSet && getAttr(dataSet, 'sampleID')) ??
      String(i + 1);
    const name =
      (sampleNode && getAttr(sampleNode, 'name')) ??
      (dataSet && getAttr(dataSet, 'uri')?.split('/').pop()) ??
      `Sample_${i + 1}`;
    const uri = (dataSet && getAttr(dataSet, 'uri')) ?? name;

    const spillNode = findChild(sNode, 'spilloverMatrix');
    const parsedSpill = spillNode ? parseSpilloverMatrixNode(spillNode) : undefined;
    const txNode = findChild(sNode, 'Transformations');
    const transforms = parseWspTransforms(txNode);

    const gates: GateNode[] = [];
    if (sampleNode) {
      collectPopulations(sampleNode, null, gates);
    }

    samples.push({
      sampleId,
      name,
      uri,
      gates,
      spillover: parsedSpill?.spillover,
      transforms,
    });
  }

  return {
    version,
    samples,
    gates: samples[0]?.gates ?? [],
    spilloverMatrices,
    transforms: samples[0]?.transforms ?? {},
  };
}
