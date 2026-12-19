import { useEffect, useRef, useState } from 'react';
import { useStudio } from '../store/workspaceStore';
import { toDelimited, toXlsx, type PlainTable } from '../store/tableExport';
import { Icon, save } from './UI';

export interface ExtraFormat {
  label: string;
  run: () => Promise<void>;
}

/**
 * One "Download" button per table, with a format menu. `name` says which table it is
 * (shown in the tooltip and used for the file name).
 */
export function DownloadMenu({
  name,
  file,
  getTable,
  extra = [],
  disabled,
  testId,
}: {
  name: string;
  file: string;
  getTable: () => PlainTable | Promise<PlainTable>;
  extra?: ExtraFormat[];
  disabled?: boolean;
  testId: string;
}) {
  const s = useStudio();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const go = (fn: () => Promise<void>) => {
    setOpen(false);
    s.task(fn);
  };
  const formats: ExtraFormat[] = [
    { label: 'CSV (.csv)', run: async () => void (await save(file + '.csv', toDelimited(await getTable(), ','), 'text/csv')) },
    {
      label: 'Excel (.xlsx)',
      run: async () =>
        void (await save(
          file + '.xlsx',
          toXlsx(await getTable(), name),
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )),
    },
    {
      label: 'Tab-separated text (.tsv)',
      run: async () => void (await save(file + '.tsv', toDelimited(await getTable(), '\t'), 'text/tab-separated-values')),
    },
    ...extra,
  ];
  return (
    <div className="downloadMenu" ref={ref}>
      <button
        data-testid={testId}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title={'Download the ' + name}
        onClick={() => setOpen(!open)}
      >
        <Icon name="export" size={14} />
        Download {name} ▾
      </button>
      {open && (
        <div className="downloadMenuList" role="menu" aria-label={'Format for ' + name}>
          {formats.map((f) => (
            <button key={f.label} role="menuitem" className="flat" onClick={() => go(f.run)}>
              {f.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
