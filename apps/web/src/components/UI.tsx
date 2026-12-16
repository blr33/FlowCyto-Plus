import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { FcsDataset } from '@flowcyto/cyto-core';
const paths = {
  canvas: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  layout: 'M3 3h18v18H3zM3 10h18M13 10v11',
  compensation: 'M5 3v8m0 4v6M3 11h4v4H3zm9-8v3m0 4v11M10 6h4v4h-4zm9-3v10m0 4v4m-2-8h4v4h-4z',
  stats: 'M4 20V10h4v10zm6 0V4h4v16zm6 0v-7h4v7z',
  highdim: 'M4 4v16h17M9 15h.5v.5H9zM14 11h.5v.5H14zM18 6h1v1h-1zM11 8h.5v.5H11zM18 14h1v1h-1z',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',
  moon: 'M20 14a9 9 0 0 1-10-11A9 9 0 1 0 20 14Z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  import: 'M3 15v5h18v-5M12 16V3m-5 5 5-5 5 5',
  export: 'M3 15v5h18v-5M12 3v13m-5-5 5 5 5-5',
  ai: 'M4 8l9-5 8 7-4 10H7zM8 11h1m3 4h1m1-6h1m-5 4h1',
  popout: 'M13 4h7v7M20 4 10 14M10 5H4v15h15v-6',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  tree: 'M4 3h5v5H4zm2 5v10h8m0-3h6v6h-6zM6 11h8m0-3h6v6h-6z',
  file: 'M5 3h10l4 4v14H5zM9 16l2-3 2 1 2-4',
  folder: 'M2 6V4h8l2 3h10v13H2z',
  console: 'm4 6 6 6-6 6m8 0h8',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  select: 'M5 3l15 9-8 1-4 7Z',
  polygon: 'm4 9 8-6 9 6-3 11H6zM3 8h2v2H3zm8-6h2v2h-2zm9 6h2v2h-2zM5 19h2v2H5zm12 0h2v2h-2z',
  rectangle: 'M3 5h18v14H3z',
  ellipse: 'M21 12a9 7 0 1 1-18 0 9 7 0 1 1 18 0',
  quadrant: 'M4 4h16v16H4zM12 3v18M3 12h18',
  range: 'M5 5v14m14-14v14M5 12h14',
  undo: 'M4 10h10a6 6 0 1 1 0 12M4 10l6-6m-6 6 6 6',
  redo: 'M20 10H10a6 6 0 1 0 0 12M20 10l-6-6m6 6-6 6',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  close: 'M6 6l12 12M6 18 18 6',
  grid: 'M2 4h20v16H2zM2 12h20M9 4v16m6-16v16',
  focus: 'M2 4h20v16H2zM13 4v16M13 12h9',
  check: 'm4 12 5 5L20 6',
  layers: 'm2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5',
};
export type IconName = keyof typeof paths;
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Channel({
  ds,
  value,
  onChange,
  axis,
}: {
  ds: FcsDataset;
  value: string;
  onChange: (s: string) => void;
  axis: string;
}) {
  return (
    <label className="channel">
      <b>{axis}</b>
      <select aria-label={axis + ' channel'} value={value} onChange={(e) => onChange(e.target.value)}>
        {ds.channels.map((c) => (
          <option key={c.index} value={c.name}>
            {c.stain && c.stain !== c.name ? c.stain + ' · ' : ''}
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
export const num = (n: number, d = 0) =>
  Number.isFinite(n)
    ? n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d })
    : '—';
export const pct = (n: number, total: number) => (total ? num((n / total) * 100, 1) + '%' : '—');
export function Modal({
  title,
  children,
  close,
  id,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  id: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const opener = useRef(document.activeElement);
  useLayoutEffect(() => {
    const node = ref.current!;
    const previous = opener.current;
    const controls = () =>
      Array.from(
        node.querySelectorAll<HTMLElement>(
          'button:enabled,input:enabled,select:enabled,textarea:enabled,[tabindex="0"]',
        ),
      ).filter((el) => el.getClientRects().length);
    const focus = () =>
      (node.querySelector<HTMLInputElement>('input[type="search"]') ?? controls()[0])?.focus();
    focus();
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const list = controls(),
        i = list.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length]?.focus();
    };
    const redirect = (e: FocusEvent) => {
      if (!node.contains(e.target as Node)) focus();
    };
    document.addEventListener('keydown', trap);
    document.addEventListener('focusin', redirect);
    return () => {
      document.removeEventListener('keydown', trap);
      document.removeEventListener('focusin', redirect);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [id]);
  return (
    <div
      className="shade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="modal card"
        data-testid={id}
      >
        <div className="row spread">
          <h2>{title}</h2>
          <button aria-label="Close" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}
export function save(name: string, content: string | Uint8Array, type = 'application/octet-stream') {
  const url = URL.createObjectURL(
    new Blob([typeof content === 'string' ? content : Uint8Array.from(content)], { type }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
