import { useEffect, useState } from 'react';
import { type BooleanGateNode, type TransformSpec, resolveChannelIndex } from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { num } from './UI';

export function AxisScale({ axis }: { axis: 'x' | 'y' }) {
  const { view, data, setView } = useStudio();
  const key = axis === 'x' ? 'tx' : 'ty',
    spec = view[key],
    label = axis.toUpperCase();
  const range = data.channels[resolveChannelIndex(data, view[axis])].range || 262144;
  const apply = (value: TransformSpec) => setView({ ...view, [key]: value });
  const choices: Record<TransformSpec['type'], TransformSpec> = {
    linear: { type: 'linear', min: 0, max: range },
    log10: { type: 'log10', maxDecade: Math.log10(range) },
    logicle: { type: 'logicle', W: 0.5, T: range, M: 4.5, A: 0 },
    arcsinh: { type: 'arcsinh', cofactor: 5, min: -5, max: range },
  };
  function field(name: string, value: number, min: number, max?: number) {
    return (
      <label>
        {name}
        <input
          key={name + value}
          aria-label={label + ' ' + name}
          type="number"
          step="any"
          min={min}
          max={max}
          defaultValue={value}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          onBlur={(e) => {
            if (e.target.value && e.target.validity.valid) apply({ ...spec, [name]: e.target.valueAsNumber });
            else e.target.value = String(value);
          }}
        />
      </label>
    );
  }
  function rangeField(name: string, value: number, min: number, max?: number) {
    return (
      <label className="scaleRow">
        <span>{name}</span>
        <div className="row" style={{ gap: 6 }}>
          <input
            aria-label={label + ' ' + name + ' slider'}
            type="range"
            min={min}
            max={max ?? Math.max(min * 2, value * 3 || 1000)}
            step={name === 'W' ? 0.05 : Math.max(0.5, (value || 5) / 40)}
            value={value}
            onChange={(e) => apply({ ...spec, [name]: e.target.valueAsNumber })}
          />
          <input
            key={name + value}
            aria-label={label + ' ' + name}
            type="number"
            step="any"
            min={min}
            max={max}
            defaultValue={value}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            onBlur={(e) => {
              if (e.target.value && e.target.validity.valid) apply({ ...spec, [name]: e.target.valueAsNumber });
              else e.target.value = String(value);
            }}
          />
        </div>
      </label>
    );
  }
  const shortLabel = { linear: 'Lin', log10: 'Log', logicle: 'Logicle', arcsinh: 'Asinh' }[spec.type];
  return (
    <details
      className="flyout scaleFlyout"
      name="studio-popover"
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.currentTarget.open = false;
      }}
    >
      <summary
        aria-label={label + ' scale'}
        data-testid={'scale-' + axis}
        title={label + ' transform · ' + spec.type}
      >
        {shortLabel}
      </summary>
      <div className="card">
        <label>
          {label} scale
          <select
            aria-label={label + ' transform'}
            data-testid={axis === 'x' ? 'transform-select' : 'transform-y'}
            value={spec.type}
            onChange={(e) => apply(choices[e.target.value as TransformSpec['type']])}
          >
            <option value="linear">Linear</option>
            <option value="log10">Log10</option>
            <option value="logicle">Logicle</option>
            <option value="arcsinh">Arcsinh</option>
          </select>
        </label>
        {spec.type === 'logicle' && (
          <>
            {rangeField('W', spec.W, Math.max(0, -spec.A), Math.min(spec.M / 2, (spec.M - spec.A) / 2))}
            {field('T', spec.T, 1e-8)}
          </>
        )}
        {spec.type === 'arcsinh' && rangeField('cofactor', spec.cofactor, 1e-8, 500)}
      </div>
    </details>
  );
}

export function GateInspector() {
  const s = useStudio(),
    { gate, gates } = s;
  const [op, setOp] = useState<BooleanGateNode['op']>('AND');
  const [refs, setRefs] = useState<string[]>(gate ? [gate.id] : []);
  useEffect(() => {
    setRefs((prev) => {
      const next = prev.filter((id) => gates.some((g) => g.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [gates]);
  const validRefs = refs.filter((id) => gates.some((g) => g.id === id));
  if (!gates.length) return null;
  return (
    <details
      className="flyout inspector"
      name="studio-popover"
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.currentTarget.open = false;
      }}
    >
      <summary aria-label="Gate inspector" data-testid="gate-inspector">
        Inspect
      </summary>
      <div className="card">
        {gate && (
          <>
            <div className="row">
              <input
                aria-label="Rename gate"
                key={gate.name}
                defaultValue={gate.name}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                onBlur={(e) => {
                  const name = e.target.value.trim();
                  if (name && name !== gate.name) s.edit({ ...gate, name }, true, gates);
                  else e.target.value = gate.name;
                }}
              />
              <input
                type="color"
                aria-label="Gate color"
                value={gate.color ?? '#2481b9'}
                onChange={(e) => s.edit({ ...gate, color: e.target.value }, true, gates)}
              />
            </div>
            {gate.metadata?.confidence !== undefined && (
              <code>{num(100 * gate.metadata.confidence, 1)}% confidence</code>
            )}
            {gate.metadata?.rationale && <p>{gate.metadata.rationale}</p>}
            {gate.type === 'polygon' && <p>Shift-click an edge to insert. Alt-click a vertex to remove.</p>}
            {gate.type === 'quadrant' && <p>Moving or deleting affects the linked quadrants.</p>}
          </>
        )}
        <label>
          Boolean gate
          <select
            aria-label="Boolean operation"
            value={op}
            onChange={(e) => setOp(e.target.value as typeof op)}
          >
            {['AND', 'OR', 'NOT'].map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
        <div className="gateChoices">
          {gates.map((g) => (
            <label key={g.id}>
              <input
                type="checkbox"
                checked={validRefs.includes(g.id)}
                onChange={(e) =>
                  setRefs(e.target.checked ? [...validRefs, g.id] : validRefs.filter((r) => r !== g.id))
                }
              />
              {g.name}
            </label>
          ))}
        </div>
        <button
          disabled={validRefs.length < (op === 'NOT' ? 1 : 2)}
          onClick={(e) => {
            const matched = validRefs
              .map((id) => gates.find((g) => g.id === id))
              .filter((g): g is NonNullable<typeof g> => !!g);
            if (matched.length < (op === 'NOT' ? 1 : 2)) return;
            const names = matched.map((g) => g.name);
            s.add({
              id: 'boolean_' + Date.now(),
              type: 'boolean',
              parentId: null,
              op,
              refs: matched.map((g) => g.id),
              name: op === 'NOT' ? 'NOT (' + names.join(' OR ') + ')' : names.join(' ' + op + ' '),
            });
            e.currentTarget.closest('details')!.open = false;
          }}
        >
          Create Boolean gate
        </button>
      </div>
    </details>
  );
}
