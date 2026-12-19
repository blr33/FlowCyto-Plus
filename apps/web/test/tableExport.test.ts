import { describe, expect, it } from 'vitest';
import { toDelimited, toXlsx } from '../src/store/tableExport';

const t = { headers: ['Sample', 'Population', 'Count'], rows: [['a, "b"', 'CD3+', 12], ['c', 'All Events', NaN]] };

describe('table export', () => {
  it('writes quoted CSV and TSV with blanks for missing numbers', () => {
    expect(toDelimited(t, ',')).toBe('Sample,Population,Count\n"a, ""b""",CD3+,12\nc,All Events,\n');
    expect(toDelimited(t, '\t')).toBe('Sample\tPopulation\tCount\n"a, ""b"""\tCD3+\t12\nc\tAll Events\t\n');
  });
  it('writes an .xlsx zip with numeric cells', () => {
    const z = toXlsx(t, 'Quick table');
    expect([z[0], z[1], z[2], z[3]]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const text = new TextDecoder().decode(z);
    expect(text).toContain('xl/worksheets/sheet1.xml');
    expect(text).toContain('<c r="C2"><v>12</v></c>');
    expect(text).toContain('a, &quot;b&quot;');
    expect(text).toContain('name="Quick table"');
  });
});
