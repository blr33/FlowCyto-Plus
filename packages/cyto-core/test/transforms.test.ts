import { describe, expect, it } from 'vitest';
import {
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
});
