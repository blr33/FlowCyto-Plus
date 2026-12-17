import type { AxisTick, ChannelMeta, TransformSpec } from './types.js';

const LN10 = Math.LN10;

export interface LogicleParams {
  T: number;
  W: number;
  M: number;
  A: number;
}

export const DEFAULT_LOGICLE_PARAMS: LogicleParams = {
  T: 262144,
  W: 0.5,
  M: 4.5,
  A: 0,
};

/**
 * Exact Parks/Roederer/Moore (2006 / 2012) Logicle (Biexponential) Scale.
 *
 * Uses the cancellation-free expm1-centered formulation around x1 = (A + W)/(M + A),
 * with exact Newton/bracketed solver for parameter d and Halley cubic-convergence
 * forward solver achieving < 1e-12 roundtrip accuracy across negative, zero, and positive decades.
 */
export class LogicleScale {
  readonly T: number;
  readonly W: number;
  readonly M: number;
  readonly A: number;

  readonly w: number;
  readonly x2: number;
  readonly x1: number;
  readonly x0: number;
  readonly b: number;
  readonly d: number;
  readonly a: number;
  readonly c: number;
  readonly f: number;
  /** Centered positive exponential coefficient p = a * exp(b * x1) */
  private readonly p: number;
  /** Centered negative exponential coefficient q = c * exp(-d * x1) */
  private readonly q: number;
  /** Slope at zero S'(x1) = p*b + q*d */
  private readonly slopeAtZero: number;

  constructor(params: Partial<LogicleParams> = {}) {
    const T = params.T ?? DEFAULT_LOGICLE_PARAMS.T;
    const W = params.W ?? DEFAULT_LOGICLE_PARAMS.W;
    const M = params.M ?? DEFAULT_LOGICLE_PARAMS.M;
    const A = params.A ?? DEFAULT_LOGICLE_PARAMS.A;

    if (!Number.isFinite(T) || !(T > 0)) {
      throw new Error(`Logicle T must be finite and > 0, got ${T}`);
    }
    if (!Number.isFinite(M) || !(M > 0)) {
      throw new Error(`Logicle M must be finite and > 0, got ${M}`);
    }
    if (!Number.isFinite(W) || W < 0) {
      throw new Error(`Logicle W must be finite and >= 0, got ${W}`);
    }
    if (!Number.isFinite(A)) {
      throw new Error(`Logicle A must be finite, got ${A}`);
    }
    if (!(2 * W < M)) {
      throw new Error(`Logicle 2*W (${2 * W}) must be < M (${M})`);
    }
    if (A < -W || A > M - 2 * W) {
      throw new Error(`Logicle A (${A}) must be in [-W, M - 2*W] = [${-W}, ${M - 2 * W}]`);
    }
    const bVal = (M + A) * LN10;
    if (!Number.isFinite(bVal) || bVal > 350) {
      throw new Error(
        `Logicle M + A (${M + A}) is too large and would overflow floating-point exponentials`,
      );
    }

    this.T = T;
    this.W = W;
    this.M = M;
    this.A = A;

    this.w = W / (M + A);
    this.x2 = A / (M + A);
    this.x1 = this.x2 + this.w;
    this.x0 = this.x2 + 2 * this.w;
    this.b = (M + A) * LN10;
    this.d = LogicleScale.solveD(this.b, this.w);

    const c_a = Math.exp(this.x0 * (this.b + this.d));
    const mf_a = Math.exp(this.b * this.x1) - c_a / Math.exp(this.d * this.x1);
    this.a = T / (Math.exp(this.b) - mf_a - c_a / Math.exp(this.d));
    this.c = c_a * this.a;
    this.f = -mf_a * this.a;

    this.p = this.a * Math.exp(this.b * this.x1);
    this.q = this.c * Math.exp(-this.d * this.x1);
    this.slopeAtZero = this.p * this.b + this.q * this.d;

    if (
      !Number.isFinite(this.a) ||
      !Number.isFinite(this.c) ||
      !Number.isFinite(this.p) ||
      !Number.isFinite(this.q) ||
      !Number.isFinite(this.slopeAtZero) ||
      !(this.slopeAtZero > 0)
    ) {
      throw new Error(
        `Logicle parameters (T=${T}, W=${W}, M=${M}, A=${A}) produced non-finite or degenerate scale coefficients`,
      );
    }
  }

  /**
   * Solve 2*(ln(d) - ln(b)) + w*(b + d) = 0 for d in (0, b]
   * using safeguarded Newton-Raphson (Moore & Parks 2012).
   */
  private static solveD(b: number, w: number): number {
    if (w === 0) return b;
    let lo = 1e-15;
    let hi = b;
    // Initial guess from asymptotic approximation d ≈ b * exp(-w * b / 2)
    let d = Math.min(hi * 0.999, Math.max(lo * 10, b * Math.exp(-0.5 * w * b)));
    const lnB = Math.log(b);

    for (let iter = 0; iter < 64; iter++) {
      const fVal = 2 * (Math.log(d) - lnB) + w * (b + d);
      if (fVal < 0) {
        lo = d;
      } else {
        hi = d;
      }
      if (Math.abs(fVal) < 1e-15 || hi - lo <= 1e-15 * d) {
        return d;
      }
      const df = 2 / d + w;
      const next = d - fVal / df;
      if (next > lo && next < hi) {
        d = next;
      } else {
        d = 0.5 * (lo + hi);
      }
    }
    return d;
  }

  /**
   * Exact inverse transform: display scale y -> data value x.
   * Uses expm1 centered at x1 to eliminate cancellation near zero.
   */
  inverse(y: number): number {
    if (Number.isNaN(y)) return Number.NaN;
    const u = y - this.x1;
    if (u === 0) return 0;
    return this.p * Math.expm1(this.b * u) - this.q * Math.expm1(-this.d * u);
  }

  /**
   * Exact forward transform: data value x -> display scale y in ~[0, 1].
   * Uses Halley's method (cubic convergence) on the strictly monotonic expm1 form.
   */
  scale(x: number): number {
    if (Number.isNaN(x)) return Number.NaN;
    if (x === 0) return this.x1;
    if (!Number.isFinite(x)) return x > 0 ? 1 : 0;

    const { p, q, b, d, slopeAtZero } = this;
    const maxU = 600 / b;
    const minU = d > 0 ? -600 / d : -maxU;

    // Smooth initial guess for u = y - x1
    let u: number;
    const linearU = x / slopeAtZero;
    if (Math.abs(linearU) < 0.05) {
      u = linearU;
    } else if (x > 0) {
      u = Math.log1p(x / p) / b;
    } else {
      u = -Math.log1p(-x / q) / d;
    }
    if (u > maxU) u = maxU;
    if (u < minU) u = minU;

    // Halley's iteration with bracket safeguard
    let lo = -Infinity;
    let hi = Infinity;
    const tol = 1e-14;

    for (let iter = 0; iter < 40; iter++) {
      const eb = Math.exp(b * u);
      const ed = Math.exp(-d * u);
      const fx = p * Math.expm1(b * u) - q * Math.expm1(-d * u) - x;

      if (fx < 0) {
        lo = Math.max(lo, u);
      } else if (fx > 0) {
        hi = Math.min(hi, u);
      } else {
        return this.x1 + u;
      }

      const f1 = p * b * eb + q * d * ed;
      const f2 = p * b * b * eb - q * d * d * ed;
      const denom = f1 - (0.5 * fx * f2) / f1;
      let step = denom !== 0 && Number.isFinite(denom) ? fx / denom : fx / f1;
      let nextU = u - step;

      if (!(nextU > lo && nextU < hi)) {
        if (Number.isFinite(lo) && Number.isFinite(hi)) {
          nextU = 0.5 * (lo + hi);
        } else {
          // Pure damped Newton step
          step = fx / f1;
          nextU = u - Math.max(-2, Math.min(2, step));
        }
      }

      if (nextU > maxU) nextU = maxU;
      if (nextU < minU) nextU = minU;

      const relChange = Math.abs(nextU - u);
      u = nextU;
      if (relChange <= tol * (1 + Math.abs(u)) && Math.abs(fx) <= 1e-11 * (1 + Math.abs(x))) {
        break;
      }
    }

    return this.x1 + u;
  }
}

const logicleCache = new Map<string, LogicleScale>();

export function getLogicleScale(params: Partial<LogicleParams> = {}): LogicleScale {
  const T = params.T ?? DEFAULT_LOGICLE_PARAMS.T;
  const W = params.W ?? DEFAULT_LOGICLE_PARAMS.W;
  const M = params.M ?? DEFAULT_LOGICLE_PARAMS.M;
  const A = params.A ?? DEFAULT_LOGICLE_PARAMS.A;
  const key = `${T}:${W}:${M}:${A}`;
  let cached = logicleCache.get(key);
  if (!cached) {
    cached = new LogicleScale({ T, W, M, A });
    if (logicleCache.size > 128) logicleCache.clear();
    logicleCache.set(key, cached);
  }
  return cached;
}

function safeArcsinhCofactor(cofactor: number): number {
  return Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
}

function resolveLog10Params(spec: Extract<TransformSpec, { type: 'log10' }>): {
  minD: number;
  span: number;
  floor: number;
  degenerate: boolean;
} {
  const minD = spec.minDecade ?? 0;
  const maxD = spec.maxDecade ?? 5.5;
  const span = maxD - minD;
  if (!Number.isFinite(span) || span <= 0) {
    return { minD, span, floor: 1, degenerate: true };
  }
  const powMinD = Math.pow(10, minD);
  const fallbackFloor = Number.isFinite(powMinD) && powMinD > 0 ? powMinD : 1e-12;
  const floor =
    spec.floor !== undefined && Number.isFinite(spec.floor) && spec.floor > 0
      ? spec.floor
      : fallbackFloor;
  return { minD, span, floor, degenerate: false };
}

/**
 * Scalar forward transform: raw data value -> normalized display coordinate (typically in [0, 1]).
 */
export function forwardTransformValue(x: number, spec: TransformSpec): number {
  if (Number.isNaN(x)) return Number.NaN;
  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      const span = max - min;
      return Number.isFinite(span) && span !== 0 ? (x - min) / span : 0;
    }
    case 'log10': {
      const { minD, span, floor, degenerate } = resolveLog10Params(spec);
      if (degenerate) return 0;
      const val = Math.max(x, floor);
      return (Math.log10(val) - minD) / span;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      const raw = Math.asinh(x / cf);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          return (raw - lo) / span;
        }
        return 0;
      }
      return raw;
    }
    case 'logicle': {
      return getLogicleScale(spec).scale(x);
    }
  }
}

/**
 * Scalar inverse transform: display coordinate -> raw data value.
 */
export function inverseTransformValue(y: number, spec: TransformSpec): number {
  if (Number.isNaN(y)) return Number.NaN;
  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      const span = max - min;
      if (!Number.isFinite(span) || span === 0) {
        return Number.isFinite(min) ? min : 0;
      }
      return min + y * span;
    }
    case 'log10': {
      const { minD, span, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        return Number.isFinite(minD) ? Math.pow(10, minD) : Number.NaN;
      }
      return Math.pow(10, minD + y * span);
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          return cf * Math.sinh(lo + y * span);
        }
        return Number.isFinite(spec.min) ? spec.min : 0;
      }
      return cf * Math.sinh(y);
    }
    case 'logicle': {
      return getLogicleScale(spec).inverse(y);
    }
  }
}

/**
 * Vectorized columnar forward transform operating on Float32Array buffers.
 */
export function transformColumn(
  src: Float32Array,
  spec: TransformSpec,
  dst?: Float32Array,
): Float32Array {
  const n = src.length;
  const out = dst && dst.length === n ? dst : new Float32Array(n);

  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      const span = max - min;
      if (!Number.isFinite(span) || span === 0) {
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
        }
      } else {
        const invSpan = 1 / span;
        for (let i = 0; i < n; i++) {
          out[i] = (src[i] - min) * invSpan;
        }
      }
      break;
    }
    case 'log10': {
      const { minD, span, floor, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
        }
        break;
      }
      const invSpan = 1 / span;
      for (let i = 0; i < n; i++) {
        const raw = src[i];
        if (Number.isNaN(raw)) {
          out[i] = Number.NaN;
        } else {
          const v = raw > floor ? raw : floor;
          out[i] = (Math.log10(v) - minD) * invSpan;
        }
      }
      break;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      const invCf = 1 / cf;
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min * invCf);
        const span = Math.asinh(spec.max * invCf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          const invSpan = 1 / span;
          for (let i = 0; i < n; i++) {
            out[i] = (Math.asinh(src[i] * invCf) - lo) * invSpan;
          }
        } else {
          for (let i = 0; i < n; i++) {
            out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = Math.asinh(src[i] * invCf);
        }
      }
      break;
    }
    case 'logicle': {
      const scale = getLogicleScale(spec);
      for (let i = 0; i < n; i++) {
        out[i] = scale.scale(src[i]);
      }
      break;
    }
  }
  return out;
}

/**
 * Vectorized columnar inverse transform operating on Float32Array buffers.
 */
export function inverseTransformColumn(
  src: Float32Array,
  spec: TransformSpec,
  dst?: Float32Array,
): Float32Array {
  const n = src.length;
  const out = dst && dst.length === n ? dst : new Float32Array(n);

  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const span = (spec.max ?? 262144) - min;
      if (!Number.isFinite(span) || span === 0) {
        const val = Number.isFinite(min) ? min : 0;
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : val;
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = min + src[i] * span;
        }
      }
      break;
    }
    case 'log10': {
      const { minD, span, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        const val = Number.isFinite(minD) ? Math.pow(10, minD) : Number.NaN;
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : val;
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = Math.pow(10, minD + src[i] * span);
        }
      }
      break;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          for (let i = 0; i < n; i++) {
            out[i] = cf * Math.sinh(lo + src[i] * span);
          }
        } else {
          const val = Number.isFinite(spec.min) ? spec.min : 0;
          for (let i = 0; i < n; i++) {
            out[i] = Number.isNaN(src[i]) ? Number.NaN : val;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = cf * Math.sinh(src[i]);
        }
      }
      break;
    }
    case 'logicle': {
      const scale = getLogicleScale(spec);
      for (let i = 0; i < n; i++) {
        out[i] = scale.inverse(src[i]);
      }
      break;
    }
  }
  return out;
}

/**
 * Suggest an appropriate default TransformSpec for a channel given its metadata and modality.
 */
export function defaultTransformForChannel(
  channel: Pick<ChannelMeta, 'name' | 'range' | 'isScatterOrTime' | 'display'>,
  modality: string = 'conventional',
): TransformSpec {
  if (channel.isScatterOrTime || modality === 'cell_cycle') {
    if (
      channel.isScatterOrTime ||
      /^(PI|DAPI|DNA|7-?AAD)/i.test(channel.name)
    ) {
      return { type: 'linear', min: 0, max: channel.range > 0 ? channel.range : 262144 };
    }
  }
  if (modality === 'cytof') {
    return {
      type: 'arcsinh',
      cofactor: 5,
      min: -5,
      max: Math.max(channel.range || 10000, 1000),
    };
  }
  const T = channel.range > 1000 ? channel.range : 262144;
  return {
    type: 'logicle',
    T,
    W: 0.5,
    M: 4.5,
    A: 0,
  };
}

function formatCompactLinear(v: number): string {
  const abs = Math.abs(v);
  if (abs === 0) return '0';
  if (abs >= 1_000_000) return `${Number((v / 1_000_000).toFixed(1))}M`;
  if (abs >= 1_000) return `${Number((v / 1_000).toFixed(0))}k`;
  return String(Number(v.toFixed(1)));
}

function formatDecadeLabel(exp: number, sign: 1 | -1 = 1): string {
  const superscripts: Record<string, string> = {
    '0': '⁰',
    '1': '¹',
    '2': '²',
    '3': '³',
    '4': '⁴',
    '5': '⁵',
    '6': '⁶',
    '7': '⁷',
    '8': '⁸',
    '9': '⁹',
    '-': '⁻',
  };
  const expStr = String(exp)
    .split('')
    .map((c) => superscripts[c] ?? c)
    .join('');
  return `${sign < 0 ? '-' : ''}10${expStr}`;
}

/**
 * Generate clean scientific axis ticks (major + minor) in normalized [0, 1] display space.
 */
export function generateAxisTicks(spec: TransformSpec): AxisTick[] {
  const ticks: AxisTick[] = [];

  if (spec.type === 'linear') {
    const min = spec.min ?? 0;
    const max = spec.max ?? 262144;
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
    const span = max - min;
    if (!Number.isFinite(span) || span <= 0) {
      return [{ position: 0, value: min, label: formatCompactLinear(min), major: true }];
    }
    // Choose clean step (~5 ticks)
    const rawStep = span / 5;
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const mult = rawStep / pow;
    const step = (mult <= 1.5 ? 1 : mult <= 3.5 ? 2.5 : mult <= 7 ? 5 : 10) * pow;
    if (!Number.isFinite(step) || step <= 0) {
      return [
        { position: 0, value: min, label: formatCompactLinear(min), major: true },
        { position: 1, value: max, label: formatCompactLinear(max), major: true },
      ];
    }
    const start = Math.ceil(min / step) * step;
    const maxTicks = 64;
    let iter = 0;
    for (let v = start; v <= max + step * 1e-6 && iter < maxTicks; iter++) {
      const pos = (v - min) / span;
      if (pos >= -1e-6 && pos <= 1 + 1e-6) {
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: v,
          label: formatCompactLinear(v),
          major: true,
        });
      }
      const next = v + step;
      if (!(next > v)) break;
      v = next;
    }
    return ticks;
  }

  if (spec.type === 'log10') {
    const rawMinD = spec.minDecade ?? 0;
    const rawMaxD = spec.maxDecade ?? 5.5;
    if (!Number.isFinite(rawMinD) || !Number.isFinite(rawMaxD) || rawMaxD <= rawMinD) {
      return [];
    }
    const minD = Math.max(-300, Math.floor(rawMinD));
    const maxD = Math.min(300, Math.ceil(rawMaxD));
    for (let exp = minD; exp <= maxD; exp++) {
      const val = Math.pow(10, exp);
      const pos = forwardTransformValue(val, spec);
      if (pos >= -1e-6 && pos <= 1 + 1e-6) {
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: val,
          label: formatDecadeLabel(exp),
          major: true,
        });
      }
      for (let m = 2; m <= 9; m++) {
        const mv = m * val;
        const mp = forwardTransformValue(mv, spec);
        if (mp > 0 && mp < 1) {
          ticks.push({ position: mp, value: mv, label: '', major: false });
        }
      }
    }
    return ticks;
  }

  // Handle degenerate arcsinh min === max (e.g. min === max === 0) or non-finite bounds
  if (spec.type === 'arcsinh') {
    const cf = safeArcsinhCofactor(spec.cofactor);
    if (spec.min !== undefined && spec.max !== undefined) {
      if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max)) {
        return [];
      }
      if (spec.max <= spec.min) {
        return [
          {
            position: 0,
            value: spec.min,
            label: formatCompactLinear(spec.min),
            major: true,
          },
        ];
      }
    }
    const normalizedSpec: TransformSpec =
      spec.min === undefined || spec.max === undefined
        ? { type: 'arcsinh', cofactor: cf, min: -5, max: 10000 }
        : { type: 'arcsinh', cofactor: cf, min: spec.min, max: spec.max };

    const maxPosVal = Math.max(10, Math.abs(normalizedSpec.max ?? 10000));
    const maxExp = Math.max(6, Math.min(12, Math.ceil(Math.log10(maxPosVal))));
    const maxNegVal = Math.max(100, Math.abs(Math.min(0, normalizedSpec.min ?? -5)));
    const maxNegExp = Math.max(3, Math.min(12, Math.ceil(Math.log10(maxNegVal))));

    const candidates: Array<{ value: number; label: string; major: boolean }> = [];
    for (let exp = maxNegExp; exp >= 2; exp--) {
      candidates.push({ value: -Math.pow(10, exp), label: formatDecadeLabel(exp, -1), major: true });
    }
    candidates.push({ value: 0, label: '0', major: true });
    candidates.push({ value: 10, label: formatDecadeLabel(1), major: cf <= 10 });
    for (let exp = 2; exp <= maxExp; exp++) {
      candidates.push({ value: Math.pow(10, exp), label: formatDecadeLabel(exp), major: true });
    }
    for (let exp = 2; exp <= maxExp; exp++) {
      const base = Math.pow(10, exp);
      for (let m = 2; m <= 9; m++) {
        candidates.push({ value: m * base, label: '', major: false });
      }
    }

    const zeroPos = forwardTransformValue(0, normalizedSpec);
    for (const c of candidates) {
      const pos = forwardTransformValue(c.value, normalizedSpec);
      if (pos >= -0.001 && pos <= 1.001) {
        if (c.value < 0 && Math.abs(pos - zeroPos) < 0.06) {
          continue;
        }
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: c.value,
          label: c.label,
          major: c.major,
        });
      }
    }

    ticks.sort((a, b) => a.position - b.position);
    return ticks;
  }

  // Logicle: dynamically cover decades up to T (including > 10^6) and visible negative decades
  const maxPosVal = Number.isFinite(spec.T) && spec.T > 0 ? spec.T : 262144;
  const maxExp = Math.max(6, Math.min(12, Math.ceil(Math.log10(maxPosVal))));
  const scale = getLogicleScale(spec);
  const minNegVal = Math.abs(Math.min(0, scale.inverse(0)));
  const maxNegExp = Math.max(3, Math.min(12, Math.ceil(Math.log10(Math.max(100, minNegVal)))));

  const candidates: Array<{ value: number; label: string; major: boolean }> = [];
  for (let exp = maxNegExp; exp >= 2; exp--) {
    candidates.push({ value: -Math.pow(10, exp), label: formatDecadeLabel(exp, -1), major: true });
  }
  candidates.push({ value: 0, label: '0', major: true });
  candidates.push({ value: 10, label: formatDecadeLabel(1), major: false });
  for (let exp = 2; exp <= maxExp; exp++) {
    candidates.push({ value: Math.pow(10, exp), label: formatDecadeLabel(exp), major: true });
  }
  for (let exp = 2; exp <= maxExp; exp++) {
    const base = Math.pow(10, exp);
    for (let m = 2; m <= 9; m++) {
      candidates.push({ value: m * base, label: '', major: false });
    }
  }

  const zeroPos = scale.scale(0);
  for (const c of candidates) {
    const pos = scale.scale(c.value);
    if (pos >= -0.001 && pos <= 1.001) {
      // Avoid crowding negative ticks right next to 0
      if (c.value < 0 && Math.abs(pos - zeroPos) < 0.06) {
        continue;
      }
      if (c.value === 100 && Math.abs(pos - zeroPos) < 0.05) {
        continue;
      }
      ticks.push({
        position: Math.max(0, Math.min(1, pos)),
        value: c.value,
        label: c.label,
        major: c.major,
      });
    }
  }

  ticks.sort((a, b) => a.position - b.position);
  return ticks;
}
