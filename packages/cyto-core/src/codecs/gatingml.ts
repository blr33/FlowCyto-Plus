import type {
  BooleanGateNode,
  EllipseGateNode,
  GateCoordinateSpace,
  GateNode,
  PolygonGateNode,
  QuadrantGateNode,
  QuadrantRegion,
  RangeGateNode,
  RectangleGateNode,
  TransformSpec,
} from '../types.js';
import {
  escapeXml,
  findChild,
  findChildren,
  getAttr,
  parseXml,
  type XmlNode,
} from './xml.js';

export interface GatingMlDocument {
  gates: GateNode[];
  transforms: Record<string, TransformSpec>;
}

/** Convert (rx, ry, angleRad) to 2x2 symmetric covariance matrix [[c00, c01], [c10, c11]] */
export function ellipseToCovariance(
  rx: number,
  ry: number,
  angleRad: number,
): [[number, number], [number, number]] {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const c00 = cos * cos * rx2 + sin * sin * ry2;
  const c11 = sin * sin * rx2 + cos * cos * ry2;
  const c01 = cos * sin * (rx2 - ry2);
  return [
    [c00, c01],
    [c01, c11],
  ];
}

/** Decompose 2x2 symmetric positive-definite covariance matrix (scaled by distanceSquare) into (rx, ry, angleRad) */
export function covarianceToEllipse(
  c00: number,
  c01: number,
  c11: number,
  distanceSquare = 1,
): { rx: number; ry: number; angleRad: number } {
  const trace = c00 + c11;
  const diff = c00 - c11;
  const disc = Math.sqrt(Math.max(0, diff * diff + 4 * c01 * c01));
  const lam1 = Math.max(1e-12, 0.5 * (trace + disc) * distanceSquare);
  const lam2 = Math.max(1e-12, 0.5 * (trace - disc) * distanceSquare);
  const angleRad = 0.5 * Math.atan2(2 * c01, diff);
  return {
    rx: Math.sqrt(lam1),
    ry: Math.sqrt(lam2),
    angleRad,
  };
}

export function fasinhCofactorToM(T: number, cofactor: number): number {
  const safeT = T > 0 ? T : 10000;
  const safeC = cofactor > 0 ? cofactor : 5;
  return Math.asinh(safeT / (2 * safeC)) / Math.LN10;
}

export function fasinhMToCofactor(T: number, M: number): number {
  const safeT = T > 0 ? T : 10000;
  const safeM = M > 0 ? M : 4.5;
  return safeT / (2 * Math.sinh(safeM * Math.LN10));
}

export function normalizeLogicleParams(
  rawT: number,
  rawW: number,
  rawM: number,
  rawA: number,
): { T: number; W: number; M: number; A: number } {
  const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
  const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
  const maxW = Math.max(0.05, M / 2 - 0.05);
  let W: number;
  if (!Number.isFinite(rawW)) {
    W = Math.min(0.5, maxW);
  } else if (rawW < 0) {
    // FlowJo negative width-basis conversion: W = (M - log10(T / |width|)) / 2
    const converted = (M - Math.log10(T / Math.abs(rawW))) / 2;
    W = Math.max(0.05, Math.min(maxW, converted));
  } else {
    W = Math.max(0, Math.min(M / 2 - 1e-6, rawW));
  }
  let A = Number.isFinite(rawA) ? rawA : 0;
  A = Math.max(-W, Math.min(M - 2 * W, A));
  return { T, W, M, A };
}

function serializeTransformElement(id: string, spec: TransformSpec): string {
  const eId = escapeXml(id);
  switch (spec.type) {
    case 'logicle':
      return `    <transforms:transformation transforms:id="${eId}">
      <transforms:logicle transforms:T="${spec.T}" transforms:W="${spec.W}" transforms:M="${spec.M}" transforms:A="${spec.A}"/>
    </transforms:transformation>`;
    case 'arcsinh': {
      const T = spec.max ?? 10000;
      const M = fasinhCofactorToM(T, spec.cofactor);
      return `    <transforms:transformation transforms:id="${eId}">
      <transforms:fasinh transforms:T="${T}" transforms:M="${M}" transforms:A="${spec.min ?? 0}"/>
    </transforms:transformation>`;
    }
    case 'linear':
      return `    <transforms:transformation transforms:id="${eId}">
      <transforms:flin transforms:T="${spec.max ?? 262144}" transforms:A="${spec.min ?? 0}"/>
    </transforms:transformation>`;
    case 'log10':
      return `    <transforms:transformation transforms:id="${eId}">
      <transforms:flog transforms:T="${Math.pow(10, spec.maxDecade ?? 5.5)}" transforms:M="${(spec.maxDecade ?? 5.5) - (spec.minDecade ?? 0)}"/>
    </transforms:transformation>`;
  }
}

export function serializeGatingMlGate(gate: GateNode, indent = '  '): string {
  const id = escapeXml(gate.id);
  const parentAttr = gate.parentId ? ` gating:parent_id="${escapeXml(gate.parentId)}"` : '';
  const spaceAttr = ` data-type:coordinateSpace="${escapeXml(gate.coordinateSpace ?? 'display')}"`;
  const minAttr = (v: number): string => (Number.isFinite(v) ? ` gating:min="${v}"` : '');
  const maxAttr = (v: number): string => (Number.isFinite(v) ? ` gating:max="${v}"` : '');
  const nameCustom = `${indent}  <data-type:custom_info><flowcyto:name>${escapeXml(gate.name)}</flowcyto:name>${
    gate.color ? `<flowcyto:color>${escapeXml(gate.color)}</flowcyto:color>` : ''
  }</data-type:custom_info>`;

  switch (gate.type) {
    case 'polygon': {
      const verts = gate.vertices
        .map(
          ([x, y]) =>
            `${indent}  <gating:vertex><gating:coordinate data-type:value="${x}"/><gating:coordinate data-type:value="${y}"/></gating:vertex>`,
        )
        .join('\n');
      return `${indent}<gating:PolygonGate gating:id="${id}"${parentAttr}${spaceAttr}>
${nameCustom}
${indent}  <gating:dimension><data-type:fcs-dimension data-type:name="${escapeXml(gate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension><data-type:fcs-dimension data-type:name="${escapeXml(gate.yChannel)}"/></gating:dimension>
${verts}
${indent}</gating:PolygonGate>`;
    }
    case 'rectangle':
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}${spaceAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(gate.xMin)}${maxAttr(gate.xMax)}><data-type:fcs-dimension data-type:name="${escapeXml(gate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${minAttr(gate.yMin)}${maxAttr(gate.yMax)}><data-type:fcs-dimension data-type:name="${escapeXml(gate.yChannel)}"/></gating:dimension>
${indent}</gating:RectangleGate>`;
    case 'range':
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}${spaceAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(gate.min)}${maxAttr(gate.max)}><data-type:fcs-dimension data-type:name="${escapeXml(gate.xChannel)}"/></gating:dimension>
${indent}</gating:RectangleGate>`;
    case 'ellipse': {
      const [[c00, c01], [c10, c11]] = ellipseToCovariance(gate.rx, gate.ry, gate.angleRad);
      return `${indent}<gating:EllipsoidGate gating:id="${id}"${parentAttr}${spaceAttr}>
${nameCustom}
${indent}  <gating:dimension><data-type:fcs-dimension data-type:name="${escapeXml(gate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension><data-type:fcs-dimension data-type:name="${escapeXml(gate.yChannel)}"/></gating:dimension>
${indent}  <gating:mean><gating:coordinate data-type:value="${gate.cx}"/><gating:coordinate data-type:value="${gate.cy}"/></gating:mean>
${indent}  <gating:covarianceMatrix>
${indent}    <gating:row><gating:entry data-type:value="${c00}"/><gating:entry data-type:value="${c01}"/></gating:row>
${indent}    <gating:row><gating:entry data-type:value="${c10}"/><gating:entry data-type:value="${c11}"/></gating:row>
${indent}  </gating:covarianceMatrix>
${indent}  <gating:distanceSquare data-type:value="1"/>
${indent}</gating:EllipsoidGate>`;
    }
    case 'quadrant': {
      const regionId = `${gate.id}`;
      // Map Q1(-/+), Q2(+/+), Q3(+/-), Q4(-/-) to Gating-ML QuadrantGate divider position
      const xPos = gate.region === 'Q2' || gate.region === 'Q3' ? gate.cx + 1 : gate.cx - 1;
      const yPos = gate.region === 'Q1' || gate.region === 'Q2' ? gate.cy + 1 : gate.cy - 1;
      return `${indent}<gating:QuadrantGate gating:id="${id}_qg"${parentAttr}${spaceAttr}>
${nameCustom}
${indent}  <gating:divider gating:id="${id}_dx"><data-type:fcs-dimension data-type:name="${escapeXml(gate.xChannel)}"/><gating:value>${gate.cx}</gating:value></gating:divider>
${indent}  <gating:divider gating:id="${id}_dy"><data-type:fcs-dimension data-type:name="${escapeXml(gate.yChannel)}"/><gating:value>${gate.cy}</gating:value></gating:divider>
${indent}  <gating:Quadrant gating:id="${escapeXml(regionId)}" data-type:region="${gate.region}">
${indent}    <gating:position gating:divider_ref="${id}_dx" gating:location="${xPos}"/>
${indent}    <gating:position gating:divider_ref="${id}_dy" gating:location="${yPos}"/>
${indent}  </gating:Quadrant>
${indent}</gating:QuadrantGate>`;
    }
    case 'boolean': {
      const opTag = gate.op === 'AND' ? 'and' : gate.op === 'OR' ? 'or' : 'not';
      const refs = gate.refs
        .map((r) => `${indent}    <gating:gateReference gating:ref="${escapeXml(r)}"/>`)
        .join('\n');
      return `${indent}<gating:BooleanGate gating:id="${id}"${parentAttr}${spaceAttr}>
${nameCustom}
${indent}  <gating:${opTag}>
${refs}
${indent}  </gating:${opTag}>
${indent}</gating:BooleanGate>`;
    }
  }
}

/**
 * Serialize gates and optional transforms into a standards-compliant Gating-ML 2.0 XML string.
 */
export function writeGatingMl(
  gates: readonly GateNode[],
  transforms: Record<string, TransformSpec> = {},
): string {
  const transformEntries = Object.entries(transforms);
  const transformBlock =
    transformEntries.length > 0
      ? `  <transforms:transformations>\n${transformEntries
          .map(([k, v]) => serializeTransformElement(k, v))
          .join('\n')}\n  </transforms:transformations>\n`
      : '';

  const gateBlocks = gates.map((g) => serializeGatingMlGate(g, '  ')).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:flowcyto="https://flowcyto.org/ns/1.0">
${transformBlock}${gateBlocks}
</gating:Gating-ML>
`;
}

export function parseGatingMlGateNode(
  node: XmlNode,
  overrideId?: string,
  overrideParentId?: string | null,
  overrideName?: string,
): GateNode[] {
  const local = node.localName;
  const rawId = overrideId ?? getAttr(node, 'id') ?? `gate_${Math.random().toString(36).slice(2, 8)}`;
  const parentId =
    overrideParentId !== undefined
      ? overrideParentId
      : getAttr(node, 'parent_id') ?? null;
  const rawSpace = getAttr(node, 'coordinateSpace');
  // Standard Gating-ML 2.0 & FlowJo .wsp gates without explicit FlowCyto display tag are in raw FCS coordinates
  const coordinateSpace: GateCoordinateSpace =
    rawSpace === 'display' || rawSpace === 'raw' ? rawSpace : 'raw';

  const customInfo = findChild(node, 'custom_info');
  const customName = customInfo ? findChild(customInfo, 'name')?.text : undefined;
  const customColor = customInfo ? findChild(customInfo, 'color')?.text : undefined;
  const name = overrideName ?? customName ?? rawId;

  const getDimName = (dimNode: XmlNode): string => {
    const fcsDim = findChild(dimNode, 'fcs-dimension');
    if (fcsDim) return getAttr(fcsDim, 'name') ?? '';
    const newDim = findChild(dimNode, 'new-dimension');
    if (newDim) return getAttr(newDim, 'name') ?? '';
    return getAttr(dimNode, 'name') ?? '';
  };

  const baseMeta = { proposedBy: 'gatingml' as const };

  if (local === 'PolygonGate') {
    const dims = findChildren(node, 'dimension');
    const xChannel = dims[0] ? getDimName(dims[0]) : 'FSC-A';
    const yChannel = dims[1] ? getDimName(dims[1]) : 'SSC-A';
    const vertices: Array<[number, number]> = [];
    for (const v of findChildren(node, 'vertex')) {
      const coords = findChildren(v, 'coordinate');
      if (coords.length >= 2) {
        const x = Number.parseFloat(getAttr(coords[0], 'value') ?? '0');
        const y = Number.parseFloat(getAttr(coords[1], 'value') ?? '0');
        vertices.push([x, y]);
      }
    }
    const g: PolygonGateNode = {
      id: rawId,
      name,
      parentId,
      type: 'polygon',
      xChannel,
      yChannel,
      vertices,
      color: customColor,
      coordinateSpace,
      metadata: baseMeta,
    };
    return [g];
  }

  if (local === 'RectangleGate') {
    const dims = findChildren(node, 'dimension');
    if (dims.length === 1) {
      const xChannel = getDimName(dims[0]);
      const min = Number.parseFloat(getAttr(dims[0], 'min') ?? '-Infinity');
      const max = Number.parseFloat(getAttr(dims[0], 'max') ?? 'Infinity');
      const g: RangeGateNode = {
        id: rawId,
        name,
        parentId,
        type: 'range',
        xChannel,
        min,
        max,
        color: customColor,
        coordinateSpace,
        metadata: baseMeta,
      };
      return [g];
    }
    const xChannel = dims[0] ? getDimName(dims[0]) : 'FSC-A';
    const yChannel = dims[1] ? getDimName(dims[1]) : 'SSC-A';
    const defaultMin = coordinateSpace === 'raw' ? -Infinity : 0;
    const defaultMax = coordinateSpace === 'raw' ? Infinity : 1;
    const rawXMin = dims[0] ? getAttr(dims[0], 'min') : undefined;
    const rawXMax = dims[0] ? getAttr(dims[0], 'max') : undefined;
    const rawYMin = dims[1] ? getAttr(dims[1], 'min') : undefined;
    const rawYMax = dims[1] ? getAttr(dims[1], 'max') : undefined;
    const xMin = rawXMin !== undefined ? Number.parseFloat(rawXMin) : defaultMin;
    const xMax = rawXMax !== undefined ? Number.parseFloat(rawXMax) : defaultMax;
    const yMin = rawYMin !== undefined ? Number.parseFloat(rawYMin) : defaultMin;
    const yMax = rawYMax !== undefined ? Number.parseFloat(rawYMax) : defaultMax;
    const g: RectangleGateNode = {
      id: rawId,
      name,
      parentId,
      type: 'rectangle',
      xChannel,
      yChannel,
      xMin,
      xMax,
      yMin,
      yMax,
      color: customColor,
      coordinateSpace,
      metadata: baseMeta,
    };
    return [g];
  }

  if (local === 'EllipsoidGate') {
    const dims = findChildren(node, 'dimension');
    const xChannel = dims[0] ? getDimName(dims[0]) : 'FSC-A';
    const yChannel = dims[1] ? getDimName(dims[1]) : 'SSC-A';

    const meanNode = findChild(node, 'mean');
    const meanCoords = meanNode ? findChildren(meanNode, 'coordinate') : [];
    const cx = Number.parseFloat(getAttr(meanCoords[0] ?? node, 'value') ?? '0');
    const cy = Number.parseFloat(getAttr(meanCoords[1] ?? node, 'value') ?? '0');

    const covNode = findChild(node, 'covarianceMatrix');
    const rows = covNode ? findChildren(covNode, 'row') : [];
    const r0 = rows[0] ? findChildren(rows[0], 'entry') : [];
    const r1 = rows[1] ? findChildren(rows[1], 'entry') : [];
    const c00 = Number.parseFloat(getAttr(r0[0] ?? node, 'value') ?? '1');
    const c01 = Number.parseFloat(getAttr(r0[1] ?? node, 'value') ?? '0');
    const c11 = Number.parseFloat(getAttr(r1[1] ?? node, 'value') ?? '1');

    const distNode = findChild(node, 'distanceSquare');
    const distSq = Number.parseFloat(getAttr(distNode ?? node, 'value') ?? '1') || 1;
    const { rx, ry, angleRad } = covarianceToEllipse(c00, c01, c11, distSq);

    const g: EllipseGateNode = {
      id: rawId,
      name,
      parentId,
      type: 'ellipse',
      xChannel,
      yChannel,
      cx,
      cy,
      rx,
      ry,
      angleRad,
      color: customColor,
      coordinateSpace,
      metadata: baseMeta,
    };
    return [g];
  }

  if (local === 'QuadrantGate') {
    const dividers = findChildren(node, 'divider');
    const divMap = new Map<string, { channel: string; value: number; axis: 0 | 1 }>();
    dividers.forEach((d, idx) => {
      const did = getAttr(d, 'id') ?? `d${idx}`;
      const fcsDim = findChild(d, 'fcs-dimension');
      const channel = fcsDim ? getAttr(fcsDim, 'name') ?? '' : '';
      const valNode = findChild(d, 'value');
      const value = Number.parseFloat(valNode?.text ?? '0');
      divMap.set(did, { channel, value, axis: idx === 0 ? 0 : 1 });
    });

    const d0 = dividers[0] ? divMap.get(getAttr(dividers[0], 'id') ?? 'd0') : undefined;
    const d1 = dividers[1] ? divMap.get(getAttr(dividers[1], 'id') ?? 'd1') : undefined;
    const xChannel = d0?.channel ?? 'X';
    const yChannel = d1?.channel ?? 'Y';
    const cx = d0?.value ?? 0;
    const cy = d1?.value ?? 0;

    const quads = findChildren(node, 'Quadrant');
    if (quads.length === 0) {
      return [
        {
          id: rawId,
          name,
          parentId,
          type: 'quadrant',
          xChannel,
          yChannel,
          cx,
          cy,
          region: 'Q2',
          color: customColor,
          coordinateSpace,
          metadata: baseMeta,
        },
      ];
    }

    return quads.map((q) => {
      const qid = overrideId ?? getAttr(q, 'id') ?? rawId;
      const explicitRegion = getAttr(q, 'region') as QuadrantRegion | undefined;
      let region: QuadrantRegion = explicitRegion ?? 'Q2';
      if (!explicitRegion) {
        let xHi = true;
        let yHi = true;
        for (const p of findChildren(q, 'position')) {
          const ref = getAttr(p, 'divider_ref') ?? '';
          const loc = Number.parseFloat(getAttr(p, 'location') ?? '0');
          const info = divMap.get(ref);
          if (info?.axis === 0) xHi = loc >= info.value;
          if (info?.axis === 1) yHi = loc >= info.value;
        }
        region = xHi ? (yHi ? 'Q2' : 'Q3') : yHi ? 'Q1' : 'Q4';
      }
      const g: QuadrantGateNode = {
        id: qid,
        name: overrideName ?? customName ?? qid,
        parentId,
        type: 'quadrant',
        xChannel,
        yChannel,
        cx,
        cy,
        region,
        color: customColor,
        coordinateSpace,
        metadata: baseMeta,
      };
      return g;
    });
  }

  if (local === 'BooleanGate') {
    const andNode = findChild(node, 'and');
    const orNode = findChild(node, 'or');
    const notNode = findChild(node, 'not');
    const opNode = andNode ?? orNode ?? notNode;
    const op: BooleanGateNode['op'] = andNode ? 'AND' : orNode ? 'OR' : 'NOT';
    const refs = opNode
      ? findChildren(opNode, 'gateReference')
          .map((r) => getAttr(r, 'ref') ?? '')
          .filter((r) => r.length > 0)
      : [];
    const g: BooleanGateNode = {
      id: rawId,
      name,
      parentId,
      type: 'boolean',
      op,
      refs,
      color: customColor,
      coordinateSpace,
      metadata: baseMeta,
    };
    return [g];
  }

  return [];
}

/**
 * Parse a Gating-ML 2.0 XML document into GateNode[] and TransformSpec map.
 */
export function parseGatingMl(xml: string): GatingMlDocument {
  const root = parseXml(xml);
  const gates: GateNode[] = [];
  const transforms: Record<string, TransformSpec> = {};

  const txBlock = findChild(root, 'transformations');
  if (txBlock) {
    for (const tx of findChildren(txBlock, 'transformation')) {
      const id = getAttr(tx, 'id') ?? '';
      if (!id) continue;
      const logicle = findChild(tx, 'logicle') ?? findChild(tx, 'biex');
      const fasinh = findChild(tx, 'fasinh');
      const flin = findChild(tx, 'flin');
      const flog = findChild(tx, 'flog');
      if (logicle) {
        const norm = normalizeLogicleParams(
          Number.parseFloat(getAttr(logicle, 'T') ?? getAttr(logicle, 'maxRange') ?? '262144'),
          Number.parseFloat(getAttr(logicle, 'W') ?? getAttr(logicle, 'width') ?? '0.5'),
          Number.parseFloat(getAttr(logicle, 'M') ?? getAttr(logicle, 'pos') ?? '4.5'),
          Number.parseFloat(getAttr(logicle, 'A') ?? getAttr(logicle, 'neg') ?? '0'),
        );
        transforms[id] = {
          type: 'logicle',
          ...norm,
        };
      } else if (fasinh) {
        const T = Number.parseFloat(getAttr(fasinh, 'T') ?? '10000');
        const M = Number.parseFloat(getAttr(fasinh, 'M') ?? '4.5');
        const A = Number.parseFloat(getAttr(fasinh, 'A') ?? '0');
        const explicitCf = getAttr(fasinh, 'cofactor');
        transforms[id] = {
          type: 'arcsinh',
          cofactor:
            explicitCf !== undefined
              ? Number.parseFloat(explicitCf)
              : fasinhMToCofactor(T, M),
          min: A,
          max: T,
        };
      } else if (flin) {
        transforms[id] = {
          type: 'linear',
          min: Number.parseFloat(getAttr(flin, 'A') ?? '0'),
          max: Number.parseFloat(getAttr(flin, 'T') ?? '262144'),
        };
      } else if (flog) {
        const T = Number.parseFloat(getAttr(flog, 'T') ?? '262144');
        const M = Number.parseFloat(getAttr(flog, 'M') ?? '4.5');
        const maxD = Math.log10(Math.max(1, T));
        transforms[id] = {
          type: 'log10',
          minDecade: maxD - M,
          maxDecade: maxD,
        };
      }
    }
  }

  for (const child of root.children) {
    if (
      child.localName === 'PolygonGate' ||
      child.localName === 'RectangleGate' ||
      child.localName === 'EllipsoidGate' ||
      child.localName === 'QuadrantGate' ||
      child.localName === 'BooleanGate'
    ) {
      gates.push(...parseGatingMlGateNode(child));
    }
  }

  return { gates, transforms };
}
