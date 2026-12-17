import type {
  BooleanGateNode,
  GateNode,
  SpilloverMatrixData,
  TransformSpec,
} from '../types.js';
import {
  fasinhCofactorToM,
  fasinhMToCofactor,
  normalizeLogicleParams,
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
      case 'arcsinh': {
        const T = spec.max ?? 10000;
        const M = fasinhCofactorToM(T, spec.cofactor);
        return `${indent}  <transforms:fasinh transforms:T="${T}" transforms:M="${M}" transforms:A="${spec.min ?? 0}">${paramXml}</transforms:fasinh>`;
      }
      case 'linear':
        return `${indent}  <transforms:linear transforms:minRange="${spec.min ?? 0}" transforms:maxRange="${spec.max ?? 262144}">${paramXml}</transforms:linear>`;
      case 'log10':
        return `${indent}  <transforms:log transforms:offset="${spec.minDecade ?? 0}" transforms:decades="${(spec.maxDecade ?? 5.5) - (spec.minDecade ?? 0)}">${paramXml}</transforms:log>`;
    }
  });
  return `${indent}<Transformations>\n${items.join('\n')}\n${indent}</Transformations>`;
}

function validateAcyclicParents(gates: readonly GateNode[]): void {
  const byId = new Map<string, GateNode>();
  for (const g of gates) {
    byId.set(g.id, g);
  }
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = visited
  for (const g of gates) {
    let cur: GateNode | undefined = g;
    const trail: string[] = [];
    while (cur) {
      const st = state.get(cur.id);
      if (st === 1) {
        throw new Error(`Cannot serialize cyclic gate hierarchy in writeWsp: cycle involving "${cur.id}"`);
      }
      if (st === 2) break;
      state.set(cur.id, 1);
      trail.push(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    for (const id of trail) state.set(id, 2);
  }
}

function renderPopulationTree(
  gates: readonly GateNode[],
  parentId: string | null,
  indent: string,
  visited: Set<string>,
  knownIds: Set<string>,
): string {
  const children = gates.filter((g) => {
    if (visited.has(g.id)) return false;
    if (parentId === null) {
      // Include root gates AND orphan gates whose parentId does not exist in `gates`
      return g.parentId === null || !knownIds.has(g.parentId);
    }
    return g.parentId === parentId;
  });
  if (children.length === 0) return '';
  const blocks = children.map((g) => {
    visited.add(g.id);
    const sub = renderPopulationTree(gates, g.id, indent + '    ', visited, knownIds);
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
    validateAcyclicParents(s.gates);
    const knownIds = new Set(s.gates.map((g) => g.id));
    const popTree = renderPopulationTree(s.gates, null, '          ', new Set<string>(), knownIds);
    const subpops = popTree ? `\n        <Subpopulations>\n${popTree}\n        </Subpopulations>` : '';

    return `    <Sample>
      <DataSet uri="${escapeXml(uri)}" sampleID="${escapeXml(sid)}"/>
${spillXml}
${txXml}
      <SampleNode name="${escapeXml(s.name)}" sampleID="${escapeXml(sid)}" expanded="1">${subpops}
      </SampleNode>
    </Sample>`;
  });

  const modDate = new Date().toISOString();
  return `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" modDate="${escapeXml(modDate)}" flowJoVersion="10.10.0"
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
  const out: Record<string, TransformSpec> = Object.create(null);
  if (!txRoot) return out;

  for (const child of txRoot.children) {
    const paramNode = findChild(child, 'parameter');
    const ch = paramNode ? getAttr(paramNode, 'name') ?? '' : '';
    if (!ch) continue;
    const tag = child.localName.toLowerCase();
    if (tag === 'biex' || tag === 'logicle') {
      const norm = normalizeLogicleParams(
        Number.parseFloat(getAttr(child, 'maxRange') ?? getAttr(child, 'T') ?? '262144'),
        Number.parseFloat(getAttr(child, 'width') ?? getAttr(child, 'W') ?? '0.5'),
        Number.parseFloat(getAttr(child, 'pos') ?? getAttr(child, 'M') ?? '4.5'),
        Number.parseFloat(getAttr(child, 'neg') ?? getAttr(child, 'A') ?? '0'),
      );
      out[ch] = {
        type: 'logicle',
        ...norm,
      };
    } else if (tag === 'fasinh' || tag === 'arcsinh') {
      const rawT = Number.parseFloat(getAttr(child, 'T') ?? '10000');
      const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 10000;
      const rawA = Number.parseFloat(getAttr(child, 'A') ?? '0');
      const A = Number.isFinite(rawA) ? rawA : 0;
      const explicitCf = getAttr(child, 'cofactor');
      const rawM = getAttr(child, 'M');
      let cofactor: number;
      if (explicitCf !== undefined) {
        const rawCf = Number.parseFloat(explicitCf);
        cofactor = Number.isFinite(rawCf) && rawCf > 0 ? rawCf : 5;
      } else if (rawM !== undefined) {
        const parsedM = Number.parseFloat(rawM);
        const M = Number.isFinite(parsedM) && parsedM > 0 ? parsedM : 4.5;
        cofactor = fasinhMToCofactor(T, M);
      } else {
        cofactor = 5;
      }
      out[ch] = {
        type: 'arcsinh',
        cofactor: Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5,
        min: A,
        max: T,
      };
    } else if (tag === 'linear' || tag === 'flin') {
      const rawMin = Number.parseFloat(getAttr(child, 'minRange') ?? getAttr(child, 'A') ?? '0');
      const rawMax = Number.parseFloat(getAttr(child, 'maxRange') ?? getAttr(child, 'T') ?? '262144');
      const min = Number.isFinite(rawMin) ? rawMin : 0;
      const max = Number.isFinite(rawMax) && rawMax > min ? rawMax : Math.max(min + 1, 262144);
      out[ch] = {
        type: 'linear',
        min,
        max,
      };
    } else if (tag === 'log' || tag === 'flog') {
      const rawTAttr = getAttr(child, 'T');
      if (
        rawTAttr !== undefined ||
        (tag === 'flog' && getAttr(child, 'offset') === undefined && getAttr(child, 'decades') === undefined)
      ) {
        const rawT = Number.parseFloat(rawTAttr ?? '262144');
        const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
        const rawM = Number.parseFloat(getAttr(child, 'M') ?? getAttr(child, 'decades') ?? '4.5');
        const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
        const maxD = Math.log10(T);
        out[ch] = {
          type: 'log10',
          minDecade: maxD - M,
          maxDecade: maxD,
        };
      } else {
        const rawOffset = Number.parseFloat(getAttr(child, 'offset') ?? '0');
        const offset = Number.isFinite(rawOffset) ? rawOffset : 0;
        const rawDecades = Number.parseFloat(getAttr(child, 'decades') ?? getAttr(child, 'M') ?? '4.5');
        const decades = Number.isFinite(rawDecades) && rawDecades > 0 ? rawDecades : 4.5;
        out[ch] = {
          type: 'log10',
          minDecade: offset,
          maxDecade: offset + decades,
        };
      }
    }
  }
  return out;
}

interface PopulationParseContext {
  out: GateNode[];
  usedIds: Set<string>;
  pathToId: Map<string, string>;
  nameToId: Map<string, string>;
  pendingBoolNodes: Array<{ gate: BooleanGateNode; rawRefs: string[] }>;
}

function ensureUniqueGateId(baseId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let n = 2;
  while (usedIds.has(`${baseId}_${n}`)) n++;
  const unique = `${baseId}_${n}`;
  usedIds.add(unique);
  return unique;
}

function validateWspGateGraph(gates: readonly GateNode[]): void {
  const byId = new Map<string, GateNode>();
  for (const g of gates) {
    byId.set(g.id, g);
  }
  // Ensure every boolean gate has valid non-empty references pointing to existing gates
  for (const g of gates) {
    if (g.type === 'boolean') {
      if (g.refs.length === 0) {
        throw new Error(`Invalid WSP boolean gate "${g.name}" (${g.id}): missing references`);
      }
      for (const ref of g.refs) {
        if (ref === g.id) {
          throw new Error(`Cycle detected in WSP boolean gate "${g.name}" (${g.id}): self-reference`);
        }
        if (!byId.has(ref)) {
          throw new Error(
            `Invalid WSP boolean gate "${g.name}" (${g.id}): references unknown gate "${ref}"`,
          );
        }
      }
    }
  }

  // Detect any cycle across parentId + boolean refs using 3-color DFS
  const color = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const visit = (id: string) => {
    const c = color.get(id);
    if (c === 1) {
      throw new Error(`Cycle detected in WSP gate graph involving "${id}"`);
    }
    if (c === 2) return;
    color.set(id, 1);
    const g = byId.get(id);
    if (g) {
      if (g.parentId && byId.has(g.parentId)) visit(g.parentId);
      if (g.type === 'boolean') {
        for (const ref of g.refs) visit(ref);
      }
    }
    color.set(id, 2);
  };
  for (const g of gates) {
    visit(g.id);
  }
}

function collectPopulations(
  parentNode: XmlNode,
  parentGateId: string | null,
  parentPath: string,
  ctx: PopulationParseContext,
): void {
  const sub = findChild(parentNode, 'Subpopulations');
  if (!sub) return;

  for (const child of sub.children) {
    const local = child.localName;
    if (local === 'Population' || local === 'CurlyQuad') {
      const popName = getAttr(child, 'name') ?? (local === 'CurlyQuad' ? 'CurlyQuad' : 'Population');
      const curPath = parentPath ? `${parentPath}/${popName}` : popName;
      const gateWrap = findChild(child, 'Gate');
      let thisGateId: string | null = parentGateId;

      const inner = gateWrap
        ? gateWrap.children.find((c) =>
            [
              'PolygonGate',
              'RectangleGate',
              'EllipsoidGate',
              'QuadrantGate',
              'CurlyQuad',
              'BooleanGate',
            ].includes(c.localName),
          )
        : local === 'CurlyQuad'
          ? child
          : undefined;

      if (inner) {
        const wrapId = gateWrap ? getAttr(gateWrap, 'id') : getAttr(child, 'id');
        const parsed = parseGatingMlGateNode(inner, wrapId, parentGateId, popName);
        for (const g of parsed) {
          g.id = ensureUniqueGateId(g.id, ctx.usedIds);
          g.metadata = { ...g.metadata, proposedBy: 'wsp' };
          ctx.out.push(g);
          thisGateId = g.id;
          ctx.pathToId.set(curPath, g.id);
          ctx.nameToId.set(g.name, g.id);
          if (parsed.length === 1) {
            ctx.nameToId.set(popName, g.id);
          }
          if (g.type === 'boolean') {
            ctx.pendingBoolNodes.push({ gate: g, rawRefs: [...g.refs] });
          }
        }
      }

      collectPopulations(child, thisGateId, curPath, ctx);
    } else if (local === 'AndNode' || local === 'OrNode' || local === 'NotNode') {
      const op: BooleanGateNode['op'] =
        local === 'AndNode' ? 'AND' : local === 'OrNode' ? 'OR' : 'NOT';
      const popName = getAttr(child, 'name') ?? `${op} Gate`;
      const curPath = parentPath ? `${parentPath}/${popName}` : popName;
      const gateWrap = findChild(child, 'Gate');
      const baseGateId =
        getAttr(child, 'id') ??
        (gateWrap ? getAttr(gateWrap, 'id') : undefined) ??
        `wsp_${op.toLowerCase()}_${ctx.out.length + 1}`;
      const gateId = ensureUniqueGateId(baseGateId, ctx.usedIds);

      const rawRefs: string[] = [];
      const depsNode = findChild(child, 'Dependents');
      if (depsNode) {
        for (const dep of findChildren(depsNode, 'Dependent')) {
          const ref = getAttr(dep, 'ref') ?? getAttr(dep, 'name') ?? '';
          if (ref.trim()) rawRefs.push(ref.trim());
        }
      }
      // Also support nested <Gate><BooleanGate> refs if present
      if (rawRefs.length === 0 && gateWrap) {
        const innerBool = findChild(gateWrap, 'BooleanGate');
        if (innerBool) {
          const parsed = parseGatingMlGateNode(innerBool, gateId, parentGateId, popName);
          if (parsed[0] && parsed[0].type === 'boolean') {
            rawRefs.push(...parsed[0].refs);
          }
        }
      }

      const boolGate: BooleanGateNode = {
        id: gateId,
        name: popName,
        parentId: parentGateId,
        type: 'boolean',
        op,
        refs: [...rawRefs],
        coordinateSpace: 'raw',
        metadata: { proposedBy: 'wsp' },
      };
      ctx.out.push(boolGate);
      ctx.pathToId.set(curPath, gateId);
      ctx.nameToId.set(popName, gateId);
      ctx.pendingBoolNodes.push({ gate: boolGate, rawRefs });

      collectPopulations(child, gateId, curPath, ctx);
    }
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
      const ctx: PopulationParseContext = {
        out: gates,
        usedIds: new Set(),
        pathToId: new Map(),
        nameToId: new Map(),
        pendingBoolNodes: [],
      };
      collectPopulations(sampleNode, null, '', ctx);
      const idSet = new Set(gates.map((g) => g.id));
      for (const { gate, rawRefs } of ctx.pendingBoolNodes) {
        gate.refs = rawRefs.map((raw) => {
          if (idSet.has(raw)) return raw;
          const cleanPath = raw.replace(/^\/+/, '');
          const byPath = ctx.pathToId.get(cleanPath);
          if (byPath) return byPath;
          const lastSeg = cleanPath.split('/').pop() ?? cleanPath;
          const byName = ctx.nameToId.get(cleanPath) ?? ctx.nameToId.get(lastSeg);
          if (byName) return byName;
          return raw;
        });
      }
      validateWspGateGraph(gates);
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
    transforms: samples[0]?.transforms ?? Object.create(null),
  };
}
