import { describe, expect, it } from 'vitest';
import { repairLiveCandidate } from '../src/invoice';
describe('repairLiveCandidate live candidate path', () => {
  it('Sam: TOTAL 1,157.79 candidate parsed 779 and subtotal 96 net are repaired from raw', () => {
    const out = repairLiveCandidate({ totalCents: 779, subtotalCents: 9600, candidateTotals: [{ kind: 'grand', label: 'TOTAL 1,157.79', amountCents: 779 }], lines: [{ name: 'PAPER', qty: 2, unitCostCents: 4800, totalCents: 9600 }] }, { totalCents: 115779, subtotalCents: 118779, savingsCents: 3000, candidateTotals: [{ kind: 'grand', label: 'TOTAL 1,157.79', amountCents: 115779 }, { kind: 'subtotal', label: 'SUBTOTAL 1,187.79', amountCents: 118779 }] }, ['SUBTOTAL 1,187.79', 'TOTAL 1,157.79']);
    expect(out.totalCents).toBe(115779); expect(out.subtotalCents).toBe(118779);
    expect(out.candidateTotals.some((c: any) => c.amountCents === 779)).toBe(false);
  });
  it('United: raw GRAND TOTAL is used over a smaller line-net total', () => {
    const out = repairLiveCandidate({ totalCents: 4200, subtotalCents: 5000, lines: [] }, { grandTotalCents: 5413, totalCents: 5413, subtotalCents: 5000, taxCents: 413, candidateTotals: [{ kind: 'grand', label: 'GRAND TOTAL 54.13', amountCents: 5413 }] }, ['GRAND TOTAL 54.13']);
    expect(out.totalCents).toBe(5413); expect(out.grandTotalCents).toBe(5413);
  });
  it('7-Eleven: cheese qty0 repaired and cappuccino barcode qty2 name recovered', () => {
    const out = repairLiveCandidate({ totalCents: 2000, lines: [{ name: 'CHEESE SLICES', barcode: '111111111111', qty: 0, unitCostCents: 500, totalCents: 500 }, { name: '222222222222', barcode: '222222222222', qty: 2, unitCostCents: 300, totalCents: 600 }] }, { totalCents: 2000 }, ['CAPPUCCINO MIX 222222222222 2 3.00 6.00']);
    expect(out.lines[0].qty).toBe(1); expect(out.lines[1].qty).toBe(2); expect(out.lines[1].name).toContain('CAPPUCCINO');
  });
});
