import { describe, expect, it } from 'vitest';
import {
  bin1D,
  bin2D,
  defaultTransformForChannel,
  forwardTransformValue,
  generateAxisTicks,
  inverseTransformColumn,
  inverseTransformValue,
  LogicleScale,
  transformColumn,
  type TransformSpec,
} from '../src/index.js';

describe('Cytometry transforms (Parks/Moore Logicle, Arcsinh, Log10, Linear)', () => {
  it('achieves < 1e-10 Logicle forward/inverse roundtrip precision across negative, zero, and positive decades', () => {
    const configs = [
      { T: 262144, W: 0.5, M: 4.5, A: 0 },
      { T: 262144, W: 0.75, M: 4.5, A: 0.5 },
      { T: 4194304, W: 0.6, M: 5.5, A: 0 },
      { T: 262144, W: 0.0, M: 4.5, A: 0 },
    ];
    const testValues = [-1000, -250, -50, -1, -1e-4, 0, 1e-4, 1, 10, 100, 1000, 10000, 100000, 262144];

    for (const cfg of configs) {
      const scale = new LogicleScale(cfg);
      // Exact anchor checks
      expect(scale.scale(0)).toBeCloseTo(scale.x1, 14);
      expect(scale.inverse(scale.x1)).toBe(0);
      expect(Math.abs(scale.inverse(1) - cfg.T) / cfg.T).toBeLessThan(1e-12);
      expect(scale.scale(cfg.T)).toBeCloseTo(1, 12);

      let prevY = -Infinity;
      for (const x of testValues) {
        const y = scale.scale(x);
        // Strict monotonicity
        expect(y).toBeGreaterThan(prevY);
        prevY = y;

        const xBack = scale.inverse(y);
        const absErr = Math.abs(xBack - x);
        const relErr = absErr / Math.max(1, Math.abs(x));
        expect(relErr).toBeLessThan(1e-10);
      }
    }
  });

  it('roundtrips Arcsinh (CyTOF cofactor=5 and Flow cofactor=150), Log10, and Linear', () => {
    const specs: TransformSpec[] = [
      { type: 'arcsinh', cofactor: 5 },
      { type: 'arcsinh', cofactor: 150, min: -1000, max: 262144 },
      { type: 'linear', min: 0, max: 262144 },
      { type: 'log10', minDecade: 0, maxDecade: 5.5 },
    ];

    for (const spec of specs) {
      const values = spec.type === 'log10' ? [1, 10, 500, 10000, 200000] : [-500, 0, 5, 150, 50000];
      for (const x of values) {
        const y = forwardTransformValue(x, spec);
        const xBack = inverseTransformValue(y, spec);
        expect(Math.abs(xBack - x) / Math.max(1, Math.abs(x))).toBeLessThan(1e-10);
      }
    }
  });

  it('vectorizes Float32Array column forward & inverse transforms accurately', () => {
    const raw = new Float32Array([-300, -10, 0, 15, 420, 12500, 180000, 262144]);
    const spec: TransformSpec = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
    const display = transformColumn(raw, spec);
    const restored = inverseTransformColumn(display, spec);

    expect(display).toBeInstanceOf(Float32Array);
    expect(restored).toBeInstanceOf(Float32Array);
    for (let i = 0; i < raw.length; i++) {
      // Float32 precision (~1e-6 relative)
      expect(Math.abs(restored[i] - raw[i])).toBeLessThan(Math.max(1e-2, Math.abs(raw[i]) * 1e-5));
    }
  });

  it('generates clean scientific axis ticks for Linear, Logicle, Arcsinh, and Log10', () => {
    const logicleTicks = generateAxisTicks({ type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 });
    expect(logicleTicks.some((t) => t.label === '0' && t.major)).toBe(true);
    expect(logicleTicks.some((t) => t.value === 10000 && t.major)).toBe(true);

    const linearTicks = generateAxisTicks({ type: 'linear', min: 0, max: 262144 });
    expect(linearTicks.length).toBeGreaterThanOrEqual(4);
    expect(linearTicks[0].value).toBe(0);

    const arcsinhTicks = generateAxisTicks({ type: 'arcsinh', cofactor: 5, min: -5, max: 10000 });
    expect(arcsinhTicks.some((t) => t.label === '0')).toBe(true);
  });

  it('P0/P1 regressions: scales default Logicle M for high-range cytometers, handles $PnE/CyTOF/Time/cell_cycle, fixes log10/arcsinh/linear ticks, and preserves +/-Infinity monotonicity & solveD accuracy', () => {
    // 1. P0 #1: defaultTransformForChannel scales M with T for Aurora (4.19M) and CytoFLEX (16.78M)
    const bdTx = defaultTransformForChannel({ name: 'FITC-A', range: 262144, isScatterOrTime: false });
    expect(bdTx).toEqual({ type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 });

    const auroraTx = defaultTransformForChannel({ name: 'B2-A', range: 4194304, isScatterOrTime: false });
    expect(auroraTx.type).toBe('logicle');
    if (auroraTx.type === 'logicle') {
      expect(auroraTx.T).toBe(4194304);
      expect(auroraTx.M).toBeCloseTo(5.7, 2);
      // Dim 10^3 population must NOT be squashed near 0 (would be ~0.17 with M=4.5, now > 0.35!)
      const scale = new LogicleScale(auroraTx);
      expect(scale.scale(1000)).toBeGreaterThan(0.35);
      expect(Math.abs(scale.inverse(0))).toBeLessThan(200);
    }

    const cytoflexTx = defaultTransformForChannel({ name: 'FITC-A', range: 16777216, isScatterOrTime: false });
    expect(cytoflexTx.type === 'logicle' && cytoflexTx.M).toBeCloseTo(6.3, 2);

    // $PnE log-decoded channel ($PnR=1024, $PnE=4,1 -> values up to 10000) must NOT clip at T=1024
    const pneTx = defaultTransformForChannel({
      name: 'FL1-H',
      range: 1024,
      isScatterOrTime: false,
      amplification: [4, 1],
    });
    expect(pneTx.type === 'logicle' && pneTx.T).toBe(10000);
    expect(forwardTransformValue(9500, pneTx)).toBeLessThan(1.0);

    // Low-range channel keeps T=500 instead of jumping to 262144; non-finite range safely falls back
    const lowTx = defaultTransformForChannel({ name: 'FL2', range: 500, isScatterOrTime: false });
    expect(lowTx.type === 'logicle' && lowTx.T).toBe(500);
    const infTx = defaultTransformForChannel({ name: 'FL3', range: Infinity, isScatterOrTime: false });
    expect(infTx.type === 'logicle' && infTx.T).toBe(262144);

    // cell_cycle DNA stain match (name B695-A, stain PI -> linear) + CyTOF min=-10 + Time with column values
    const dnaTx = defaultTransformForChannel(
      { name: 'B695-A', stain: 'PI', range: 262144, isScatterOrTime: false },
      'cell_cycle',
    );
    expect(dnaTx).toEqual({ type: 'linear', min: 0, max: 262144 });

    const cytofTx = defaultTransformForChannel({ name: 'Ir191Di', range: 1024, isScatterOrTime: false }, 'cytof');
    expect(cytofTx.type === 'arcsinh' && cytofTx.min).toBe(-10);
    expect(cytofTx.type === 'arcsinh' && cytofTx.max).toBe(10000);

    const timeTx = defaultTransformForChannel(
      { name: 'Time', range: 4194304, isScatterOrTime: true },
      'spectral',
      new Float32Array([0, 3000, 9000]),
    );
    expect(timeTx).toEqual({ type: 'linear', min: 0, max: 9000 });

    // 2. P0 #2: log10 generateAxisTicks emits NO phantom/stacked ticks below floor
    const flogSpec: TransformSpec = {
      type: 'log10',
      minDecade: Math.log10(262144) - 4.5,
      maxDecade: Math.log10(262144),
    };
    const flogTicks = generateAxisTicks(flogSpec);
    const flogMajorVals = flogTicks.filter((t) => t.major).map((t) => t.value);
    expect(flogMajorVals).not.toContain(1); // No phantom 10^0 at 0.0000!
    expect(flogMajorVals).toEqual([10, 100, 1000, 10000, 100000]);

    const highFloorTicks = generateAxisTicks({ type: 'log10', minDecade: 0, maxDecade: 5, floor: 100 });
    const highFloorMajor = highFloorTicks.filter((t) => t.major);
    expect(highFloorMajor.map((t) => t.value)).toEqual([100, 1000, 10000, 100000]);
    expect(highFloorMajor[0].position).toBeCloseTo(0.4, 6);

    // Unbounded arcsinh with explicit displayRange matches inverseTransformValue exactly
    const unboundedAsinh: TransformSpec = { type: 'arcsinh', cofactor: 150 };
    const dispRange: [number, number] = [Math.asinh(-300 / 150), Math.asinh(100000 / 150)];
    const asinhRangeTicks = generateAxisTicks(unboundedAsinh, dispRange);
    const t10k = asinhRangeTicks.find((t) => t.value === 10000 && t.major);
    expect(t10k).toBeDefined();
    const rawAsinh = dispRange[0] + t10k!.position * (dispRange[1] - dispRange[0]);
    expect(inverseTransformValue(rawAsinh, unboundedAsinh)).toBeCloseTo(10000, 3);

    // 3. P1 #6: formatCompactLinear step-aware labels (no "3k" for 2500 or duplicate labels)
    const ticks10k = generateAxisTicks({ type: 'linear', min: 0, max: 10000 });
    expect(ticks10k.map((t) => t.label)).toEqual(['0', '2.5k', '5k', '7.5k', '10k']);
    const ticks2500 = generateAxisTicks({ type: 'linear', min: 0, max: 2500 });
    expect(ticks2500.map((t) => t.label)).toEqual(['0', '500', '1k', '1.5k', '2k', '2.5k']);
    const ticksSmall = generateAxisTicks({ type: 'linear', min: 0, max: 0.05 });
    expect(ticksSmall.map((t) => t.label)).toEqual(['0', '0.01', '0.02', '0.03', '0.04', '0.05']);

    // 4. P1 #5: LogicleScale.scale(±Infinity) & log10(-Infinity) preserve monotonicity & skip in binning
    const logicle = new LogicleScale({ T: 262144, W: 0.5, M: 4.5, A: 0 });
    expect(logicle.scale(Infinity)).toBe(Infinity);
    expect(logicle.scale(-Infinity)).toBe(-Infinity);
    expect(logicle.scale(-Infinity)).toBeLessThan(logicle.scale(-1000));
    expect(logicle.scale(Infinity)).toBeGreaterThan(logicle.scale(2 * 262144));

    const logSpec: TransformSpec = { type: 'log10', minDecade: 0, maxDecade: 5 };
    expect(forwardTransformValue(-Infinity, logSpec)).toBe(-Infinity);
    expect(forwardTransformValue(Infinity, logSpec)).toBe(Infinity);
    const colInf = new Float32Array([-Infinity, Infinity, Number.NaN, 1000]);
    expect(bin1D(colInf, null, { bins: 32, transform: { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 } }).counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(bin2D(colInf, colInf, null, { bins: 32, xTransform: logSpec, yTransform: logSpec }).totalPlotted).toBe(1);

    // 5. P2 #12 & #13: LogicleScale.solveD exact at large valid W (d < 1e-15) & subnormal arcsinh parity
    for (const cfg of [
      { T: 262144, W: 35, M: 80, A: 0 },
      { T: 262144, W: 60, M: 140, A: 0 },
    ]) {
      const s = new LogicleScale(cfg);
      const residual = Math.abs(2 * (Math.log(s.d) - Math.log(s.b)) + s.w * (s.b + s.d));
      expect(residual).toBeLessThan(1e-12);
    }
    const subCol = transformColumn(new Float32Array([0]), { type: 'arcsinh', cofactor: 1e-310 });
    expect(subCol[0]).toBe(0);
  });
});
