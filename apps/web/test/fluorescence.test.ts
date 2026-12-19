import { describe, expect, it } from 'vitest';
import { fluorescenceAreaChannels } from '../src/store/fluorescence';

const ch = (name: string) => ({ name, isScatterOrTime: /^(FSC|SSC|Time|Width)/i.test(name) });

describe('fluorescence area channels', () => {
  it('keeps the -A fluorescence channels of a BD Accuri C6 Plus file', () => {
    const names = ['FSC-A', 'SSC-A', 'FL1-A', 'FL2-A', 'FL3-A', 'FL4-A', 'FSC-H', 'SSC-H', 'FL1-H', 'FL2-H', 'FL3-H', 'FL4-H', 'Width', 'Time'];
    expect(fluorescenceAreaChannels(names.map(ch))).toEqual(['FL1-A', 'FL2-A', 'FL3-A', 'FL4-A']);
  });
  it('keeps marker-named area channels and drops height and width', () => {
    const names = ['FSC-A', 'APC-A', 'APC-H', 'FITC-A', 'FITC-W', 'Time'];
    expect(fluorescenceAreaChannels(names.map(ch))).toEqual(['APC-A', 'FITC-A']);
  });
  it('falls back to all fluorescence channels when none end in -A', () => {
    expect(fluorescenceAreaChannels(['FSC', 'SSC', 'CD3', 'CD4', 'Time'].map(ch))).toEqual(['CD3', 'CD4']);
  });
});
