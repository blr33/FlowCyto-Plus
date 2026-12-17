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
  const safeT = Number.isFinite(T) && T > 0 ? T : 10000;
  const safeC = Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
  return Math.asinh(safeT / (2 * safeC)) / Math.LN10;
}

export function fasinhMToCofactor(T: number, M: number): number {
  const safeT = Number.isFinite(T) && T > 0 ? T : 10000;
  const safeM = Number.isFinite(M) && M > 0 ? Math.min(M, 300) : 4.5;
  const cf = safeT / (2 * Math.sinh(safeM * Math.LN10));
  return Number.isFinite(cf) && cf > 0 ? cf : 5;
}

export function normalizeLogicleParams(
  rawT: number,
  rawW: number,
  rawM: number,
  rawA: number,
): { T: number; W: number; M: number; A: number } {
  const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
  const M = Math.max(1e-9, Math.min(150, Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5));
  const maxW = Math.max(0, M / 2 - 1e-6);
  let W: number;
  if (!Number.isFinite(rawW)) {
    W = Math.min(0.5, maxW);
  } else if (rawW < 0) {
    // FlowJo negative width-basis conversion: W = (M - log10(T / |width|)) / 2
    const converted = (M - Math.log10(T / Math.abs(rawW))) / 2;
    const minNegW = Math.min(0.05, maxW * 0.5);
    W = Math.max(minNegW, Math.min(maxW, converted));
  } else {
    W = Math.max(0, Math.min(maxW, rawW));
  }
  const minA = W === 0 ? 0 : -W;
  const maxA = Math.max(minA, Math.min(M - 2 * W, 150 - M));
  let A = Number.isFinite(rawA) ? rawA : 0;
  A = Math.max(minA, Math.min(maxA, A));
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

  const VALID_QUADRANT_REGIONS = new Set<QuadrantRegion>(['Q1', 'Q2', 'Q3', 'Q4']);

  if (local === 'PolygonGate') {
    const dims = findChildren(node, 'dimension');
    const xChannel = dims[0] ? getDimName(dims[0]) : 'FSC-A';
    const yChannel = dims[1] ? getDimName(dims[1]) : 'SSC-A';
    const vertices: Array<[number, number]> = [];
    for (const v of findChildren(node, 'vertex')) {
      const coords = findChildren(v, 'coordinate');
      if (coords.length < 2) {
        throw new Error(`Invalid PolygonGate "${rawId}": vertex missing 2 coordinates`);
      }
      const xRaw = getAttr(coords[0], 'value');
      const yRaw = getAttr(coords[1], 'value');
      if (xRaw === undefined || yRaw === undefined) {
        throw new Error(`Invalid PolygonGate "${rawId}": vertex coordinate missing value`);
      }
      const x = Number.parseFloat(xRaw);
      const y = Number.parseFloat(yRaw);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error(`Invalid PolygonGate "${rawId}": non-finite vertex coordinate (${xRaw}, ${yRaw})`);
      }
      vertices.push([x, y]);
    }
    if (vertices.length < 3) {
      throw new Error(`Invalid PolygonGate "${rawId}": expected at least 3 vertices, got ${vertices.length}`);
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
    if (dims.length === 0) {
      throw new Error(`Invalid RectangleGate "${rawId}": missing <dimension>`);
    }
    if (dims.length === 1) {
      const xChannel = getDimName(dims[0]);
      const rawMin = getAttr(dims[0], 'min');
      const rawMax = getAttr(dims[0], 'max');
      const min = rawMin !== undefined ? Number.parseFloat(rawMin) : -Infinity;
      const max = rawMax !== undefined ? Number.parseFloat(rawMax) : Infinity;
      if (Number.isNaN(min) || Number.isNaN(max)) {
        throw new Error(`Invalid RectangleGate "${rawId}": NaN bound`);
      }
      if (min > max) {
        throw new Error(`Invalid RectangleGate "${rawId}": min (${min}) > max (${max})`);
      }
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
    const rawXMin = dims[0] ? getAttr(dims[0], 'min') : undefined;
    const rawXMax = dims[0] ? getAttr(dims[0], 'max') : undefined;
    const rawYMin = dims[1] ? getAttr(dims[1], 'min') : undefined;
    const rawYMax = dims[1] ? getAttr(dims[1], 'max') : undefined;
    const xMin = rawXMin !== undefined ? Number.parseFloat(rawXMin) : -Infinity;
    const xMax = rawXMax !== undefined ? Number.parseFloat(rawXMax) : Infinity;
    const yMin = rawYMin !== undefined ? Number.parseFloat(rawYMin) : -Infinity;
    const yMax = rawYMax !== undefined ? Number.parseFloat(rawYMax) : Infinity;
    if (Number.isNaN(xMin) || Number.isNaN(xMax) || Number.isNaN(yMin) || Number.isNaN(yMax)) {
      throw new Error(`Invalid RectangleGate "${rawId}": NaN bound`);
    }
    if (xMin > xMax || yMin > yMax) {
      throw new Error(`Invalid RectangleGate "${rawId}": inverted bounds`);
    }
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
    if (dims.length < 2) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": expected 2 <dimension> elements`);
    }
    const xChannel = getDimName(dims[0]);
    const yChannel = getDimName(dims[1]);

    const meanNode = findChild(node, 'mean');
    const meanCoords = meanNode ? findChildren(meanNode, 'coordinate') : [];
    if (meanCoords.length < 2) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing <mean> coordinates`);
    }
    const cxRaw = getAttr(meanCoords[0], 'value');
    const cyRaw = getAttr(meanCoords[1], 'value');
    if (cxRaw === undefined || cyRaw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing <mean> coordinate values`);
    }
    const cx = Number.parseFloat(cxRaw);
    const cy = Number.parseFloat(cyRaw);

    const covNode = findChild(node, 'covarianceMatrix');
    const rows = covNode ? findChildren(covNode, 'row') : [];
    const r0 = rows[0] ? findChildren(rows[0], 'entry') : [];
    const r1 = rows[1] ? findChildren(rows[1], 'entry') : [];
    if (rows.length < 2 || r0.length < 2 || r1.length < 2) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing 2x2 <covarianceMatrix>`);
    }
    const c00Raw = getAttr(r0[0], 'value');
    const c01Raw = getAttr(r0[1], 'value');
    const c11Raw = getAttr(r1[1], 'value');
    if (c00Raw === undefined || c01Raw === undefined || c11Raw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing covariance matrix entry values`);
    }
    const c00 = Number.parseFloat(c00Raw);
    const c01 = Number.parseFloat(c01Raw);
    const c11 = Number.parseFloat(c11Raw);

    const distNode = findChild(node, 'distanceSquare');
    const distRaw = distNode ? getAttr(distNode, 'value') : undefined;
    if (distRaw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing <distanceSquare>`);
    }
    const distSq = Number.parseFloat(distRaw);

    if (
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(c00) ||
      !Number.isFinite(c01) ||
      !Number.isFinite(c11) ||
      !Number.isFinite(distSq)
    ) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": non-finite numeric parameter`);
    }
    if (distSq <= 0 || c00 <= 0 || c11 <= 0 || c00 * c11 - c01 * c01 <= 0) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": covariance matrix must be positive definite and distanceSquare > 0`);
    }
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

  if (local === 'QuadrantGate' || local === 'CurlyQuad') {
    // FlowJo <CurlyQuad> may contain polygon vertices instead of dividers
    if (local === 'CurlyQuad') {
      const verts = findChildren(node, 'vertex');
      if (verts.length > 0) {
        return parseGatingMlGateNode(
          { ...node, localName: 'PolygonGate' },
          overrideId,
          overrideParentId,
          overrideName,
        );
      }
    }

    const dividers = findChildren(node, 'divider');
    const divMap = new Map<string, { channel: string; value: number; axis: 0 | 1 }>();
    dividers.forEach((d, idx) => {
      const did = getAttr(d, 'id') ?? `d${idx}`;
      const fcsDim = findChild(d, 'fcs-dimension');
      const channel = fcsDim ? getAttr(fcsDim, 'name') ?? '' : getAttr(d, 'name') ?? '';
      const valNode = findChild(d, 'value');
      const valStr = valNode?.text ?? getAttr(d, 'value') ?? '';
      const value = Number.parseFloat(valStr);
      if (!Number.isFinite(value)) {
        throw new Error(`Invalid ${local} "${rawId}": non-finite divider value "${valStr}"`);
      }
      divMap.set(did, { channel, value, axis: idx === 0 ? 0 : 1 });
    });

    let xChannel: string;
    let yChannel: string;
    let cx: number;
    let cy: number;

    if (dividers.length >= 2) {
      const d0 = divMap.get(getAttr(dividers[0], 'id') ?? 'd0')!;
      const d1 = divMap.get(getAttr(dividers[1], 'id') ?? 'd1')!;
      xChannel = d0.channel || 'X';
      yChannel = d1.channel || 'Y';
      cx = d0.value;
      cy = d1.value;
    } else if (local === 'CurlyQuad') {
      // FlowJo CurlyQuad attribute / dimension style fallback
      const dims = findChildren(node, 'dimension');
      xChannel =
        (dims[0] ? getDimName(dims[0]) : undefined) ??
        getAttr(node, 'xAxisName') ??
        getAttr(node, 'xChannel') ??
        '';
      yChannel =
        (dims[1] ? getDimName(dims[1]) : undefined) ??
        getAttr(node, 'yAxisName') ??
        getAttr(node, 'yChannel') ??
        '';
      const cxRaw =
        getAttr(node, 'x') ??
        getAttr(node, 'cx') ??
        getAttr(node, 'xPosition') ??
        (dims[0] ? getAttr(dims[0], 'min') ?? getAttr(dims[0], 'max') : undefined);
      const cyRaw =
        getAttr(node, 'y') ??
        getAttr(node, 'cy') ??
        getAttr(node, 'yPosition') ??
        (dims[1] ? getAttr(dims[1], 'min') ?? getAttr(dims[1], 'max') : undefined);
      cx = cxRaw !== undefined ? Number.parseFloat(cxRaw) : NaN;
      cy = cyRaw !== undefined ? Number.parseFloat(cyRaw) : NaN;
      if (!xChannel || !yChannel || !Number.isFinite(cx) || !Number.isFinite(cy)) {
        throw new Error(`Invalid CurlyQuad "${rawId}": missing channels or finite center coordinates`);
      }
    } else {
      throw new Error(`Invalid QuadrantGate "${rawId}": expected at least 2 <divider> elements`);
    }

    const quads = findChildren(node, 'Quadrant');
    if (quads.length === 0) {
      const explicitRegion = getAttr(node, 'region') ?? getAttr(node, 'quadrant');
      if (explicitRegion !== undefined && !VALID_QUADRANT_REGIONS.has(explicitRegion as QuadrantRegion)) {
        throw new Error(`Invalid ${local} "${rawId}": invalid quadrant region "${explicitRegion}"`);
      }
      const region: QuadrantRegion = (explicitRegion as QuadrantRegion | undefined) ?? 'Q2';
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
          region,
          color: customColor,
          coordinateSpace,
          metadata: baseMeta,
        },
      ];
    }

    const seenQids = new Set<string>();
    return quads.map((q, qIdx) => {
      const explicitRegion = getAttr(q, 'region');
      if (explicitRegion !== undefined && !VALID_QUADRANT_REGIONS.has(explicitRegion as QuadrantRegion)) {
        throw new Error(`Invalid ${local} "${rawId}": invalid quadrant region "${explicitRegion}"`);
      }
      let region: QuadrantRegion = (explicitRegion as QuadrantRegion | undefined) ?? 'Q2';
      if (!explicitRegion) {
        let xHi = true;
        let yHi = true;
        for (const p of findChildren(q, 'position')) {
          const ref = getAttr(p, 'divider_ref') ?? '';
          const locStr = getAttr(p, 'location');
          if (locStr === undefined) {
            throw new Error(`Invalid ${local} "${rawId}": quadrant position missing location`);
          }
          const loc = Number.parseFloat(locStr);
          if (!Number.isFinite(loc)) {
            throw new Error(`Invalid ${local} "${rawId}": non-finite quadrant position "${locStr}"`);
          }
          const info = divMap.get(ref);
          if (info?.axis === 0) xHi = loc >= info.value;
          if (info?.axis === 1) yHi = loc >= info.value;
        }
        region = xHi ? (yHi ? 'Q2' : 'Q3') : yHi ? 'Q1' : 'Q4';
      }
      const qAttrId = getAttr(q, 'id');
      let qid =
        quads.length === 1
          ? (overrideId ?? qAttrId ?? rawId)
          : (qAttrId ?? `${overrideId ?? rawId}_${region}`);
      if (seenQids.has(qid)) {
        qid = `${qid}_${region}_${qIdx + 1}`;
      }
      seenQids.add(qid);
      const qName =
        quads.length === 1
          ? (overrideName ?? customName ?? qid)
          : overrideName
            ? `${overrideName} (${region})`
            : (qAttrId ?? `${customName ?? rawId} (${region})`);
      const g: QuadrantGateNode = {
        id: qid,
        name: qName,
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
    if (!opNode) {
      throw new Error(`Invalid BooleanGate "${rawId}": missing <and>, <or>, or <not> element`);
    }
    const op: BooleanGateNode['op'] = andNode ? 'AND' : orNode ? 'OR' : 'NOT';
    const refs = findChildren(opNode, 'gateReference')
      .map((r) => getAttr(r, 'ref') ?? '')
      .filter((r) => r.length > 0);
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
  const transforms: Record<string, TransformSpec> = Object.create(null);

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
        const rawT = Number.parseFloat(getAttr(fasinh, 'T') ?? '10000');
        const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 10000;
        const rawM = Number.parseFloat(getAttr(fasinh, 'M') ?? '4.5');
        const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
        const rawA = Number.parseFloat(getAttr(fasinh, 'A') ?? '0');
        const A = Number.isFinite(rawA) ? rawA : 0;
        const explicitCf = getAttr(fasinh, 'cofactor');
        let cofactor: number;
        if (explicitCf !== undefined) {
          const rawCf = Number.parseFloat(explicitCf);
          cofactor = Number.isFinite(rawCf) && rawCf > 0 ? rawCf : 5;
        } else {
          cofactor = fasinhMToCofactor(T, M);
        }
        transforms[id] = {
          type: 'arcsinh',
          cofactor: Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5,
          min: A,
          max: T,
        };
      } else if (flin) {
        const rawMin = Number.parseFloat(getAttr(flin, 'A') ?? '0');
        const rawMax = Number.parseFloat(getAttr(flin, 'T') ?? '262144');
        const min = Number.isFinite(rawMin) ? rawMin : 0;
        const max = Number.isFinite(rawMax) && rawMax > min ? rawMax : Math.max(min + 1, 262144);
        transforms[id] = {
          type: 'linear',
          min,
          max,
        };
      } else if (flog) {
        const rawT = Number.parseFloat(getAttr(flog, 'T') ?? '262144');
        const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
        const rawM = Number.parseFloat(getAttr(flog, 'M') ?? '4.5');
        const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
        const maxD = Math.log10(T);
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
