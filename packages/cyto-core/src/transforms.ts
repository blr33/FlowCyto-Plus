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
   * in log-space u = ln(d) so tiny roots (d < 1e-15 at large W) stay exact.
   */
  private static solveD(b: number, w: number): number {
    if (w === 0) return b;
    const lnB = Math.log(b);
    // Analytic bracket in u = ln(d):
    // g(u) = 2*(u - ln(b)) + w*(b + exp(u))
    // g(ln(b) - w*b) = w*b*(exp(-w*b) - 1) < 0
    // g(ln(b) - 0.5*w*b) = w*b*exp(-0.5*w*b) > 0
    let uLo = lnB - w * b;
    let uHi = lnB - 0.5 * w * b;
    let u = uHi;

    for (let iter = 0; iter < 64; iter++) {
      const eu = Math.exp(u);
      const g = 2 * (u - lnB) + w * (b + eu);
      if (g < 0) {
        uLo = u;
      } else {
        uHi = u;
      }
      if (Math.abs(g) <= 1e-15 || uHi - uLo <= 1e-15 * (1 + Math.abs(u))) {
        return eu;
      }
      const dg = 2 + w * eu;
      const next = u - g / dg;
      if (next > uLo && next < uHi) {
        u = next;
      } else {
        u = 0.5 * (uLo + uHi);
      }
    }
    return Math.exp(u);
  }

  /**
   * Exact inverse transform: display scale y -> data value x.
   * Uses expm1 centered at x1 to eliminate cancellation near zero.
   */
  inverse(y: number): number {
    if (!Number.isFinite(y)) return y;
    const u = y - this.x1;
    if (u === 0) return 0;
    return this.p * Math.expm1(this.b * u) - this.q * Math.expm1(-this.d * u);
  }

  /**
   * Exact forward transform: data value x -> display scale y in ~[0, 1].
   * Uses Halley's method (cubic convergence) on the strictly monotonic expm1 form.
   */
  scale(x: number): number {
    if (!Number.isFinite(x)) return x;
    if (x === 0) return this.x1;

    const { p, q, b, d, slopeAtZero } = this;
    const maxU = 600 / b;
    const minU = d > 1e-12 ? -600 / d : -1e12;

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
      const resTol = 1e-13 * (Math.abs(x) + this.T * 1e-15);
      if (
        relChange <= 1e-15 * (1 + Math.abs(u)) ||
        (relChange <= tol * (1 + Math.abs(u)) && Math.abs(fx) <= resTol)
      ) {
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
      if (x === Number.NEGATIVE_INFINITY) return Number.NEGATIVE_INFINITY;
      if (x === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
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
        if (Number.isFinite(invSpan)) {
          for (let i = 0; i < n; i++) {
            out[i] = (src[i] - min) * invSpan;
          }
        } else {
          for (let i = 0; i < n; i++) {
            out[i] = (src[i] - min) / span;
          }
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
      const useInv = Number.isFinite(invSpan);
      for (let i = 0; i < n; i++) {
        const raw = src[i];
        if (!Number.isFinite(raw)) {
          out[i] = raw;
        } else {
          const v = raw > floor ? raw : floor;
          out[i] = useInv ? (Math.log10(v) - minD) * invSpan : (Math.log10(v) - minD) / span;
        }
      }
      break;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      const invCf = 1 / cf;
      const useInvCf = Number.isFinite(invCf);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          const invSpan = 1 / span;
          const useInvSpan = Number.isFinite(invSpan);
          for (let i = 0; i < n; i++) {
            const scaled = useInvCf ? src[i] * invCf : src[i] / cf;
            const raw = Math.asinh(scaled) - lo;
            out[i] = useInvSpan ? raw * invSpan : raw / span;
          }
        } else {
          for (let i = 0; i < n; i++) {
            out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = Math.asinh(useInvCf ? src[i] * invCf : src[i] / cf);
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
 * Scales Logicle M dynamically for high-range instruments (e.g., Cytek Aurora 4.19M, CytoFLEX 16.7M),
 * honors $PnE log-decoded ranges, checks marker stain for DNA dyes, and handles Time/CyTOF cleanly.
 */
export function defaultTransformForChannel(
  channel: Pick<ChannelMeta, 'name' | 'range' | 'isScatterOrTime' | 'display'> &
    Partial<Pick<ChannelMeta, 'stain' | 'amplification'>>,
  modality: string = 'conventional',
  values?: Float32Array,
): TransformSpec {
  const hasFiniteRange = Number.isFinite(channel.range) && channel.range > 0;
  const r = hasFiniteRange ? channel.range : 262144;
  const isTime = /^time$/i.test(channel.name);

  if (channel.isScatterOrTime || isTime) {
    if (isTime && values && values.length > 0) {
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (!Number.isFinite(v)) continue;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (Number.isFinite(maxV) && maxV > 0) {
        return { type: 'linear', min: Math.min(0, minV), max: maxV };
      }
    }
    return { type: 'linear', min: 0, max: r };
  }

  if (modality === 'cell_cycle') {
    const labelStr = `${channel.name} ${channel.stain ?? ''}`;
    const isDnaDye =
      /(?:^|[^a-z0-9])(PI|DAPI|DNA|7-?AAD|Hoechst|DRAQ5|FxCycle)(?:$|[^a-z0-9])/i.test(labelStr) &&
      !/viab|live|dead/i.test(channel.stain ?? '');
    if (isDnaDye) {
      return { type: 'linear', min: 0, max: r };
    }
  }

  if (modality === 'cytof') {
    if (values && values.length > 0) {
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (!Number.isFinite(v)) continue;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (Number.isFinite(minV) && Number.isFinite(maxV) && maxV > minV) {
        return {
          type: 'arcsinh',
          cofactor: 5,
          min: Math.min(-10, minV),
          max: Math.max(1000, maxV * 1.05),
        };
      }
    }
    return {
      type: 'arcsinh',
      cofactor: 5,
      min: -10,
      max: hasFiniteRange ? Math.max(channel.range, 10000) : 10000,
    };
  }

  // Handle FCS 2.0/3.0 $PnE log-decoded channels whose linearized values reach f2 * 10^f1 > $PnR
  let T = r;
  if (
    channel.amplification &&
    Number.isFinite(channel.amplification[0]) &&
    channel.amplification[0] > 0
  ) {
    const f1 = channel.amplification[0];
    const f2 =
      Number.isFinite(channel.amplification[1]) && channel.amplification[1] > 0
        ? channel.amplification[1]
        : 1;
    const logTop = f2 * Math.pow(10, f1);
    if (Number.isFinite(logTop) && logTop > 0) {
      T = Math.max(T, logTop);
    }
  }

  // Scale Logicle M with T so linear zone T*10^-M stays ~8-10 FI across 18-bit (262k), 22-bit (4.19M), and 24-bit (16.7M)
  let M: number;
  if (T > 262144) {
    M = Math.max(4.5, Math.min(8, Number((Math.log10(T) - 0.92).toFixed(2))));
  } else if (T === 262144) {
    M = 4.5;
  } else {
    M = Math.max(2.5, Math.min(4.5, Number((Math.log10(T) - 0.5).toFixed(2))));
  }

  return {
    type: 'logicle',
    T,
    W: 0.5,
    M,
    A: 0,
  };
}

function formatCompactLinear(v: number, step?: number): string {
  const abs = Math.abs(v);
  if (abs === 0 || (step !== undefined && Number.isFinite(step) && step > 0 && abs < step * 1e-9)) {
    return '0';
  }
  const decimalsFor = (unitScale: number, defaultDec: number): number => {
    if (step === undefined || !Number.isFinite(step) || step <= 0) return defaultDec;
    const scaledStep = step / unitScale;
    if (scaledStep >= 1) {
      if (Math.abs(scaledStep - Math.round(scaledStep)) < 1e-9) return 0;
      for (let d = 1; d <= 4; d++) {
        const mult = scaledStep * Math.pow(10, d);
        if (Math.abs(mult - Math.round(mult)) < 1e-6) return d;
      }
      return 2;
    }
    const leading = Math.max(0, -Math.floor(Math.log10(scaledStep) + 1e-12));
    for (let d = leading; d <= Math.min(6, leading + 2); d++) {
      const mult = scaledStep * Math.pow(10, d);
      if (Math.abs(mult - Math.round(mult)) < 1e-6) return d;
    }
    return Math.min(6, leading + 1);
  };

  if (abs >= 1_000_000) {
    const d = decimalsFor(1_000_000, 1);
    return `${Number((v / 1_000_000).toFixed(d))}M`;
  }
  if (abs >= 1_000) {
    const d = decimalsFor(1_000, 1);
    return `${Number((v / 1_000).toFixed(d))}k`;
  }
  const d = decimalsFor(1, 1);
  return String(Number(v.toFixed(d)));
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
 * Pass optional `displayRange` (in transformed space) for unbounded `arcsinh` axes to align with binned plots.
 */
export function generateAxisTicks(
  spec: TransformSpec,
  displayRange?: [number, number],
): AxisTick[] {
  const ticks: AxisTick[] = [];

  if (spec.type === 'linear') {
    const min = spec.min ?? 0;
    const max = spec.max ?? 262144;
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
    const span = max - min;
    if (!Number.isFinite(span) || span === 0) {
      return [{ position: 0, value: min, label: formatCompactLinear(min), major: true }];
    }
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    const absSpan = hi - lo;
    // Choose clean step (~5 ticks)
    const rawStep = absSpan / 5;
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const mult = rawStep / pow;
    const step = (mult <= 1.5 ? 1 : mult <= 3.5 ? 2.5 : mult <= 7 ? 5 : 10) * pow;
    if (!Number.isFinite(step) || step <= 0) {
      return [
        { position: 0, value: min, label: formatCompactLinear(min), major: true },
        { position: 1, value: max, label: formatCompactLinear(max), major: true },
      ];
    }
    const start = Math.ceil(lo / step) * step;
    const maxTicks = 64;
    let iter = 0;
    for (let v = start; v <= hi + step * 1e-6 && iter < maxTicks; iter++) {
      const pos = (v - min) / span;
      if (pos >= -1e-6 && pos <= 1 + 1e-6) {
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: Math.abs(v) < step * 1e-9 ? 0 : v,
          label: formatCompactLinear(v, step),
          major: true,
        });
      }
      const next = v + step;
      if (!(next > v)) break;
      v = next;
    }
    if (span < 0) ticks.sort((a, b) => a.position - b.position);
    return ticks;
  }

  if (spec.type === 'log10') {
    const { minD: rawMinD, span, floor, degenerate } = resolveLog10Params(spec);
    if (degenerate) return [];
    const rawMaxD = rawMinD + span;
    const minD = Math.max(-300, Math.floor(rawMinD));
    const maxD = Math.min(300, Math.ceil(rawMaxD));
    for (let exp = minD; exp <= maxD; exp++) {
      const val = Math.pow(10, exp);
      // Use unclamped exact log position and skip candidates below floor to avoid stacked phantom ticks
      const pos = (exp - rawMinD) / span;
      if (val >= floor * (1 - 1e-12) && pos >= -1e-6 && pos <= 1 + 1e-6) {
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: val,
          label: formatDecadeLabel(exp),
          major: true,
        });
      }
      for (let m = 2; m <= 9; m++) {
        const mv = m * val;
        const mp = (exp + Math.log10(m) - rawMinD) / span;
        if (mv >= floor * (1 - 1e-12) && mp > 0 && mp < 1) {
          ticks.push({ position: mp, value: mv, label: '', major: false });
        }
      }
    }
    return ticks;
  }

  // Handle arcsinh (bounded [min, max], reversed bounds, or unbounded with optional displayRange)
  if (spec.type === 'arcsinh') {
    const cf = safeArcsinhCofactor(spec.cofactor);
    let effMin: number;
    let effMax: number;
    if (spec.min !== undefined && spec.max !== undefined) {
      if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max)) {
        return [];
      }
      if (spec.max === spec.min) {
        return [
          {
            position: 0,
            value: spec.min,
            label: formatCompactLinear(spec.min),
            major: true,
          },
        ];
      }
      effMin = spec.min;
      effMax = spec.max;
    } else if (
      displayRange &&
      Number.isFinite(displayRange[0]) &&
      Number.isFinite(displayRange[1]) &&
      displayRange[1] !== displayRange[0]
    ) {
      effMin = cf * Math.sinh(displayRange[0]);
      effMax = cf * Math.sinh(displayRange[1]);
      if (!Number.isFinite(effMin) || !Number.isFinite(effMax)) {
        effMin = spec.min ?? -cf;
        effMax = spec.max ?? cf * 2000;
      }
    } else {
      // Scale default display bounds sensibly with cofactor (cf=5 -> [-5, 10k], cf=150 -> [-150, 300k])
      effMin = spec.min !== undefined && Number.isFinite(spec.min) ? spec.min : -cf;
      effMax = spec.max !== undefined && Number.isFinite(spec.max) ? spec.max : cf * 2000;
      if (effMax === effMin) {
        effMax = effMin + cf * 2000;
      }
    }

    const normalizedSpec: TransformSpec = {
      type: 'arcsinh',
      cofactor: cf,
      min: effMin,
      max: effMax,
    };

    const loVal = Math.min(effMin, effMax);
    const hiVal = Math.max(effMin, effMax);
    const maxPosVal = Math.max(10, Math.abs(hiVal));
    const maxExp = Math.max(6, Math.min(12, Math.ceil(Math.log10(maxPosVal))));
    const maxNegVal = Math.max(100, Math.abs(Math.min(0, loVal)));
    const maxNegExp = Math.max(3, Math.min(12, Math.ceil(Math.log10(maxNegVal))));

    const candidates: Array<{ value: number; label: string; major: boolean }> = [];
    for (let exp = maxNegExp; exp >= 2; exp--) {
      candidates.push({ value: -Math.pow(10, exp), label: formatDecadeLabel(exp, -1), major: true });
    }
    if (cf <= 10) {
      candidates.push({ value: -10, label: formatDecadeLabel(1, -1), major: true });
    }
    candidates.push({ value: 0, label: '0', major: true });
    const tenIsMajor = cf <= 10;
    candidates.push({ value: 10, label: formatDecadeLabel(1), major: tenIsMajor });
    if (tenIsMajor) {
      for (let m = 2; m <= 9; m++) {
        candidates.push({ value: m * 10, label: '', major: false });
      }
    }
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
        if (c.major && c.value !== 0 && Math.abs(pos - zeroPos) < 0.055) {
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

  const zeroPos = scale.scale(0);
  const tenPos = scale.scale(10);
  const tenIsMajor = maxPosVal <= 10000 && tenPos - zeroPos >= 0.08;

  const candidates: Array<{ value: number; label: string; major: boolean }> = [];
  for (let exp = maxNegExp; exp >= 2; exp--) {
    candidates.push({ value: -Math.pow(10, exp), label: formatDecadeLabel(exp, -1), major: true });
  }
  candidates.push({ value: 0, label: '0', major: true });
  candidates.push({ value: 10, label: formatDecadeLabel(1), major: tenIsMajor });
  if (tenIsMajor) {
    for (let m = 2; m <= 9; m++) {
      candidates.push({ value: m * 10, label: '', major: false });
    }
  }
  for (let exp = 2; exp <= maxExp; exp++) {
    candidates.push({ value: Math.pow(10, exp), label: formatDecadeLabel(exp), major: true });
  }
  for (let exp = 2; exp <= maxExp; exp++) {
    const base = Math.pow(10, exp);
    for (let m = 2; m <= 9; m++) {
      candidates.push({ value: m * base, label: '', major: false });
    }
  }

  for (const c of candidates) {
    const pos = scale.scale(c.value);
    if (pos >= -0.001 && pos <= 1.001) {
      // Avoid crowding negative or dim positive major ticks right next to 0
      if (c.major && c.value !== 0 && Math.abs(pos - zeroPos) < 0.055) {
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
